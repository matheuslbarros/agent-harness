import { join } from "node:path";
import { styleText } from "node:util";
import {
  applyProposal,
  createLoadSkillTool,
  describeProposal,
  harnessHome,
  loadAgents,
  loadSkills,
  MemoryStore,
  memoryPrompt,
  memoryTools,
  projectFolder,
  reflect,
  skillMessage,
  skillsPrompt,
} from "@harness/context";
import { type Effort, type Item, type ModelProvider, Session } from "@harness/core";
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
  readTools,
  TodoList,
  type Tool,
  Workspace,
  writeTools,
} from "@harness/tools";
import { colorDiff, createApprover, type ReadLine } from "./approve.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createRenderer, renderSubagentEvent, renderTodos, type Write } from "./render.ts";
import type { ReplCommand, ReplOptions } from "./repl.ts";
import { createSessionLog } from "./session-log.ts";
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
}

export interface App {
  readonly session: Session;
  readonly workspace: Workspace;
  readonly memory: MemoryStore;
  readonly sessionId: string;
  /** Where this session's files go: long tool outputs, and later the session log. */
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
  const skillFolders = [
    { folder: join(home, "skills"), source: "user" as const },
    { folder: join(project, "skills"), source: "project" as const },
  ];
  const { skills, problems } = await loadSkills(skillFolders);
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
  const sessionId = options.sessionId ?? newSessionId();
  const sessionFolder = join(workspace.root, ".harness", "sessions", sessionId);
  const saveOutput = createOutputSaver(workspace, sessionFolder);

  const notices: string[] = [];
  const { settings, problem } = await loadUserSettings(join(home, "config.json"));
  if (problem !== null) notices.push(`Skipped the allow lists: ${problem}`);

  const todos = new TodoList();
  todos.onChange((list) => options.write(renderTodos(list)));
  const tools: Tool[] = [
    ...readTools(),
    ...writeTools(),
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
  if (skills.length > 0) tools.push(createLoadSkillTool(skills));

  const connections =
    options.mcp === false ? [] : await startMcpServers(home, workspace.root, options, notices);
  for (const connection of connections) tools.push(...connection.tools);

  // One approver for the main agent and every subagent, so prompts never overlap.
  const approve =
    options.interactive === false ? undefined : createApprover(options.readLine, options.write);
  let mainSession: Session | undefined;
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
        if (event.type === "usage") mainSession?.emit(event);
        else options.write(renderSubagentEvent(label, event));
      },
    }),
  );

  const toolSet = createToolSet(tools, createToolContext(workspace), {
    ...(approve === undefined ? {} : { approve }),
    saveOutput,
  });
  const log =
    options.log === false
      ? undefined
      : createSessionLog(sessionFolder, {
          id: sessionId,
          provider: options.provider.name,
          model: "model" in options.provider ? String(options.provider.model) : null,
          effort: options.effort,
          workspace: workspace.root,
        });
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const session = new Session({
    provider: options.provider,
    systemPrompt: buildSystemPrompt(workspace.root, home, [
      skillsPrompt(skills),
      memoryPrompt(await memory.index(), today),
    ]),
    tools: toolSet.specs,
    executeTools: toolSet.execute,
    effort: options.effort,
    ...(log === undefined ? {} : { onItem: (item: Item) => log.item(item) }),
  });
  session.events.on(createRenderer(options.write, options.writeText));
  if (log !== undefined) session.events.on((event) => log.event(event));
  mainSession = session;

  let reviewedUpTo = 0;

  async function reviewMemory(): Promise<void> {
    const reviewer = options.reflectionProvider;
    if (reviewer === undefined) {
      options.write("Memory review is off.\n");
      return;
    }
    const items = session.items.slice(reviewedUpTo);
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
    reviewedUpTo = session.items.length;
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
      help: "list skills; type /<skill-name> <request> to use one",
      run() {
        if (skills.length === 0) {
          options.write(
            `No skills yet. Add folders with a SKILL.md to ${skillFolders[0]?.folder} or ${skillFolders[1]?.folder}.\n`,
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
      name: "reflect",
      help: "review the chat now for things to remember (also runs on /exit)",
      run: reviewMemory,
    },
  ];

  return {
    session,
    workspace,
    memory,
    sessionId,
    sessionFolder,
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
      async expand(name, args) {
        const skill = skills.find((candidate) => candidate.name === name);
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
