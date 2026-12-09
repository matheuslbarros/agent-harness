import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolError } from "../src/errors.ts";
import { Workspace } from "../src/workspace.ts";
import { makeWorkspace } from "./helpers.ts";

describe("Workspace", () => {
  let cleanup: () => Promise<void> = async () => {};
  afterEach(() => cleanup());

  it("resolves paths inside the root and shows them relative to it", async () => {
    const made = await makeWorkspace({ "src/a.ts": "x" });
    cleanup = made.cleanup;
    const real = await made.workspace.resolve("src/a.ts");
    expect(made.workspace.display(real)).toBe("src/a.ts");
    expect(made.workspace.display(await made.workspace.resolve("."))).toBe(".");
  });

  it.each(["../secret.txt", "/etc/passwd", "src/../../secret.txt"])("refuses %s", async (path) => {
    const made = await makeWorkspace({ "src/a.ts": "x" });
    cleanup = made.cleanup;
    await writeFile(join(made.base, "secret.txt"), "no");
    await expect(made.workspace.resolve(path)).rejects.toThrow(/outside the workspace/);
  });

  it("refuses a symlink that points outside", async () => {
    const made = await makeWorkspace({});
    cleanup = made.cleanup;
    await mkdir(join(made.base, "outside"));
    await writeFile(join(made.base, "outside", "secret.txt"), "no");
    await symlink(join(made.base, "outside"), join(made.workspace.root, "link"));
    await expect(made.workspace.resolve("link/secret.txt")).rejects.toThrow(
      /outside the workspace/,
    );
  });

  it("reports a missing path as a tool error", async () => {
    const made = await makeWorkspace({});
    cleanup = made.cleanup;
    await expect(made.workspace.resolve("nope.txt")).rejects.toBeInstanceOf(ToolError);
  });
});

describe("read-only folders", () => {
  let cleanup: () => Promise<void> = async () => {};
  afterEach(() => cleanup());

  it("can be read by absolute path but never written, even inside the workspace", async () => {
    const made = await makeWorkspace({ ".harness/skills/s/SKILL.md": "x" });
    cleanup = made.cleanup;
    await mkdir(join(made.base, "user-skills"));
    await writeFile(join(made.base, "user-skills", "a.md"), "y");
    const workspace = await Workspace.open(made.workspace.root, {
      readOnlyFolders: [
        join(made.base, "user-skills"),
        join(made.workspace.root, ".harness/skills"),
      ],
    });

    const outside = await workspace.resolve(join(made.base, "user-skills", "a.md"));
    expect(workspace.display(outside)).toBe(outside);
    await expect(workspace.resolve(".harness/skills/s/SKILL.md")).resolves.toMatch(/SKILL\.md$/);
    await expect(workspace.resolveForWrite(".harness/skills/s/SKILL.md")).rejects.toThrow(
      /read-only/,
    );
    await expect(workspace.resolveForWrite(".harness/skills/new.md")).rejects.toThrow(/read-only/);
    await expect(workspace.resolveForWrite(join(made.base, "user-skills", "a.md"))).rejects.toThrow(
      /outside the workspace/,
    );
  });
});

describe("extra folders", () => {
  let cleanup: () => Promise<void> = async () => {};
  afterEach(() => cleanup());

  it("can be read and written by absolute path, even before they exist", async () => {
    const made = await makeWorkspace({});
    cleanup = made.cleanup;
    const skills = join(made.base, "home", "skills");
    const workspace = await Workspace.open(made.workspace.root, { extraFolders: [skills] });
    const target = await workspace.resolveForWrite(join(skills, "new", "SKILL.md"));
    expect(target).toMatch(/home[/\\]skills[/\\]new[/\\]SKILL\.md$/);
    await expect(workspace.resolveForWrite(join(made.base, "home", "other.md"))).rejects.toThrow(
      /outside the workspace/,
    );
  });
});
