import {
  type Effort,
  type HarnessEvent,
  type ModelProvider,
  runTurn,
  Session,
  type ToolCall,
} from "@harness/core";
import { z } from "zod";
import { ToolError } from "./errors.ts";
import { type Approver, createToolSet } from "./runner.ts";
import { createToolContext, defineTool, type Tool, type ToolContext } from "./tool.ts";

/** A helper agent the main agent can hand a self-contained piece of work to. */
export interface SubagentDefinition {
  readonly name: string;
  /** When to use it. The main agent reads this to choose. */
  readonly description: string;
  readonly systemPrompt: string;
  /** Names of the tools it may use, picked from the main agent's tools. */
  readonly tools: readonly string[];
  readonly effort: Effort;
  /** A model id for this agent; the main agent's model when left out. */
  readonly model?: string;
}

export interface TaskToolOptions {
  readonly agents: readonly SubagentDefinition[];
  /** Every tool the main agent has. A subagent gets the ones its definition names, never `task`. */
  readonly tools: readonly Tool[];
  readonly providerFor: (agent: SubagentDefinition) => ModelProvider;
  readonly approve?: Approver;
  /** Where a subagent's events go, labelled by its run, for showing progress. */
  readonly onEvent?: (label: string, event: HarnessEvent) => void;
  readonly maxSteps?: number;
  /** Where a subagent's long tool outputs go; see ToolSetOptions.saveOutput. */
  readonly saveOutput?: (call: ToolCall, output: string) => Promise<string>;
}

const DEFAULT_MAX_STEPS = 30;

/**
 * The `task` tool. Each call starts a fresh session for one subagent, runs it to the end and
 * returns only its final answer, so the main context stays small. Subagents can't call `task`
 * themselves (one level deep), and several calls in one turn run at the same time.
 */
export function createTaskTool(options: TaskToolOptions): Tool {
  const names = options.agents.map((agent) => agent.name);
  if (names.length === 0) throw new Error("createTaskTool needs at least one agent.");
  let runs = 0;

  return defineTool({
    name: "task",
    description: [
      "Hand a self-contained piece of work to a helper agent that starts with a fresh context and",
      "returns only its final answer. Use it for searches or reads that would fill your context, or",
      "for independent pieces that can run at once (several task calls in one turn run in parallel).",
      "The helper sees only your prompt, so include every detail it needs and say what to return.",
      "Agents:",
      ...options.agents.map((agent) => `- ${agent.name}: ${agent.description}`),
    ].join("\n"),
    input: z.object({
      agent: z.enum(names as [string, ...string[]]),
      description: z.string().min(1).describe("A label of three to six words, shown to the user."),
      prompt: z
        .string()
        .min(1)
        .describe("The whole task, with everything the helper needs to know."),
    }),
    async run(input, context: ToolContext) {
      const agent = options.agents.find((candidate) => candidate.name === input.agent);
      if (agent === undefined) throw new ToolError(`There is no agent named "${input.agent}".`);
      runs += 1;
      const label = `${agent.name} #${runs}: ${input.description}`;

      const tools = options.tools.filter(
        (tool) => tool.name !== "task" && agent.tools.includes(tool.name),
      );
      // A fresh file tracker: the helper must read a file itself before changing it.
      const toolSet = createToolSet(tools, createToolContext(context.workspace), {
        ...(options.approve === undefined ? {} : { approve: options.approve }),
        ...(options.saveOutput === undefined ? {} : { saveOutput: options.saveOutput }),
      });
      const session = new Session({
        provider: options.providerFor(agent),
        systemPrompt: agent.systemPrompt,
        tools: toolSet.specs,
        executeTools: toolSet.execute,
        effort: agent.effort,
        maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
      });
      if (options.onEvent !== undefined) {
        const forward = options.onEvent;
        session.events.on((event) => forward(label, event));
      }

      let stop: Awaited<ReturnType<typeof runTurn>>;
      try {
        stop = await runTurn(session, input.prompt);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolError(`The ${agent.name} agent stopped with an error: ${message}`);
      }
      const last = session.items.findLast((item) => item.type === "assistant");
      const answer = last?.type === "assistant" ? last.text.trim() : "";
      if (stop === "refused") return `The ${agent.name} agent declined the task.`;
      const note =
        stop === "truncated" ? "\n\n[The agent's answer was cut off at its output limit.]" : "";
      return answer === ""
        ? `The ${agent.name} agent finished without an answer.${note}`
        : answer + note;
    },
  });
}
