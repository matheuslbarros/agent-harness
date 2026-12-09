import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgents } from "../src/agents.ts";
import { makeFolder } from "./helpers.ts";

let cleanup: (() => Promise<void>) | undefined;
afterEach(() => cleanup?.());

describe("loadAgents", () => {
  it("starts with the built-ins, adds markdown agents and lets later folders win", async () => {
    const folder = await makeFolder({
      "user/agents/reviewer.md":
        "---\nname: reviewer\ndescription: Reviews diffs.\ntools: [read_file, grep]\neffort: medium\nmodel: small-model\n---\nReview carefully.\n",
      "project/agents/researcher.md":
        "---\nname: researcher\ndescription: Project researcher.\n---\nOnly look in src/.\n",
      "project/agents/bad.md": "---\nname: other\ndescription: x\n---\nbody\n",
      "project/agents/empty.md": "---\nname: empty\ndescription: x\n---\n",
    });
    cleanup = folder.cleanup;
    const { agents, problems } = await loadAgents([
      join(folder.root, "user/agents"),
      join(folder.root, "project/agents"),
    ]);

    expect(agents.map((agent) => agent.name)).toEqual(["researcher", "general", "reviewer"]);
    expect(agents.find((agent) => agent.name === "reviewer")).toEqual({
      name: "reviewer",
      description: "Reviews diffs.",
      systemPrompt: "Review carefully.",
      tools: ["read_file", "grep"],
      effort: "medium",
      model: "small-model",
    });
    const researcher = agents.find((agent) => agent.name === "researcher");
    expect(researcher?.systemPrompt).toBe("Only look in src/.");
    expect(researcher?.tools).toContain("grep");
    expect(problems).toHaveLength(2);
  });

  it("keeps the general agent's write tools and the researcher read-only", async () => {
    const { agents } = await loadAgents([]);
    expect(agents.find((agent) => agent.name === "researcher")?.tools).not.toContain("write_file");
    expect(agents.find((agent) => agent.name === "general")?.tools).toContain("edit_file");
  });
});
