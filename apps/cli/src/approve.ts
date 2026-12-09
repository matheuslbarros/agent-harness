import { styleText } from "node:util";
import type { ApprovalAnswer, ApprovalRequest, Approver } from "@harness/tools";
import type { Write } from "./render.ts";

export type ReadLine = (prompt?: string) => Promise<string | null>;

function question(always: string): string {
  return `Allow? (y)es, (n)o, (a)lways for ${always} in this session: `;
}

/** Shows a proposed change with its diff and asks the user, in the terminal, to approve it. */
export function createApprover(readLine: ReadLine, write: Write): Approver {
  // Helpers running in parallel may ask at once; questions wait their turn.
  let queue: Promise<unknown> = Promise.resolve();
  return function approve(request: ApprovalRequest): Promise<ApprovalAnswer> {
    const answer = queue.then(() => ask(request));
    queue = answer.catch(() => {});
    return answer;
  };

  async function ask(request: ApprovalRequest): Promise<ApprovalAnswer> {
    write(`\n${styleText("bold", `? ${request.summary}`)} (${request.tool})\n`);
    if (request.preview !== undefined) write(`${colorDiff(request.preview)}\n`);

    while (true) {
      const line = await readLine(question(request.always ?? "this tool"));
      if (line === null) return "no";
      const answer = parseAnswer(line);
      if (answer !== null) return answer;
      write("Please answer y, n or a.\n");
    }
  }
}

export function parseAnswer(line: string): ApprovalAnswer | null {
  const word = line.trim().toLowerCase();
  if (word === "y" || word === "yes") return "yes";
  if (word === "n" || word === "no") return "no";
  if (word === "a" || word === "always") return "always";
  return null;
}

export function colorDiff(diff: string): string {
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("+")) return styleText("green", line);
      if (line.startsWith("-")) return styleText("red", line);
      if (line === "@@") return styleText("dim", "  ...");
      return styleText("dim", line);
    })
    .join("\n");
}
