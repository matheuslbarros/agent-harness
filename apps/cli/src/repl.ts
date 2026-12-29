import { runTurn, type Session } from "@harness/core";
import type { ReadLine } from "./approve.ts";
import type { Write } from "./render.ts";

export interface ReplCommand {
  readonly name: string;
  readonly usage?: string;
  readonly help: string;
  run(args: string): Promise<void> | void;
}

export interface ReplOptions {
  readonly commands?: readonly ReplCommand[];
  /** Turns an unknown /name into a message for the model (a skill), or returns null. */
  readonly expand?: (name: string, args: string) => Promise<string | null>;
  /** The session to send messages to, when a command can swap it (such as /compact). */
  readonly currentSession?: () => Session;
  /** Last change to a message before it goes to the model. */
  readonly prepare?: (message: string) => string | Promise<string>;
}

export function commandsHelp(commands: readonly ReplCommand[]): string {
  const rows = [
    ...commands.map((command) => [command.usage ?? `/${command.name}`, command.help]),
    ["/help", "show this message"],
    ["/exit", "leave (exit, quit and Ctrl+D work too)"],
  ];
  const width = Math.max(...rows.map(([usage]) => (usage ?? "").length));
  return `Commands:\n${rows.map(([usage, help]) => `  ${(usage ?? "").padEnd(width)}  ${help}`).join("\n")}\n`;
}

/** How the chat ended: /exit, or the input ran out (Ctrl+D or the end of piped input). */
export type ReplEnd = "exit" | "eof";

/** Reads lines until /exit or the input ends. An API error ends the turn, not the chat. */
export async function runRepl(
  session: Session,
  readLine: ReadLine,
  write: Write,
  options: ReplOptions = {},
): Promise<ReplEnd> {
  const commands = options.commands ?? [];
  while (true) {
    const line = await readLine();
    if (line === null) return "eof";
    const input = line.trim();
    if (input === "") continue;

    // People type exit or quit without the slash; neither is worth a model call.
    if (/^(exit|quit)$/i.test(input)) return "exit";

    let message = input;
    if (input.startsWith("/")) {
      const [, name = "", args = ""] = /^\/(\S*)\s*([\s\S]*)$/.exec(input) ?? [];
      if (name === "exit") return "exit";
      if (name === "help") {
        write(commandsHelp(commands));
        continue;
      }
      const command = commands.find((candidate) => candidate.name === name);
      if (command !== undefined) {
        try {
          await command.run(args);
        } catch (error) {
          write(`Error: ${errorText(error)}\n`);
        }
        continue;
      }
      const expanded = (await options.expand?.(name, args)) ?? null;
      if (expanded === null) {
        write(`Unknown command ${input}. Type /help for commands.\n`);
        continue;
      }
      message = expanded;
    }

    try {
      const current = options.currentSession?.() ?? session;
      await runTurn(current, (await options.prepare?.(message)) ?? message);
    } catch (error) {
      write(`\nError: ${errorText(error)}\n\n`);
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
