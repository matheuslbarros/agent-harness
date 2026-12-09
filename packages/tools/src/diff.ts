/** A small line diff for approval previews. Big inputs get a summary instead of a diff. */
const MAX_DIFF_LINES = 2_000;
const CONTEXT_LINES = 2;

type Op = { readonly kind: " " | "-" | "+"; readonly line: string };

export function lineDiff(before: string, after: string): string {
  const a = toLines(before);
  const b = toLines(after);
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return `(${a.length} lines before, ${b.length} lines after; too long to show a diff)`;
  }
  return hunks(diffOps(a, b)).join("\n");
}

function toLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

// Longest common subsequence, then a walk that emits kept, removed and added lines.
function diffOps(a: readonly string[], b: readonly string[]): Op[] {
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const row = lcs[i] as Uint32Array;
      const below = lcs[i + 1] as Uint32Array;
      row[j] =
        a[i] === b[j]
          ? (below[j + 1] as number) + 1
          : Math.max(below[j] as number, row[j + 1] as number);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i++] as string });
      j++;
    } else if (
      ((lcs[i + 1] as Uint32Array)[j] as number) >= ((lcs[i] as Uint32Array)[j + 1] as number)
    ) {
      ops.push({ kind: "-", line: a[i++] as string });
    } else {
      ops.push({ kind: "+", line: b[j++] as string });
    }
  }
  while (i < a.length) ops.push({ kind: "-", line: a[i++] as string });
  while (j < b.length) ops.push({ kind: "+", line: b[j++] as string });
  return ops;
}

// Keeps changed lines with a little context around them, and marks the gaps.
function hunks(ops: readonly Op[]): string[] {
  const keep = ops.map((_op, index) =>
    ops
      .slice(Math.max(0, index - CONTEXT_LINES), index + CONTEXT_LINES + 1)
      .some((near) => near.kind !== " "),
  );
  const out: string[] = [];
  let skipped = false;
  ops.forEach((op, index) => {
    if (!keep[index]) {
      skipped = true;
      return;
    }
    if (skipped && out.length > 0) out.push("@@");
    skipped = false;
    out.push(`${op.kind}${op.line}`);
  });
  return out.length === 0 ? ["(no changes)"] : out;
}
