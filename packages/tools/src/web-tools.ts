import { isIP } from "node:net";
import { z } from "zod";
import { ToolError } from "./errors.ts";
import { defineTool, type Tool } from "./tool.ts";

type Fetch = typeof globalThis.fetch;

export interface WebSearchOptions {
  readonly apiKey: string;
  /** For tests. Defaults to the global fetch. */
  readonly fetch?: Fetch;
}

const TAVILY_URL = "https://api.tavily.com/search";
const SEARCH_TIMEOUT_MS = 30_000;

const SearchResponse = z.object({
  results: z.array(
    z.object({
      title: z.string().nullish(),
      url: z.string(),
      content: z.string().nullish(),
    }),
  ),
});

/** Searches the web with Tavily and returns titles, links and snippets. */
export function createWebSearchTool(options: WebSearchOptions): Tool {
  const fetch = options.fetch ?? globalThis.fetch;
  return defineTool({
    name: "web_search",
    description:
      "Search the web. Returns up to 10 results, each with a title, URL and a snippet of the " +
      "page. Read a result in full with web_fetch. Write the query as you'd type it into a " +
      "search engine. Queries go to Tavily, a search service, so never put secrets or private " +
      "file contents in them.",
    input: z.object({
      query: z.string().min(1).max(400).describe("What to search for."),
      max_results: z
        .int()
        .min(1)
        .max(10)
        .nullable()
        .describe("How many results, 1 to 10. Null for 5."),
      topic: z
        .enum(["general", "news"])
        .nullable()
        .describe("news for recent events, general otherwise. Null for general."),
      time_range: z
        .enum(["day", "week", "month", "year"])
        .nullable()
        .describe("Only pages published in this recent period. Null for any time."),
    }),
    async run(input) {
      let response: Response;
      try {
        response = await fetch(TAVILY_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({
            query: input.query,
            max_results: input.max_results ?? 5,
            topic: input.topic ?? "general",
            search_depth: "basic",
            ...(input.time_range === null ? {} : { time_range: input.time_range }),
          }),
          signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        });
      } catch (error) {
        throw new ToolError(`The search didn't go through: ${describeError(error)}`);
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new ToolError(
          `The search service answered ${response.status}${detail === "" ? "" : `: ${detail}`}`,
        );
      }
      const parsed = SearchResponse.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw new ToolError("The search service sent an answer I can't read.");
      const { results } = parsed.data;
      if (results.length === 0) return `No results for "${input.query}".`;
      return results
        .map((result, index) => {
          const snippet = (result.content ?? "").replace(/\s+/g, " ").trim();
          return `${index + 1}. ${result.title ?? "(no title)"}\n   ${result.url}${snippet === "" ? "" : `\n   ${snippet}`}`;
        })
        .join("\n\n");
    },
  });
}

export interface WebFetchOptions {
  /**
   * Sites that are fetched without asking, such as "docs.python.org". An entry also covers
   * its subdomains. Any other site asks once, and "always" covers it for the session.
   */
  readonly allowedDomains?: readonly string[];
  /** For tests. Defaults to the global fetch. */
  readonly fetch?: Fetch;
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_PAGE_BYTES = 5_000_000;
const MAX_REDIRECTS = 5;

/** Reads a web page and returns it as plain text with links kept. */
export function createWebFetchTool(options: WebFetchOptions = {}): Tool {
  const fetch = options.fetch ?? globalThis.fetch;
  const allowed = (options.allowedDomains ?? []).map((domain) => domain.trim().toLowerCase());

  return defineTool({
    name: "web_fetch",
    description:
      "Read a web page by URL and get its text, with links kept as [text](url). HTML is turned " +
      "into text; JSON and plain text come back as they are. The user approves each new site " +
      "unless it's on their allow list. Only public http and https addresses work.",
    input: z.object({
      url: z.string().min(1).describe("The full URL, starting with https:// or http://."),
    }),
    approvalScope(input) {
      const host = hostOf(input.url);
      if (host === null) return null; // run() explains what's wrong with it
      return isAllowedHost(host, allowed) ? null : host;
    },
    async describe(input) {
      const host = hostOf(input.url) ?? input.url;
      return { summary: `Fetch ${input.url}`, always: `every page on ${host}` };
    },
    async run(input) {
      let url = checkUrl(input.url);
      const host = url.hostname;
      let response: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        try {
          response = await fetch(url, {
            redirect: "manual",
            headers: { Accept: "text/html, text/plain, application/json;q=0.9, */*;q=0.1" },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
        } catch (error) {
          throw new ToolError(`Couldn't fetch ${url.href}: ${describeError(error)}`);
        }
        const location = response.headers.get("location");
        if (response.status < 300 || response.status >= 400 || location === null) break;
        const next = checkUrl(new URL(location, url).href);
        // Approval was for one site, so a redirect elsewhere needs its own call.
        if (next.hostname !== host) {
          return `${url.href} redirects to ${next.href}, on another site. Call web_fetch with that URL to read it.`;
        }
        url = next;
        response = undefined;
      }
      if (response === undefined) throw new ToolError(`Too many redirects from ${input.url}.`);
      if (!response.ok) throw new ToolError(`${url.href} answered ${response.status}.`);

      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      const isHtml = type.includes("html");
      if (!isHtml && !type.startsWith("text/") && !type.includes("json") && type !== "") {
        throw new ToolError(`${url.href} is ${type}, not a page I can read as text.`);
      }
      const body = await readCapped(response, MAX_PAGE_BYTES);
      const text = isHtml ? htmlToText(body, url.href) : body;
      return `${url.href}\n\n${text.trim() === "" ? "(the page has no text)" : text.trim()}`;
    },
  });
}

function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isAllowedHost(host: string, allowed: readonly string[]): boolean {
  return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Refuses anything but public http(s) addresses, so a page can't point the agent at your network. */
function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError(`${raw} isn't a full URL. Start it with https://.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ToolError(`Only http and https URLs can be fetched, not ${url.protocol}`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ToolError("URLs with a user name or password in them aren't fetched.");
  }
  if (isPrivateHost(url.hostname)) {
    throw new ToolError(`${url.hostname} is a local or private address, which isn't fetched.`);
  }
  return url;
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(host);
  if (version === 0) {
    // A name with no dot, or a local-only suffix, points inside your network.
    return (
      !host.includes(".") ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    );
  }
  if (version === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (version === 6) {
    return (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80") ||
      host.startsWith("::ffff:")
    );
  }
  return false;
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ToolError(`The page is over ${maxBytes} bytes, too big to read.`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Turns HTML into readable text: drops scripts and styles, keeps headings, list items and
 * links ([text](url)), and decodes entities. Rough, but enough for a model to read a page.
 */
export function htmlToText(html: string, baseUrl: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  let text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|head|iframe)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) =>
      link(String(href), stripTags(String(inner)), baseUrl),
    )
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => `\n\n${"#".repeat(Number(level))} `)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(
      /<\/(p|div|section|article|header|footer|main|nav|tr|h[1-6]|ul|ol|table|pre|blockquote)>/gi,
      "\n\n",
    )
    .replace(/<(td|th)\b[^>]*>/gi, " | ");
  text = decodeEntities(stripTags(text))
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const heading = title === undefined ? "" : decodeEntities(stripTags(title)).trim();
  return heading === "" ? text : `Title: ${heading}\n\n${text}`;
}

function link(href: string, text: string, baseUrl: string): string {
  const label = text.replace(/\s+/g, " ").trim();
  if (label === "") return "";
  if (href === "" || href.startsWith("#") || /^(javascript|mailto|tel):/i.test(href)) return label;
  try {
    return `[${label}](${new URL(decodeEntities(href), baseUrl).href})`;
  } catch {
    return label;
  }
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X"))
      return fromCodePoint(Number.parseInt(code.slice(2), 16), match);
    if (code.startsWith("#")) return fromCodePoint(Number.parseInt(code.slice(1), 10), match);
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function fromCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "it took too long.";
  if (error instanceof Error && error.cause instanceof Error) return error.cause.message;
  return error instanceof Error ? error.message : String(error);
}
