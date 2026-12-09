import { join } from "node:path";
import { FakeProvider, type Item } from "@harness/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory.ts";
import { applyProposal, describeProposal, reflect } from "../src/reflect.ts";
import { makeFolder } from "./helpers.ts";

let root: string;
let cleanup: () => Promise<void>;
let store: MemoryStore;

beforeEach(async () => {
  ({ root, cleanup } = await makeFolder({}));
  store = new MemoryStore({ user: join(root, "user"), project: join(root, "project") });
});
afterEach(() => cleanup());

const chat: Item[] = [
  { type: "user", text: "Please always use double quotes, I hate single quotes." },
  { type: "assistant", text: "Got it.", calls: [], raw: { provider: "fake", items: [] } },
];

function proposing(changes: unknown[]) {
  return new FakeProvider([
    { calls: [{ id: "p1", name: "propose_memory_changes", input: { changes } }] },
  ]);
}

describe("reflect", () => {
  it("sends the chat and current memory, and returns the model's suggestions", async () => {
    await store.write("user/tools.md", "Tools the user likes", "- Biome (said 2026-12-01)");
    const provider = proposing([
      {
        action: "write",
        path: "user/code-style.md",
        description: "How the user likes code written",
        content: "- Double quotes (said 2026-12-09)",
        reason: "You said you always want double quotes.",
      },
    ]);
    const { proposals, dropped } = await reflect({
      provider,
      items: chat,
      store,
      today: "2026-12-09",
    });
    expect(dropped).toEqual([]);
    expect(proposals).toHaveLength(1);

    const request = provider.requests[0];
    expect(request?.effort).toBe("low");
    expect(request?.tools.map((tool) => tool.name)).toEqual(["propose_memory_changes"]);
    const sent = request?.history[0];
    expect(sent?.type === "user" && sent.text).toMatch(/Today is 2026-12-09/);
    expect(sent?.type === "user" && sent.text).toContain("## user/tools.md");
    expect(sent?.type === "user" && sent.text).toContain("USER: Please always use double quotes");
  });

  it("drops suggestions with secrets or missing content", async () => {
    const provider = proposing([
      {
        action: "write",
        path: "user/keys.md",
        description: "Keys",
        content: "api_key: abc",
        reason: "r",
      },
      { action: "write", path: "user/empty.md", description: null, content: null, reason: "r" },
      { action: "delete", path: "user/old.md", description: null, content: null, reason: "r" },
    ]);
    const { proposals, dropped } = await reflect({
      provider,
      items: chat,
      store,
      today: "2026-12-09",
    });
    expect(proposals.map((proposal) => proposal.path)).toEqual(["user/old.md"]);
    expect(dropped).toHaveLength(2);
  });

  it("asks nothing when the chat has nothing in it", async () => {
    const provider = new FakeProvider([]);
    expect(await reflect({ provider, items: [], store, today: "2026-12-09" })).toEqual({
      proposals: [],
      dropped: [],
    });
  });

  it("previews and applies a change", async () => {
    await store.write("user/style.md", "Style", "- Single quotes (said 2026-12-01)");
    const proposal = {
      action: "write" as const,
      path: "user/style.md",
      description: "Style",
      content: "- Double quotes (said 2026-12-09)",
      reason: "You corrected this.",
    };
    const { summary, preview } = await describeProposal(store, proposal);
    expect(summary).toBe("Update user/style.md: You corrected this.");
    expect(preview).toContain("-- Single quotes");
    expect(preview).toContain("+- Double quotes");
    await applyProposal(store, proposal);
    expect((await store.parsed("user/style.md")).body).toBe("- Double quotes (said 2026-12-09)");
  });
});
