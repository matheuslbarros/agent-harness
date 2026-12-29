import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineTool, type Tool, ToolError } from "@harness/tools";
import { z } from "zod";
import { parseFrontmatter } from "./frontmatter.ts";

export type SkillSource = "built-in" | "user" | "project";

/** The skills that ship with the harness. A user or project skill with the same name wins. */
export const BUILT_IN_SKILLS_FOLDER = join(import.meta.dirname, "..", "skills");

export interface Skill {
  readonly name: string;
  readonly description: string;
  readonly folder: string;
  readonly source: SkillSource;
}

export interface SkillFolder {
  readonly folder: string;
  readonly source: SkillSource;
}

export interface LoadedSkills {
  readonly skills: readonly Skill[];
  /** Skills that were skipped, and why, so the CLI can say so instead of failing quietly. */
  readonly problems: readonly string[];
}

const SkillFrontmatter = z.object({
  name: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]{0,63}$/,
      "use lowercase letters, digits and hyphens, up to 64 characters",
    ),
  description: z.string().min(1).max(1024),
});

/**
 * Reads only the frontmatter of every SKILL.md under the given folders. Later folders win on
 * a name clash, so pass your own folder first and the project's second.
 */
export async function loadSkills(folders: readonly SkillFolder[]): Promise<LoadedSkills> {
  const byName = new Map<string, Skill>();
  const problems: string[] = [];

  for (const { folder, source } of folders) {
    for (const entry of await subfolders(folder)) {
      const skillFolder = join(folder, entry);
      const file = join(skillFolder, "SKILL.md");
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch {
        continue;
      }
      const checked = SkillFrontmatter.safeParse(safeFrontmatter(text));
      if (!checked.success) {
        problems.push(`${file}: ${z.prettifyError(checked.error).replaceAll("\n", " ")}`);
        continue;
      }
      if (checked.data.name !== entry) {
        problems.push(`${file}: the name "${checked.data.name}" must match its folder "${entry}"`);
        continue;
      }
      byName.set(checked.data.name, { ...checked.data, folder: skillFolder, source });
    }
  }
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { skills, problems };
}

/** The part of the system prompt that lists skills. Only names and descriptions go in. */
export function skillsPrompt(skills: readonly Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((skill) => `- ${skill.name}: ${skill.description}`);
  return [
    "## Skills",
    "Skills hold instructions for particular kinds of work. When a task matches a skill's description,",
    "call load_skill with its name before you start, then follow it. Read any file it mentions with",
    "read_file, using the folder load_skill gives you. Don't load skills that don't fit the task.",
    ...lines,
  ].join("\n");
}

/** Reads a skill's full instructions, fresh from disk. */
export async function readSkillBody(skill: Skill): Promise<string> {
  const text = await readFile(join(skill.folder, "SKILL.md"), "utf8");
  return parseFrontmatter(text).body.trim();
}

/** What the skill folders hold now, compared with the last look. */
export interface SkillChanges {
  readonly added: readonly Skill[];
  readonly changed: readonly Skill[];
  readonly removed: readonly string[];
  readonly problems: readonly string[];
}

/**
 * The skills a session can load. It starts from the folders' contents and can look again, so a
 * skill written mid-session is usable at once without touching the frozen system prompt.
 */
export class SkillRegistry {
  readonly folders: readonly SkillFolder[];
  readonly #hidden: ReadonlySet<string>;
  #byName: Map<string, Skill>;

  private constructor(
    folders: readonly SkillFolder[],
    hidden: ReadonlySet<string>,
    skills: readonly Skill[],
  ) {
    this.folders = folders;
    this.#hidden = hidden;
    this.#byName = new Map(skills.map((skill) => [skill.name, skill]));
  }

  /** Loads the folders; later folders win on a name clash. Hidden names are left out. */
  static async load(
    folders: readonly SkillFolder[],
    hidden: readonly string[] = [],
  ): Promise<{ registry: SkillRegistry; problems: readonly string[] }> {
    const hiddenSet = new Set(hidden);
    const { skills, problems } = await loadSkills(folders);
    const shown = skills.filter((skill) => !hiddenSet.has(skill.name));
    return { registry: new SkillRegistry(folders, hiddenSet, shown), problems };
  }

  get skills(): readonly Skill[] {
    return [...this.#byName.values()];
  }

  get(name: string): Skill | undefined {
    return this.#byName.get(name);
  }

  /** Looks at the folders again and says what changed since the last look. */
  async refresh(): Promise<SkillChanges> {
    const { skills, problems } = await loadSkills(this.folders);
    const next = new Map(
      skills.filter((skill) => !this.#hidden.has(skill.name)).map((skill) => [skill.name, skill]),
    );
    const added: Skill[] = [];
    const changed: Skill[] = [];
    for (const skill of next.values()) {
      const before = this.#byName.get(skill.name);
      if (before === undefined) added.push(skill);
      else if (before.description !== skill.description || before.folder !== skill.folder)
        changed.push(skill);
    }
    const removed = [...this.#byName.keys()].filter((name) => !next.has(name));
    this.#byName = next;
    return { added, changed, removed, problems };
  }
}

/**
 * A note for the model about skills that changed mid-session. It goes into the history, since
 * the system prompt stays as the session began. Null when nothing changed.
 */
export function skillChangesNote(changes: SkillChanges): string | null {
  const lines = [
    ...changes.added.map((skill) => `- new: ${skill.name}: ${skill.description}`),
    ...changes.changed.map((skill) => `- updated: ${skill.name}: ${skill.description}`),
    ...changes.removed.map((name) => `- removed: ${name}`),
  ];
  if (lines.length === 0) return null;
  return [
    "[The skills changed since this session started. Load one with load_skill when a task matches it.",
    ...lines,
    "]",
  ].join("\n");
}

/** Anything load_skill can look skills up in: a fixed list or a registry. */
export interface SkillLookup {
  readonly skills: readonly Skill[];
  get(name: string): Skill | undefined;
}

export function createLoadSkillTool(source: readonly Skill[] | SkillLookup): Tool {
  const lookup: SkillLookup = Array.isArray(source)
    ? (() => {
        const byName = new Map((source as readonly Skill[]).map((skill) => [skill.name, skill]));
        return { skills: source as readonly Skill[], get: (name: string) => byName.get(name) };
      })()
    : (source as SkillLookup);
  return defineTool({
    name: "load_skill",
    description:
      "Load the full instructions of a skill listed in the system prompt or in a later note.",
    input: z.object({ name: z.string().min(1).describe("The skill's name, as listed.") }),
    async run(input) {
      const skill = lookup.get(input.name);
      if (skill === undefined) {
        const names = lookup.skills.map((known) => known.name).join(", ") || "none";
        throw new ToolError(`There is no skill named "${input.name}". Skills: ${names}.`);
      }
      const others = (await listFiles(skill.folder)).filter((file) => file !== "SKILL.md");
      const files =
        others.length === 0 ? "" : `\n\nOther files in this skill's folder: ${others.join(", ")}`;
      return `Skill: ${skill.name}\nFolder: ${skill.folder}\n\n${await readSkillBody(skill)}${files}`;
    },
  });
}

/** The text sent when the user types /<skill-name>, so the skill shapes that one message. */
export async function skillMessage(skill: Skill, request: string): Promise<string> {
  const body = await readSkillBody(skill);
  const ask = request.trim() === "" ? "Follow this skill now." : request.trim();
  return `Use the ${skill.name} skill (folder: ${skill.folder}) for this request.\n\n<skill name="${skill.name}">\n${body}\n</skill>\n\n${ask}`;
}

function safeFrontmatter(text: string): unknown {
  try {
    return parseFrontmatter(text).data;
  } catch {
    return null;
  }
}

async function subfolders(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function listFiles(folder: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory())
      files.push(...(await listFiles(join(folder, entry.name), `${prefix}${entry.name}/`)));
    else if (entry.isFile()) files.push(`${prefix}${entry.name}`);
  }
  return files;
}
