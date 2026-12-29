import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createToolContext, createToolSet, Workspace } from "@harness/tools";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILT_IN_SKILLS_FOLDER,
  createLoadSkillTool,
  loadSkills,
  SkillRegistry,
  skillChangesNote,
  skillMessage,
  skillsPrompt,
} from "../src/skills.ts";
import { makeFolder } from "./helpers.ts";

const skill = (name: string, description: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

let cleanup = async () => {};
afterEach(() => cleanup());

describe("loadSkills", () => {
  it("reads frontmatter only, lets project skills win, and reports bad ones", async () => {
    const made = await makeFolder({
      "user/commit-message/SKILL.md": skill("commit-message", "Mine"),
      "user/release-notes/SKILL.md": skill("release-notes", "Writes release notes"),
      "project/commit-message/SKILL.md": skill("commit-message", "The project's own"),
      "project/Bad_Name/SKILL.md": skill("Bad_Name", "x"),
      "project/wrong-folder/SKILL.md": skill("other-name", "x"),
      "project/no-frontmatter/SKILL.md": "just text",
      "project/empty-folder/notes.md": "no skill here",
    });
    cleanup = made.cleanup;

    const { skills, problems } = await loadSkills([
      { folder: join(made.root, "user"), source: "user" },
      { folder: join(made.root, "project"), source: "project" },
      { folder: join(made.root, "missing"), source: "project" },
    ]);

    expect(skills.map((s) => [s.name, s.description, s.source])).toEqual([
      ["commit-message", "The project's own", "project"],
      ["release-notes", "Writes release notes", "user"],
    ]);
    expect(problems).toHaveLength(3);
    expect(problems.join("\n")).toMatch(/must match its folder "wrong-folder"/);
  });
});

describe("skillsPrompt", () => {
  it("lists names and descriptions, never bodies", async () => {
    const made = await makeFolder({ "s/a/SKILL.md": skill("a", "Does A", "SECRET BODY") });
    cleanup = made.cleanup;
    const { skills } = await loadSkills([{ folder: join(made.root, "s"), source: "user" }]);
    const prompt = skillsPrompt(skills);
    expect(prompt).toContain("- a: Does A");
    expect(prompt).not.toContain("SECRET BODY");
    expect(skillsPrompt([])).toBe("");
  });
});

describe("load_skill", () => {
  it("returns the body, the folder and the other files", async () => {
    const made = await makeFolder({
      "skills/style/SKILL.md": skill("style", "House style", "Read examples.md first."),
      "skills/style/examples.md": "...",
      "skills/style/refs/more.md": "...",
      "ws/.keep": "",
    });
    cleanup = made.cleanup;
    const { skills } = await loadSkills([{ folder: join(made.root, "skills"), source: "user" }]);
    const workspace = await Workspace.open(join(made.root, "ws"));
    const tools = createToolSet([createLoadSkillTool(skills)], createToolContext(workspace));

    const [ok, missing] = await tools.execute(
      [
        { id: "1", name: "load_skill", input: { name: "style" } },
        { id: "2", name: "load_skill", input: { name: "nope" } },
      ],
      {} as never,
    );

    expect(ok?.output).toBe(
      `Skill: style\nFolder: ${join(made.root, "skills", "style")}\n\nRead examples.md first.\n\nOther files in this skill's folder: examples.md, refs/more.md`,
    );
    expect(missing).toMatchObject({
      isError: true,
      output: 'There is no skill named "nope". Skills: style.',
    });
  });
});

describe("skillMessage", () => {
  it("wraps the body around the user's request", async () => {
    const made = await makeFolder({ "s/a/SKILL.md": skill("a", "Does A", "Be brief.") });
    cleanup = made.cleanup;
    const { skills } = await loadSkills([{ folder: join(made.root, "s"), source: "user" }]);
    const message = await skillMessage(skills[0] as never, " fix the typo ");
    expect(message).toContain('<skill name="a">\nBe brief.\n</skill>');
    expect(message.endsWith("fix the typo")).toBe(true);
  });
});

describe("SkillRegistry", () => {
  it("sees new, changed and removed skills, and keeps hidden ones out", async () => {
    const made = await makeFolder({
      "s/keep/SKILL.md": skill("keep", "Stays"),
      "s/edit/SKILL.md": skill("edit", "Before"),
      "s/gone/SKILL.md": skill("gone", "Goes away"),
      "s/hidden/SKILL.md": skill("hidden", "Never shown"),
    });
    cleanup = made.cleanup;
    const folder = join(made.root, "s");
    const { registry } = await SkillRegistry.load([{ folder, source: "user" }], ["hidden"]);
    expect(registry.skills.map((known) => known.name)).toEqual(["edit", "gone", "keep"]);
    expect(skillChangesNote(await registry.refresh())).toBeNull();

    await mkdir(join(folder, "fresh"));
    await writeFile(join(folder, "fresh/SKILL.md"), skill("fresh", "Brand new"));
    await writeFile(join(folder, "edit/SKILL.md"), skill("edit", "After"));
    await rm(join(folder, "gone"), { recursive: true });
    const changes = await registry.refresh();
    expect(changes.added.map((known) => known.name)).toEqual(["fresh"]);
    expect(changes.changed.map((known) => known.description)).toEqual(["After"]);
    expect(changes.removed).toEqual(["gone"]);
    expect(skillChangesNote(changes)).toBe(
      [
        "[The skills changed since this session started. Load one with load_skill when a task matches it.",
        "- new: fresh: Brand new",
        "- updated: edit: After",
        "- removed: gone",
        "]",
      ].join("\n"),
    );
    expect(registry.get("fresh")?.description).toBe("Brand new");
    expect(registry.get("hidden")).toBeUndefined();
  });
});

describe("built-in skills", () => {
  it("all load, with names that match their folders", async () => {
    const { skills, problems } = await loadSkills([
      { folder: BUILT_IN_SKILLS_FOLDER, source: "built-in" },
    ]);
    expect(problems).toEqual([]);
    expect(skills.map((known) => known.name)).toEqual([
      "agent-creator",
      "learn-from-session",
      "skill-creator",
      "skill-eval",
      "skill-improver",
      "study",
      "tune-up",
    ]);
    for (const known of skills) expect(known.description).toMatch(/Use when/);
  });
});
