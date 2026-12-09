import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool, type Tool } from "./tool.ts";

export interface CommandToolOptions {
  /**
   * Commands that run without asking, such as "npm test" or "git status". A command matches
   * when its first words are one of these, so "npm test" also allows "npm test -- calc".
   */
  readonly allowed?: readonly string[];
  /** The environment commands run with. Defaults to this process's, minus the harness's keys. */
  readonly env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;
/** Output kept in memory; the runner saves long outputs to a file. */
const MAX_OUTPUT_CHARS = 1_000_000;
/** Keys the harness itself uses, which a command has no need for. */
const HARNESS_KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "TAVILY_API_KEY"];
/**
 * Anything that lets one line do more than run one program: chaining, pipes, redirects,
 * substitution and variables. A command with any of these always asks, even if it starts
 * with an allowed command, so "npm test && rm -rf src" can't slip through.
 */
const SHELL_SYNTAX = /[;&|<>`$\n\r(){}\\]/;

/**
 * Runs a shell command in the workspace folder. Allowed commands run straight away; any
 * other asks first, and "always" covers that exact command for the session.
 */
export function createRunCommandTool(options: CommandToolOptions = {}): Tool {
  const allowed = (options.allowed ?? []).map(words).filter((entry) => entry.length > 0);
  const env = options.env ?? withoutHarnessKeys(process.env);

  return defineTool({
    name: "run_command",
    description:
      "Run a shell command in the workspace folder and get its exit code and output (stdout " +
      "and stderr together). Use it to run tests, builds, linters or git. Commands aren't " +
      "interactive: pass flags that avoid prompts. The user approves each command unless it's " +
      "on their allow list, and may say no.",
    access: "write",
    input: z.object({
      command: z.string().min(1).describe("The command line, run with sh -c."),
      timeout_seconds: z
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SECONDS)
        .nullable()
        .describe(
          `Seconds before the command is stopped, up to ${MAX_TIMEOUT_SECONDS}. Null for ${DEFAULT_TIMEOUT_SECONDS}.`,
        ),
    }),
    approvalScope(input) {
      return isAllowed(input.command, allowed) ? null : input.command.trim();
    },
    async describe(input) {
      return { summary: `Run: ${input.command.trim()}`, always: "this exact command" };
    },
    async run(input, { workspace }) {
      const seconds = input.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
      const result = await runShell(input.command, workspace.root, env, seconds * 1000);
      const status = result.timedOut
        ? `Stopped after ${seconds} seconds without finishing.`
        : `Exit code: ${result.code ?? `none (killed by ${result.signal})`}`;
      const output = result.output.trimEnd();
      return output === "" ? `${status}\n(no output)` : `${status}\n${output}`;
    },
  });
}

/** True when the command is one plain program call whose first words are an allowed entry. */
export function isAllowed(command: string, allowed: readonly (readonly string[])[]): boolean {
  if (SHELL_SYNTAX.test(command)) return false;
  const tokens = words(command);
  return allowed.some(
    (entry) => entry.length <= tokens.length && entry.every((word, i) => tokens[i] === word),
  );
}

function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function withoutHarnessKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of HARNESS_KEYS) delete copy[key];
  return copy;
}

interface ShellResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
  readonly timedOut: boolean;
}

function runShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    // Its own process group, so a timeout stops the command and everything it started.
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let dropped = 0;
    let timedOut = false;

    function collect(chunk: Buffer): void {
      const text = chunk.toString("utf8");
      const room = MAX_OUTPUT_CHARS - output.length;
      if (room >= text.length) output += text;
      else {
        output += text.slice(0, Math.max(0, room));
        dropped += text.length - Math.max(0, room);
      }
    }
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    const timer = setTimeout(() => {
      timedOut = true;
      stop(child.pid, "SIGTERM");
      setTimeout(() => stop(child.pid, "SIGKILL"), 2_000).unref();
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (dropped > 0) output += `\n[${dropped} more characters of output were dropped.]`;
      resolve({ code, signal, output, timedOut });
    });
  });
}

function stop(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}
