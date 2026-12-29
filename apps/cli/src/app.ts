import { isAbsolute, join, relative } from "node:path";
import { styleText } from "node:util";
import {
  applyProposal,
  BUILT_IN_SKILLS_FOLDER,
  createLoadSkillTool,
  describeProposal,
  harnessHome,
  loadAgents,
  looksLikeSecret,
  MemoryStore,
  memoryPrompt,
  memoryTools,
  projectFolder,
  reflect,
  SkillRegistry,
  skillChangesNote,
  skillMessage,
  skillsPrompt,
} from "@harness/context";
import {
  type Effort,
  type HarnessEvent,
  type Item,
  type ModelProvider,
  Session,
  type ToolCall,
  type ToolResult,
  type Usage,
} from "@harness/core";
import {
  connectMcpServer,
  loadMcpConfig,
  type McpConnection,
  type McpServerConfig,
} from "@harness/mcp";
import {
  createOutputSaver,
  createRunCommandTool,
  createTaskTool,
  createToolContext,
  createToolSet,
  createWebFetchTool,
  createWebSearchTool,
  createWriteTodosTool,
  formatTodos,
  readTools,
  TodoList,
  type Tool,
  type ToolContext,
  ToolError,
  Workspace,
  writeTools,
} from "@harness/tools";
import { colorDiff, createApprover, type ReadLine } from "./approve.ts";
import { compactionIntro, summarizeSession } from "./compact.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createRenderer, renderSubagentEvent, renderTodos, type Write } from "./render.ts";
import type { ReplCommand, ReplOptions } from "./repl.ts";
import { createSessionLog, type SessionLog } from "./session-log.ts";
import { loadUserSettings } from "./settings.ts";

export interface AppOptions {
  readonly provider: ModelProvider;
  readonly workspaceFolder: string;
  readonly effort: Effort;
  readonly readLine: ReadLine;
  readonly write: Write;
  /** Where your own skills and memory live. Defaults to ~/.harness. */
  readonly home?: string;
  /** Today's date as YYYY-MM-DD, for dating what memory learns. Defaults to the clock. */
  readonly today?: string;
  /** The model that reviews the chat for things to remember. Leave it out to turn reviews off. */
  readonly reflectionProvider?: ModelProvider;
  /** Names this session's folder under .harness/sessions. Defaults to the time and a random tag. */
  readonly sessionId?: string;
  /**
   * False for headless runs: nothing can be approved, so every change and MCP call is refused,
   * and a project's MCP servers aren't started. Default true.
   */
  readonly interactive?: boolean;
  /** Where streamed answer text goes, if not to `write` (headless mode keeps it on stdout). */
  readonly writeText?: Write;
  /** Keep a JSONL log of the session in its folder. Default true. */
  readonly log?: boolean;
  /** Start the MCP servers in the config files. Default true. */
  readonly mcp?: boolean;
  /** Makes a provider for a subagent that names its own model. Defaults to the main provider. */
  readonly providerForModel?: (model: string) => ModelProvider;
  /** Turns on web_search. Without it the tool is left out. */
  readonly tavilyApiKey?: string;
  /** The skills that ship with the harness. null leaves them out. Defaults to the repo's folder. */
  readonly builtInSkillsFolder?: string | null;
  /** Skills to leave out of this session, by name, such as for a with-and-without test. */
  readonly hiddenSkills?: readonly string[];
}

export interface App {
  /** The current session. /compact replaces it with a fresh one. */
  readonly session: Session;
  readonly workspace: Workspace;
  readonly memory: MemoryStore;
  readonly sessionId: string;
  /** Where the current session's files go: its log and long tool outputs. */
  readonly sessionFolder: string;
  readonly repl: ReplOptions;
  /** Lines to print before the first prompt, such as skills that failed to load. */
  readonly notices: readonly string[];
  /** Reviews the chat since the last review and asks before saving anything it suggests. */
  readonly reflect: () => Promise<void>;
  /** Stops the MCP servers. */
  readonly close: () => Promise<void>;
}

export const PROJECT_CONFIG_FILE = "harness.config.json";

/** Puts a session together: workspace, skills, tools and the commands the chat offers. */
export async function createApp(options: AppOptions): Promise<App> {
  const home = options.home ?? harnessHome();
  const project = projectFolder(await realFolder(options.workspaceFolder));
  const notices: string[] = [];
  const { settings, problem } = await loadUserSettings(join(home, "config.json"));
  if (problem !== null) notices.push(`Skipped the allow lists: ${problem}`);

  // Built-in skills come first so a user or project skill with the same name replaces one.
  const builtIn =
    options.builtInSkillsFolder === undefined
      ? BUILT_IN_SKILLS_FOLDER
      : options.builtInSkillsFolder;
  const skillFolders = [
    ...(builtIn === null || !settings.builtInSkills
      ? []
      : [{ folder: builtIn, source: "built-in" as const }]),
    { folder: join(home, "skills"), source: "user" as const },
    { folder: join(project, "skills"), source: "project" as const },
  ];
  const { registry, problems } = await SkillRegistry.load(skillFolders, options.hiddenSkills);
  const reported = new Set(problems);
  // What the skill folders held at the last look, so a new or changed skill can be announced.
  async function skillNote(): Promise<string | null> {
    const changes = await registry.refresh();
    for (const found of changes.problems) {
      if (reported.has(found)) continue;
      reported.add(found);
      options.write(`\nSkipped a skill: ${found}\n`);
    }
    return skillChangesNote(changes);
  }
  const agentFolders = [join(home, "agents"), join(project, "agents")];
  const loadedAgents = await loadAgents(agentFolders);

  // Memory changes only through the memory tools, which keep secrets out, so the file tools
  // may read the memory folders but never write them. Session files are the harness's record.
  const memory = new MemoryStore({ user: join(home, "memory"), project: join(project, "memory") });
  memory.onChange((change) => options.write(`\n(memory ${change.kind}: ${change.path})\n`));

  // Your own skills and agents live outside the workspace; the file tools may change them too,
  // with your approval like any other change. Changes show up in the next session.
  const workspace = await Workspace.open(options.workspaceFolder, {
    readOnlyFolders: [memory.folders.user, memory.folders.project, join(project, "sessions")],
    extraFolders: [join(home, "skills"), join(home, "agents")],
  });
  const sessionsFolder = join(workspace.root, ".harness", "sessions");
  // Long outputs go to the folder of whichever session is current when they're saved.
  const saveOutput: (call: ToolCall, output: string) => Promise<string> = (call, output) =>
    createOutputSaver(workspace, current.folder)(call, output);

  // Skills and agents load into later sessions, so a key that slipped into one would spread.
  const secretFreeFolders = [
    join(home, "skills"),
    join(home, "agents"),
    join(project, "skills"),
    join(project, "agents"),
  ];
  const todos = new TodoList();
  todos.onChange((list) => options.write(renderTodos(list)));
  const tools: Tool[] = [
    ...readTools(),
    ...writeTools().map((tool) => keepSecretsOut(tool, secretFreeFolders)),
    createRunCommandTool({ allowed: settings.allowedCommands }),
    createWebFetchTool({ allowedDomains: settings.allowedDomains }),
    createWriteTodosTool(todos),
    ...memoryTools(memory),
  ];
  if (options.tavilyApiKey !== undefined && options.tavilyApiKey !== "") {
    tools.push(createWebSearchTool({ apiKey: options.tavilyApiKey }));
  } else {
    notices.push("web_search is off: add TAVILY_API_KEY to .env to turn it on.");
  }
  // Always there, since a skill can appear mid-session.
  tools.push(createLoadSkillTool(registry));

  const connections =
    options.mcp === false ? [] : await startMcpServers(home, workspace.root, options, notices);
  for (const connection of connections) tools.push(...connection.tools);

  // One approver for the main agent and every subagent, so prompts never overlap.
  const approve =
    options.interactive === false ? undefined : createApprover(options.readLine, options.write);
  // Helpers' token use is shown in the main chat but isn't the main context's size.
  let forwardingHelperUsage = false;
  tools.push(
    createTaskTool({
      agents: loadedAgents.agents.map((agent) => ({
        ...agent,
        systemPrompt: `${agent.systemPrompt}\n\nYour workspace is the folder ${workspace.root}. Paths are relative to it.`,
      })),
      tools: [...tools],
      ...(approve === undefined ? {} : { approve }),
      saveOutput,
      providerFor: (agent) =>
        agent.model === undefined || options.providerForModel === undefined
          ? options.provider
          : options.providerForModel(agent.model),
      onEvent: (label, event) => {
        if (event.type === "usage") {
          forwardingHelperUsage = true;
          current.session.emit(event);
          forwardingHelperUsage = false;
        } else options.write(renderSubagentEvent(label, event));
      },
    }),
  );

  const toolSet = createToolSet(tools, createToolContext(workspace), {
    ...(approve === undefined ? {} : { approve }),
    saveOutput,
  });
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  // Built once: a compacted session keeps the same prompt and tools, so the cache still fits.
  const systemPrompt = buildSystemPrompt(workspace.root, home, [
    skillsPrompt(registry.skills),
    memoryPrompt(await memory.index(), today),
  ]);

  // After a file change, look at the skill folders again: a skill the agent just wrote (with
  // your approval) is announced in that tool result and can be loaded in the same turn.
  async function executeAndAnnounce(
    calls: readonly ToolCall[],
    session: Session,
  ): Promise<ToolResult[]> {
    const results = await toolSet.execute(calls, session);
    if (!calls.some((call) => call.name === "write_file" || call.name === "edit_file"))
      return results;
    const note = await skillNote();
    if (note === null || results.length === 0) return results;
    const last = results.length - 1;
    return results.map((result, index) =>
      index === last ? { ...result, output: `${result.output}\n\n${note}` } : result,
    );
  }

  function startSession(id: string, from: string | null): CurrentSession {
    const folder = join(sessionsFolder, id);
    const log =
      options.log === false
        ? undefined
        : createSessionLog(folder, {
            id,
            provider: options.provider.name,
            model: modelName(options.provider),
            effort: options.effort,
            workspace: workspace.root,
            ...(from === null ? {} : { from }),
          });
    const session = new Session({
      provider: options.provider,
      systemPrompt,
      tools: toolSet.specs,
      executeTools: executeAndAnnounce,
      effort: options.effort,
      ...(log === undefined ? {} : { onItem: (item: Item) => log.item(item) }),
    });
    const state: CurrentSession = {
      id,
      folder,
      session,
      log,
      from,
      startedAt: Date.now(),
      context: null,
      total: { input: 0, output: 0, cached: 0 },
      compactions: 0,
      skills: new Set(),
      memoryRead: new Set(),
    };
    session.events.on(createRenderer(options.write, options.writeText));
    if (log !== undefined) session.events.on((event) => log.event(event));
    session.events.on((event) => track(state, event, forwardingHelperUsage));
    return state;
  }

  let current = startSession(options.sessionId ?? newSessionId(), null);
  // The summary waits here until the next message, which carries it into the new session.
  let pendingIntro: string | null = null;
  // Notes for the model that ride along with your next message, such as new skills.
  let pendingNotes: string[] = [];
  // Chat from before a /compact that the memory review hasn't seen yet.
  let carried: Item[] = [];

  let reviewedUpTo = 0;

  async function reviewMemory(): Promise<void> {
    const reviewer = options.reflectionProvider;
    if (reviewer === undefined) {
      options.write("Memory review is off.\n");
      return;
    }
    const items = [...carried, ...current.session.items.slice(reviewedUpTo)];
    if (!items.some((item) => item.type === "user")) {
      options.write("Nothing new to review.\n");
      return;
    }
    options.write("\nLooking back over the chat for things worth remembering...\n");
    const { proposals, dropped } = await reflect({
      provider: reviewer,
      items,
      store: memory,
      today,
    });
    carried = [];
    reviewedUpTo = current.session.items.length;
    for (const problem of dropped) options.write(`Dropped a suggestion: ${problem}\n`);
    if (proposals.length === 0) {
      options.write("Nothing new to remember.\n");
      return;
    }

    let saved = 0;
    for (const proposal of proposals) {
      const { summary, preview } = await describeProposal(memory, proposal);
      options.write(`\n${styleText("bold", `? ${summary}`)}\n${colorDiff(preview)}\n`);
      if (await askYesNo("Save this to memory? (y/n): ")) {
        try {
          await applyProposal(memory, proposal);
          saved++;
        } catch (error) {
          options.write(
            `Couldn't save it: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      }
    }
    options.write(`Memory review done: ${saved} of ${proposals.length} saved.\n`);
  }

  async function askYesNo(question: string): Promise<boolean> {
    while (true) {
      const line = await options.readLine(question);
      if (line === null) return false;
      const word = line.trim().toLowerCase();
      if (word === "y" || word === "yes") return true;
      if (word === "n" || word === "no") return false;
      options.write("Please answer y or n.\n");
    }
  }

  const commands: ReplCommand[] = [
    {
      name: "tools",
      help: "list the agent's tools and which ones ask before running",
      run() {
        for (const tool of tools) {
          const asks =
            tool.name === "run_command"
              ? `asks, except: ${settings.allowedCommands.join(", ") || "none allowed yet"}`
              : tool.name === "web_fetch"
                ? `asks per site, except: ${settings.allowedDomains.join(", ") || "none allowed yet"}`
                : tool.access === "write"
                  ? "asks"
                  : "runs freely";
          options.write(`  ${tool.name.padEnd(16)} ${firstSentence(tool.description)} (${asks})\n`);
        }
        options.write(
          `Allow commands and sites with "allowedCommands" and "allowedDomains" in ${join(home, "config.json")}.\n`,
        );
      },
    },
    {
      name: "skills",
      usage: "/skills [reload]",
      help: "list skills (type /<skill-name> <request> to use one); reload picks up new ones",
      async run(args) {
        if (args.trim() === "reload") {
          const note = await skillNote();
          if (note === null) {
            options.write("No skill changed.\n");
            return;
          }
          pendingNotes.push(note);
          options.write(
            `${note.split("\n").slice(1, -1).join("\n")}\nThe agent hears about this with your next message.\n`,
          );
          return;
        }
        if (args.trim() !== "") throw new Error("Usage: /skills [reload]");
        const skills = registry.skills;
        if (skills.length === 0) {
          options.write(
            `No skills yet. Add folders with a SKILL.md to ${join(home, "skills")} or ${join(project, "skills")}.\n`,
          );
          return;
        }
        for (const skill of skills)
          options.write(`  /${skill.name}  ${skill.description} (${skill.source})\n`);
      },
    },
    {
      name: "memory",
      usage: "/memory [forget <path> [text]]",
      help: "show what's remembered, or forget a file or the lines containing some text",
      async run(args) {
        const [action, path, ...rest] = args.trim().split(/\s+/).filter(Boolean);
        if (action === undefined) {
          const index = await memory.index();
          options.write(index === "" ? "Nothing remembered yet.\n" : `${index}\n`);
          options.write(
            `Folders: ${memory.folders.user} (you), ${memory.folders.project} (this project)\n`,
          );
          return;
        }
        if (action !== "forget" || path === undefined)
          throw new Error("Usage: /memory forget <path> [text]");
        const text = rest.join(" ");
        if (text === "") {
          await memory.forget(path);
          return;
        }
        const removed = await memory.forget(path, text);
        options.write(`Removed ${removed} line${removed === 1 ? "" : "s"} from ${path}.\n`);
      },
    },
    {
      name: "mcp",
      help: "list the MCP servers that are running and their tools",
      run() {
        if (connections.length === 0) {
          options.write(
            `No MCP servers. Add them under "mcpServers" in ${join(home, "config.json")} or ${join(workspace.root, PROJECT_CONFIG_FILE)}.\n`,
          );
          return;
        }
        for (const connection of connections) {
          options.write(
            `  ${connection.server}: ${connection.tools.map((tool) => tool.name).join(", ") || "no tools"}\n`,
          );
        }
      },
    },
    {
      name: "agents",
      help: "list the helper agents the main agent can hand work to",
      run() {
        for (const agent of loadedAgents.agents) {
          options.write(
            `  ${agent.name}  ${agent.description}\n    tools: ${agent.tools.join(", ")}\n`,
          );
        }
        options.write(
          `Add your own as <name>.md files in ${agentFolders[0]} or ${agentFolders[1]}.\n`,
        );
      },
    },
    {
      name: "state",
      usage: "/state [forget]",
      help: 'show what this session holds; /state forget takes back every "always"',
      run(args) {
        if (args.trim() === "forget") {
          const count = toolSet.forgetAllowed();
          options.write(
            count === 0
              ? "Nothing was allowed with always.\n"
              : `Took back ${count}; those calls ask again.\n`,
          );
          return;
        }
        if (args.trim() !== "") throw new Error("Usage: /state [forget]");
        options.write(
          formatState({
            current,
            provider: options.provider,
            effort: options.effort,
            workspace: workspace.root,
            todos: todos.todos.length === 0 ? [] : formatTodos(todos.todos).split("\n"),
            allowed: toolSet
              .allowed()
              .map(({ tool, scope }) => (scope === tool ? tool : `${tool}: ${scope}`)),
            helpers: loadedAgents.agents.map((agent) => agent.name),
            mcp: connections.map(
              (connection) => `${connection.server} (${connection.tools.length} tools)`,
            ),
            pendingIntro: pendingIntro !== null,
            now: Date.now(),
          }),
        );
      },
    },
    {
      name: "compact",
      usage: "/compact [focus]",
      help: "start a fresh history from a summary of this one, focused on what comes next",
      async run(args) {
        const old = current;
        if (!old.session.items.some((item) => item.type === "user")) {
          options.write("Nothing to compact yet.\n");
          return;
        }
        const focus = args.trim();
        options.write("Summarizing the session...\n");
        const summary = await summarizeSession(old.session, focus);
        const next = startSession(newSessionId(), old.id);
        old.log?.mark({ type: "compacted_to", session: next.id, focus });
        carried = [...carried, ...old.session.items.slice(reviewedUpTo)];
        reviewedUpTo = 0;
        current = next;
        pendingIntro = compactionIntro({
          sessionId: old.id,
          log: relative(workspace.root, join(old.folder, "session.jsonl")),
          summary: summary.text,
          focus,
        });
        const before =
          old.context === null
            ? ""
            : ` ${old.context.input.toLocaleString("en-US")} ${old.context.input === 1 ? "token" : "tokens"} of context became`;
        const words = summary.text.split(/\s+/).filter(Boolean).length;
        options.write(
          `Compacted:${before || " the history became"} a ${words}-word summary (${summary.usage.output} tokens to write). New session ${next.id}; the summary goes in with your next message.\n`,
        );
      },
    },
    {
      name: "reflect",
      help: "review the chat now for things to remember (also runs on /exit)",
      run: reviewMemory,
    },
  ];

  return {
    get session() {
      return current.session;
    },
    workspace,
    memory,
    get sessionId() {
      return current.id;
    },
    get sessionFolder() {
      return current.folder;
    },
    reflect: reviewMemory,
    notices: [
      ...problems.map((problem) => `Skipped a skill: ${problem}`),
      ...loadedAgents.problems.map((problem) => `Skipped an agent: ${problem}`),
      ...notices,
    ],
    async close() {
      await Promise.all(connections.map((connection) => connection.close().catch(() => {})));
    },
    repl: {
      commands,
      currentSession: () => current.session,
      async prepare(message) {
        // A skill you added or edited by hand since the last look is announced here.
        const note = await skillNote();
        if (note !== null) pendingNotes.push(note);
        const notes = pendingNotes.map((text) => `${text}\n\n`).join("");
        pendingNotes = [];
        const intro = pendingIntro ?? "";
        pendingIntro = null;
        return `${intro}${notes}${message}`;
      },
      async expand(name, args) {
        const skill = registry.get(name);
        return skill === undefined ? null : skillMessage(skill, args);
      },
    },
  };
}

/**
 * Starts the servers from ~/.harness/config.json and the workspace's harness.config.json. A
 * project's file can start any program, so each of its servers needs your yes first.
 */
async function startMcpServers(
  home: string,
  root: string,
  options: AppOptions,
  notices: string[],
): Promise<McpConnection[]> {
  const { servers, problems } = await loadMcpConfig([
    { path: join(home, "config.json"), source: "user" },
    { path: join(root, PROJECT_CONFIG_FILE), source: "project" },
  ]);
  notices.push(...problems.map((problem) => `Skipped an MCP config: ${problem}`));

  const allowed: McpServerConfig[] = [];
  for (const server of servers) {
    if (server.source === "user" || (await allowProjectServer(server, options)))
      allowed.push(server);
    else notices.push(`Didn't start the ${server.name} MCP server.`);
  }
  const started = await Promise.allSettled(
    allowed.map((server) => connectMcpServer(server, { cwd: root })),
  );
  const connections: McpConnection[] = [];
  for (const result of started) {
    if (result.status === "fulfilled") {
      connections.push(result.value);
      notices.push(
        `MCP server ${result.value.server}: ${result.value.tools.length} tools (each call asks first).`,
      );
    } else {
      notices.push(result.reason instanceof Error ? result.reason.message : String(result.reason));
    }
  }
  return connections;
}

async function allowProjectServer(server: McpServerConfig, options: AppOptions): Promise<boolean> {
  const command = [server.command, ...server.args].join(" ");
  options.write(
    `${PROJECT_CONFIG_FILE} wants to start the MCP server "${server.name}": ${command}\n`,
  );
  while (true) {
    const line = await options.readLine("Start it? (y/n): ");
    if (line === null) return false;
    const word = line.trim().toLowerCase();
    if (word === "y" || word === "yes") return true;
    if (word === "n" || word === "no") return false;
  }
}

/** Sorts by time and stays unique: 2026-12-09T03-01-12-a1b2c3. */
export function newSessionId(): string {
  const time = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
  return `${time}-${Math.random().toString(16).slice(2, 8)}`;
}

async function realFolder(folder: string): Promise<string> {
  return (await Workspace.open(folder)).root;
}

function firstSentence(text: string): string {
  const end = text.indexOf(". ");
  return end === -1 ? text.replace(/\.$/, "") : text.slice(0, end);
}

interface CurrentSession {
  readonly id: string;
  readonly folder: string;
  readonly session: Session;
  readonly log: SessionLog | undefined;
  /** The session this one was compacted from. */
  readonly from: string | null;
  readonly startedAt: number;
  /** The main model's last request: about how much context the session holds now. */
  context: Usage | null;
  total: Usage;
  compactions: number;
  readonly skills: Set<string>;
  readonly memoryRead: Set<string>;
}

function track(state: CurrentSession, event: HarnessEvent, fromHelper: boolean): void {
  switch (event.type) {
    case "usage":
      state.total = {
        input: state.total.input + event.usage.input,
        output: state.total.output + event.usage.output,
        cached: state.total.cached + event.usage.cached,
      };
      if (!fromHelper) state.context = event.usage;
      break;
    case "compacted":
      state.compactions++;
      break;
    case "tool_call": {
      const input = event.call.input as Record<string, unknown>;
      if (event.call.name === "load_skill" && typeof input.name === "string")
        state.skills.add(input.name);
      if (event.call.name === "memory_read" && typeof input.path === "string")
        state.memoryRead.add(input.path);
      break;
    }
  }
}

export interface StateView {
  readonly current: CurrentSession;
  readonly provider: ModelProvider;
  readonly effort: Effort;
  readonly workspace: string;
  readonly todos: readonly string[];
  readonly allowed: readonly string[];
  readonly helpers: readonly string[];
  readonly mcp: readonly string[];
  readonly pendingIntro: boolean;
  readonly now: number;
}

/** The /state report: one labelled line per part, and lists under their label. */
export function formatState(view: StateView): string {
  const { current } = view;
  const number = (value: number) => value.toLocaleString("en-US");
  const minutes = Math.floor((view.now - current.startedAt) / 60_000);
  const rows: [string, string][] = [
    [
      "Session",
      `${current.id}, ${minutes < 1 ? "started just now" : `${minutes} min old`}${current.from === null ? "" : `, compacted from ${current.from}`}`,
    ],
    [
      "Model",
      `${[view.provider.name, modelName(view.provider)].filter(Boolean).join(" ")}, effort ${view.effort}`,
    ],
    ["Workspace", view.workspace],
    [
      "Context",
      current.context === null
        ? "no model calls yet"
        : `${number(current.context.input)} tokens in the last request (${number(current.context.cached)} cached)${current.compactions > 0 ? `, compacted by the provider ${current.compactions}×` : ""}`,
    ],
    [
      "Tokens",
      `${number(current.total.input)} in (${number(current.total.cached)} cached), ${number(current.total.output)} out this session, helpers included`,
    ],
    ["Messages", `${current.session.items.filter((item) => item.type === "user").length} from you`],
    ["Plan", view.todos.length === 0 ? "none" : ""],
    ["Skills", [...current.skills].join(", ") || "none loaded"],
    ["Memory", [...current.memoryRead].join(", ") || "nothing read"],
    ["Always", view.allowed.join("; ") || "nothing allowed yet"],
    ["Helpers", view.helpers.join(", ") || "none"],
    ["MCP", view.mcp.join(", ") || "no servers"],
    ["Log", join(current.folder, "session.jsonl")],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  const lines: string[] = [];
  for (const [label, value] of rows) {
    lines.push(`  ${label.padEnd(width)}  ${value}`.trimEnd());
    if (label === "Plan") for (const todo of view.todos) lines.push(`    ${todo}`);
  }
  let text = lines.join("\n");
  if (view.pendingIntro) text += "\n(The summary from /compact goes in with your next message.)";
  return `${text}\n`;
}

function modelName(provider: ModelProvider): string | null {
  return "model" in provider ? String(provider.model) : null;
}

/**
 * Refuses a file write that would put something shaped like a key into a skill or agent file,
 * before you're asked to approve it.
 */
function keepSecretsOut(tool: Tool, folders: readonly string[]): Tool {
  async function check(input: unknown, context: ToolContext): Promise<void> {
    const fields = input as { path?: unknown; content?: unknown; new_string?: unknown };
    const text = typeof fields.content === "string" ? fields.content : fields.new_string;
    if (typeof fields.path !== "string" || typeof text !== "string" || !looksLikeSecret(text))
      return;
    const target = await context.workspace.resolveForWrite(fields.path);
    const inside = (folder: string) => {
      const path = relative(folder, target);
      return path !== "" && !path.startsWith("..") && !isAbsolute(path);
    };
    if (folders.some(inside))
      throw new ToolError(
        "That looks like a password, key or token. Skills and agents never store secrets, so nothing was written.",
      );
  }
  return {
    ...tool,
    async describe(input, context) {
      await check(input, context);
      if (tool.describe === undefined) throw new ToolError(`${tool.name} can't show a preview.`);
      return tool.describe(input, context);
    },
    async run(input, context) {
      await check(input, context);
      return tool.run(input, context);
    },
  };
}
