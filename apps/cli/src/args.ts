import { parseArgs } from "node:util";
import type { Effort } from "@harness/core";

export type CliProvider = "openai" | "anthropic" | "fake";

export interface CliOptions {
  readonly provider: CliProvider;
  readonly model: string | undefined;
  readonly effort: Effort;
  readonly workspace: string | undefined;
  readonly reflect: boolean;
  readonly reflectModel: string | undefined;
  /** Headless mode: run this one request, print the answer and exit. */
  readonly prompt: string | undefined;
  /** Skills to leave out of this run, such as for a with-and-without test. */
  readonly hiddenSkills: readonly string[];
  readonly help: boolean;
}

export const USAGE = `Usage: npm start -- [options]

Options:
  --provider <name>   openai (default), anthropic, or fake, which echoes you back with no API calls
  --model <id>        model id; defaults are gpt-6.2-astra and claude-opus-5-5
  --effort <level>    low, medium or high (default high)
  --workspace <dir>   the folder the agent may read (default: the current folder)
  -p, --prompt <text> run one request with no chat and print the answer; the agent can read but
                      not change anything, since there's no one to approve
  --no-skill <name>   leave this skill out (repeat for more), such as to test a run without it
  --no-reflect        skip the memory review when you leave with /exit
  --reflect-model <id>  model for that review; defaults are gpt-6.1-terra and claude-opus-5-5
  --help              show this message

In the chat, type /help for commands.`;

export class UsageError extends Error {}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let values: {
    provider?: string;
    model?: string;
    effort?: string;
    workspace?: string;
    "no-reflect"?: boolean;
    "reflect-model"?: string;
    prompt?: string;
    "no-skill"?: string[];
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        provider: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        workspace: { type: "string" },
        "no-reflect": { type: "boolean" },
        "reflect-model": { type: "string" },
        prompt: { type: "string", short: "p" },
        "no-skill": { type: "string", multiple: true },
        help: { type: "boolean" },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (values.prompt !== undefined && values.prompt.trim() === "") {
    throw new UsageError("--prompt needs a request.");
  }
  return {
    provider: oneOf(values.provider ?? "openai", ["openai", "anthropic", "fake"], "--provider"),
    model: values.model,
    effort: oneOf(values.effort ?? "high", ["low", "medium", "high"], "--effort"),
    workspace: values.workspace,
    reflect: !(values["no-reflect"] ?? false),
    reflectModel: values["reflect-model"],
    prompt: values.prompt,
    hiddenSkills: values["no-skill"] ?? [],
    help: values.help ?? false,
  };
}

function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  const match = allowed.find((option) => option === value);
  if (match === undefined) {
    throw new UsageError(`${flag} must be one of ${allowed.join(", ")}, not "${value}".`);
  }
  return match;
}
