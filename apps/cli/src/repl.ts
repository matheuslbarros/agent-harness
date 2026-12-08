import { runTurn, type Session } from "@harness/core";
import type { Write } from "./render.ts";

export const COMMANDS_HELP = `Commands:
  /help   show this message
  /exit   leave (Ctrl+D works too)
`;

/** Reads lines until /exit or the input ends. An API error ends the turn, not the chat. */
export async function runRepl(
  session: Session,
  readLine: () => Promise<string | null>,
  write: Write,
): Promise<void> {
  while (true) {
    const line = await readLine();
    if (line === null) {
      return;
    }
    const input = line.trim();
    if (input === "") {
      continue;
    }
    if (input === "/exit") {
      return;
    }
    if (input === "/help") {
      write(COMMANDS_HELP);
      continue;
    }
    if (input.startsWith("/")) {
      write(`Unknown command ${input}. Type /help for commands.\n`);
      continue;
    }
    try {
      await runTurn(session, input);
    } catch (error) {
      write(`\nError: ${error instanceof Error ? error.message : String(error)}\n\n`);
    }
  }
}
