import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessEvent, Item } from "@harness/core";

export interface SessionLog {
  readonly file: string;
  item(item: Item): void;
  event(event: HarnessEvent): void;
  /** Adds a line of the harness's own, such as where a compacted session continues. */
  mark(record: Record<string, unknown> & { readonly type: string }): void;
}

/**
 * Appends one JSON line per history item to `<folder>/session.jsonl`, so a session can be read
 * back or analyzed later. Provider raw items (encrypted reasoning, thinking signatures) are left
 * out: they're large and only the provider can read them. Writes are synchronous so lines never
 * interleave and nothing is lost when the process exits.
 */
export function createSessionLog(folder: string, meta: Record<string, unknown>): SessionLog {
  const file = join(folder, "session.jsonl");
  let ready = false;

  function line(record: Record<string, unknown>): void {
    if (!ready) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, ".gitignore"), "*\n");
      ready = true;
    }
    appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...record })}\n`);
  }

  line({ type: "session", ...meta });
  return {
    file,
    item(item) {
      if (item.type === "assistant") {
        line({
          type: "assistant",
          text: item.text,
          calls: item.calls,
          provider: item.raw.provider,
        });
      } else {
        line({ ...item });
      }
    },
    mark(record) {
      line(record);
    },
    event(event) {
      if (event.type === "usage") line({ type: "usage", ...event.usage });
      else if (event.type === "turn_end") line({ type: "turn_end", stop: event.stop });
      else if (event.type === "compacted" || event.type === "refusal") line({ type: event.type });
    },
  };
}
