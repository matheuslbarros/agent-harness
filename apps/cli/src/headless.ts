import { runTurn } from "@harness/core";
import { type AppOptions, createApp } from "./app.ts";
import type { Write } from "./render.ts";

export interface HeadlessOptions
  extends Omit<
    AppOptions,
    "readLine" | "write" | "writeText" | "interactive" | "reflectionProvider"
  > {
  readonly prompt: string;
  /** Where the answer goes (stdout). */
  readonly out: Write;
  /** Where progress, notices and errors go (stderr). */
  readonly err: Write;
}

/**
 * Runs one request with no chat: the answer streams to `out`, everything else to `err`.
 * Nothing can be approved, so the agent can read but changes and MCP calls are refused.
 * Returns the exit code: 0 when the model finished normally, 1 otherwise.
 */
export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const { prompt, out, err, ...appOptions } = options;
  let app: Awaited<ReturnType<typeof createApp>>;
  try {
    app = await createApp({
      ...appOptions,
      interactive: false,
      readLine: async () => null,
      write: err,
      writeText: out,
    });
  } catch (error) {
    err(`Could not start: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  try {
    for (const notice of app.notices) err(`${notice}\n`);
    const stop = await runTurn(app.session, prompt);
    out("\n");
    if (stop === "done") return 0;
    err(`Stopped early (${stop}).\n`);
    return 1;
  } catch (error) {
    err(`\nError: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await app.close();
  }
}
