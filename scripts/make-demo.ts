// Draws docs/demo.svg: an animated terminal showing a short session, for the README.
// The output format matches the real CLI; the session itself is written by hand.
// Run with: npm run demo
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Style = "plain" | "dim" | "bold" | "green" | "red" | "accent" | "prompt" | "answer";

interface Line {
  readonly text: string;
  readonly style?: Style;
  /** Typed character by character, like user input. */
  readonly typed?: boolean;
  /** Seconds to wait before this line appears. */
  readonly pause?: number;
}

const SESSION: readonly Line[] = [
  { text: "$ npm start", typed: true, style: "plain" },
  {
    text: "agent-harness (study project): openai gpt-6.2-astra, effort high",
    style: "dim",
    pause: 0.6,
  },
  { text: "Workspace: ~/demo (you approve every change)", style: "dim" },
  { text: "", pause: 0.2 },
  { text: "> Fix the bug in calc.py and run the tests", typed: true, style: "prompt", pause: 0.4 },
  { text: '→ read_file {"path":"calc.py"}', style: "dim", pause: 0.9 },
  {
    text: '→ edit_file {"path":"calc.py","old_string":"return a - b","new_string":"return a + b"}',
    style: "dim",
    pause: 0.8,
  },
  { text: "? Change calc.py (edit_file)", style: "bold", pause: 0.3 },
  { text: " def add(a, b):", style: "dim" },
  { text: "-    return a - b", style: "red" },
  { text: "+    return a + b", style: "green" },
  {
    text: "Allow? (y)es, (n)o, (a)lways for this tool in this session: y",
    style: "accent",
    pause: 0.5,
  },
  { text: '→ run_command {"command":"python -m unittest"}', style: "dim", pause: 0.8 },
  { text: "? Run: python -m unittest (run_command)", style: "bold", pause: 0.3 },
  {
    text: "Allow? (y)es, (n)o, (a)lways for this exact command in this session: a",
    style: "accent",
    pause: 0.5,
  },
  {
    text: "Fixed add() in calc.py: it returned a - b and now returns a + b. All 3 tests pass.",
    style: "answer",
    pause: 1.2,
  },
  { text: "[tokens: 6182 in (3072 cached), 148 out]", style: "dim", pause: 0.3 },
  { text: "", pause: 0.2 },
  { text: "> Remember that I like short answers", typed: true, style: "prompt", pause: 0.6 },
  {
    text: '→ memory_write {"path":"user/answer-style.md","description":"How the user likes answers"…',
    style: "dim",
    pause: 0.9,
  },
  { text: "(memory saved: user/answer-style.md)", style: "green", pause: 0.3 },
  { text: "Got it: short answers from now on, in every project.", style: "answer", pause: 0.6 },
];

const WIDTH = 900;
const PAD_X = 20;
const TITLE_BAR = 36;
const TOP = TITLE_BAR + 26;
const LINE_HEIGHT = 21;
const FONT_SIZE = 14;
/** Width of one character in the monospace font, close enough for the typing cover. */
const CHAR_WIDTH = 8.45;
const TYPE_SECONDS_PER_CHAR = 0.045;
const HOLD_SECONDS = 5;

const COLORS: Record<Style, string> = {
  plain: "#e6edf3",
  dim: "#8b949e",
  bold: "#e6edf3",
  green: "#3fb950",
  red: "#f85149",
  accent: "#d2a8ff",
  prompt: "#79c0ff",
  answer: "#e6edf3",
};
const BACKGROUND = "#0d1117";

function xmlEscape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function percent(seconds: number, total: number): string {
  return `${((seconds / total) * 100).toFixed(3)}%`;
}

function build(): string {
  // Work out when each line starts and, for typed lines, when typing ends.
  let clock = 0.5;
  const timed = SESSION.map((line) => {
    clock += line.pause ?? 0.15;
    const start = clock;
    const end = line.typed === true ? start + line.text.length * TYPE_SECONDS_PER_CHAR : start;
    clock = end;
    return { ...line, start, end };
  });
  const total = clock + HOLD_SECONDS;
  const fadeOut = percent(total - 0.6, total);
  const height = TOP + SESSION.length * LINE_HEIGHT + 16;

  const css: string[] = [
    `text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:${FONT_SIZE}px;white-space:pre}`,
    ".b{font-weight:700}",
    // With reduced motion, show the whole session at once.
    "@media (prefers-reduced-motion:reduce){g[class]{animation:none!important;opacity:1!important}rect[class]{animation:none!important;opacity:0}}",
  ];
  const body: string[] = [];

  timed.forEach((line, index) => {
    if (line.text === "") return;
    const y = TOP + index * LINE_HEIGHT;
    const show = percent(line.start, total);
    css.push(
      `@keyframes l${index}{0%,${show}{opacity:0}${percent(line.start + 0.01, total)},${fadeOut}{opacity:1}100%{opacity:0}}`,
      `.l${index}{opacity:0;animation:l${index} ${total.toFixed(2)}s linear infinite}`,
    );
    const style = line.style ?? "plain";
    const weight = style === "bold" ? ' class="b"' : "";
    body.push(
      `<g class="l${index}"><text x="${PAD_X}" y="${y}" fill="${COLORS[style]}"${weight}>${xmlEscape(line.text)}</text>`,
    );
    if (line.typed === true) {
      // A background-coloured block slides right one character at a time, uncovering the text.
      const width = Math.ceil(line.text.length * CHAR_WIDTH) + 4;
      const frames: string[] = [`0%,${show}{transform:translateX(0)}`];
      for (let i = 1; i <= line.text.length; i++) {
        const at = line.start + i * TYPE_SECONDS_PER_CHAR;
        frames.push(
          `${percent(at, total)}{transform:translateX(${(i * CHAR_WIDTH).toFixed(1)}px)}`,
        );
      }
      frames.push(`100%{transform:translateX(${width}px)}`);
      css.push(
        `@keyframes t${index}{${frames.join("")}}`,
        `.t${index}{animation:t${index} ${total.toFixed(2)}s step-end infinite}`,
      );
      body.push(
        `<rect class="t${index}" x="${PAD_X}" y="${y - FONT_SIZE}" width="${width}" height="${LINE_HEIGHT}" fill="${BACKGROUND}"/>`,
      );
    }
    body.push("</g>");
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="A terminal session with agent-harness: it fixes a bug after asking to approve the edit, runs the tests after asking to approve the command, and saves a preference to memory.">
<style>${css.join("")}</style>
<rect width="${WIDTH}" height="${height}" rx="10" fill="${BACKGROUND}"/>
<rect width="${WIDTH}" height="${TITLE_BAR}" rx="10" fill="#161b22"/>
<rect y="${TITLE_BAR - 10}" width="${WIDTH}" height="10" fill="#161b22"/>
<circle cx="22" cy="18" r="6" fill="#ff5f57"/><circle cx="42" cy="18" r="6" fill="#febc2e"/><circle cx="62" cy="18" r="6" fill="#28c840"/>
<text x="${WIDTH / 2}" y="23" fill="#8b949e" text-anchor="middle" style="font-size:13px">agent-harness</text>
${body.join("\n")}
</svg>
`;
}

const folder = join(import.meta.dirname, "..", "docs");
await mkdir(folder, { recursive: true });
await writeFile(join(folder, "demo.svg"), build());
console.log(`Wrote ${join(folder, "demo.svg")}`);
