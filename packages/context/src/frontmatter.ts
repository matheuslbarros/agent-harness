import { parse } from "yaml";

export interface Frontmatter {
  readonly data: unknown;
  readonly body: string;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Splits a markdown file into its YAML frontmatter and its body. No frontmatter gives null data. */
export function parseFrontmatter(text: string): Frontmatter {
  const match = FENCE.exec(text);
  if (match === null) return { data: null, body: text };
  return { data: parse(match[1] ?? ""), body: text.slice(match[0].length) };
}
