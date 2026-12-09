import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { createOutputSaver } from "../src/output-store.ts";
import { readTools } from "../src/read-tools.ts";
import { createToolSet } from "../src/runner.ts";
import { createToolContext, defineTool } from "../src/tool.ts";
import type { Workspace } from "../src/workspace.ts";
import { makeWorkspace } from "./helpers.ts";

let workspace: Workspace;
let cleanup: () => Promise<void>;
beforeAll(async () => {
  ({ workspace, cleanup } = await makeWorkspace({}));
});
afterAll(() => cleanup());

const big = defineTool({
  name: "big",
  description: "Prints a lot.",
  input: z.object({}),
  run: async () => Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n"),
});

it("saves a long output to a file the read tools can reach, and returns a preview and pointer", async () => {
  const folder = join(workspace.root, ".harness/sessions/s1");
  const set = createToolSet([big, ...readTools()], createToolContext(workspace), {
    maxOutputChars: 1_000,
    saveOutput: createOutputSaver(workspace, folder),
  });
  const [result] = await set.execute([{ id: "call/1", name: "big", input: {} }], {} as never);
  const output = result?.output ?? "";
  expect(output.startsWith("line 1\nline 2\n")).toBe(true);
  expect(output).toMatch(
    /\[This output is \d+ characters, too long to show whole\. All of it is in \.harness\/sessions\/s1\/tool-results\/001-big-call1\.txt: read it in parts/,
  );
  expect(await readFile(join(folder, ".gitignore"), "utf8")).toBe("*\n");

  const [read] = await set.execute(
    [
      {
        id: "r",
        name: "read_file",
        input: {
          path: ".harness/sessions/s1/tool-results/001-big-call1.txt",
          offset: 499,
          limit: 2,
        },
      },
    ],
    {} as never,
  );
  expect(read?.output).toContain("line 500");
});

it("cuts the output when there's nowhere to save it", async () => {
  const set = createToolSet([big], createToolContext(workspace), { maxOutputChars: 100 });
  const [result] = await set.execute([{ id: "c", name: "big", input: {} }], {} as never);
  expect(result?.output).toMatch(/\[Output cut at 100 of \d+ characters\.\]$/);
});
