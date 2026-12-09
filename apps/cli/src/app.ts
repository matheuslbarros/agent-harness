import { join } from "node:path";
import {
  createLoadSkillTool,
  harnessHome,
  loadSkills,
  projectFolder,
  skillMessage,
  skillsPrompt,
} from "@harness/context";
import { type Effort, type ModelProvider, Session } from "@harness/core";
import {
  createToolContext,
  createToolSet,
  createWriteTodosTool,
  readTools,
  TodoList,
  type Tool,
  Workspace,
  writeTools,
} from "@harness/tools";
import { createApprover, type ReadLine } from "./approve.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createRenderer, renderTodos, type Write } from "./render.ts";
import type { ReplCommand, ReplOptions } from "./repl.ts";

export interface AppOptions {
  readonly provider: ModelProvider;
  readonly workspaceFolder: string;
  readonly effort: Effort;
  readonly readLine: ReadLine;
  readonly write: Write;
  /** Where your own skills and memory live. Defaults to ~/.harness. */
  readonly home?: string;
}

export interface App {
  readonly session: Session;
  readonly workspace: Workspace;
  readonly repl: ReplOptions;
  /** Lines to print before the first prompt, such as skills that failed to load. */
  readonly notices: readonly string[];
}

/** Puts a session together: workspace, skills, tools and the commands the chat offers. */
export async function createApp(options: AppOptions): Promise<App> {
  const home = options.home ?? harnessHome();
  const project = projectFolder(await realFolder(options.workspaceFolder));
  const skillFolders = [
    { folder: join(home, "skills"), source: "user" as const },
    { folder: join(project, "skills"), source: "project" as const },
  ];
  const { skills, problems } = await loadSkills(skillFolders);

  const workspace = await Workspace.open(options.workspaceFolder, {
    readOnlyFolders: [...new Set(skills.map((skill) => join(skill.folder, "..")))],
  });

  const todos = new TodoList();
  todos.onChange((list) => options.write(renderTodos(list)));
  const tools: Tool[] = [...readTools(), ...writeTools(), createWriteTodosTool(todos)];
  if (skills.length > 0) tools.push(createLoadSkillTool(skills));

  const toolSet = createToolSet(tools, createToolContext(workspace), {
    approve: createApprover(options.readLine, options.write),
  });
  const session = new Session({
    provider: options.provider,
    systemPrompt: buildSystemPrompt(workspace.root, [skillsPrompt(skills)]),
    tools: toolSet.specs,
    executeTools: toolSet.execute,
    effort: options.effort,
  });
  session.events.on(createRenderer(options.write));

  const commands: ReplCommand[] = [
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
  ];

  return {
    session,
    workspace,
    notices: problems.map((problem) => `Skipped a skill: ${problem}`),
    repl: {
      commands,
      async expand(name, args) {
        const skill = skills.find((candidate) => candidate.name === name);
        return skill === undefined ? null : skillMessage(skill, args);
      },
    },
  };
}

async function realFolder(folder: string): Promise<string> {
  return (await Workspace.open(folder)).root;
}
