import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider } from "@harness/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCliArgs, UsageError } from "../src/args.ts";
import { runHeadless } from "../src/headless.ts";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "harness-headless-"));
  await mkdir(join(base, "ws"));
  await writeFile(join(base, "ws/a.txt"), "hello\n");
});
afterEach(() => rm(base, { recursive: true, force: true }));

async function run(provider: FakeProvider, prompt = "do it") {
  let out = "";
  let err = "";
  const code = await runHeadless({
    provider,
    workspaceFolder: join(base, "ws"),
    effort: "low",
    prompt,
    home: join(base, "home"),
    sessionId: "s1",
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

describe("headless mode", () => {
  it("prints only the answer on stdout, refuses changes, and logs the session", async () => {
    const provider = new FakeProvider([
      { calls: [{ id: "w", name: "write_file", input: { path: "b.txt", content: "x" } }] },
      (request) => {
        const last = request.history.at(-1);
        return { text: last?.type === "tool_results" ? last.results[0]?.output : "?" };
      },
    ]);
    const { code, out, err } = await run(provider);
    expect(code).toBe(0);
    expect(out).toBe("write_file needs the user's approval, and there's no way to ask here.\n");
    expect(err).toContain("→ write_file");

    const log = (await readFile(join(base, "ws/.harness/sessions/s1/session.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(log.map((line) => line.type)).toEqual([
      "session",
      "user",
      "usage",
      "assistant",
      "tool_results",
      "usage",
      "assistant",
      "turn_end",
    ]);
    expect(log[0]).toMatchObject({ id: "s1", provider: "fake", effort: "low" });
    expect(log[3]).not.toHaveProperty("raw");
  });

  it("exits 1 when the request fails", async () => {
    const { code, err } = await run(new FakeProvider([]));
    expect(code).toBe(1);
    expect(err).toMatch(/Error: /);
  });

  it("takes -p and rejects an empty one", () => {
    expect(parseCliArgs(["-p", "summarize README.md"]).prompt).toBe("summarize README.md");
    expect(() => parseCliArgs(["--prompt", " "])).toThrow(UsageError);
  });
});
