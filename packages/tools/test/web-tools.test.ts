import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApprovalRequest, createToolSet, type ToolSet } from "../src/runner.ts";
import { createToolContext } from "../src/tool.ts";
import {
  createWebFetchTool,
  createWebSearchTool,
  htmlToText,
  isPrivateHost,
} from "../src/web-tools.ts";
import { makeWorkspace } from "./helpers.ts";

type Fetch = typeof globalThis.fetch;

let cleanup: () => Promise<void>;
let context: ReturnType<typeof createToolContext>;

beforeEach(async () => {
  const made = await makeWorkspace({});
  cleanup = made.cleanup;
  context = createToolContext(made.workspace);
});
afterEach(() => cleanup());

async function call(tools: ToolSet, name: string, input: Record<string, unknown>) {
  const [result] = await tools.execute([{ id: "1", name, input }], {} as never);
  if (result === undefined) throw new Error("no result");
  return result;
}

describe("web_search", () => {
  it("sends the query to Tavily and lists the results", async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const fetch: Fetch = async (url, init) => {
      requests.push({ url: String(url), init });
      return Response.json({
        results: [
          { title: "Node 22", url: "https://nodejs.org/22", content: "Node   22 is LTS." },
          { title: null, url: "https://example.com", content: null },
        ],
      });
    };
    const tools = createToolSet([createWebSearchTool({ apiKey: "tvly-x", fetch })], context);
    const result = await call(tools, "web_search", {
      query: "node 22 lts",
      max_results: 2,
      topic: null,
      time_range: "month",
    });
    expect(result.output).toBe(
      "1. Node 22\n   https://nodejs.org/22\n   Node 22 is LTS.\n\n2. (no title)\n   https://example.com",
    );
    expect(requests[0]?.url).toBe("https://api.tavily.com/search");
    expect(new Headers(requests[0]?.init?.headers).get("authorization")).toBe("Bearer tvly-x");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      query: "node 22 lts",
      max_results: 2,
      topic: "general",
      search_depth: "basic",
      time_range: "month",
    });
  });

  it("reports an error from the service", async () => {
    const fetch: Fetch = async () => new Response("bad key", { status: 401 });
    const tools = createToolSet([createWebSearchTool({ apiKey: "x", fetch })], context);
    const result = await call(tools, "web_search", {
      query: "q",
      max_results: null,
      topic: null,
      time_range: null,
    });
    expect(result).toEqual({
      callId: "1",
      isError: true,
      output: "The search service answered 401: bad key",
    });
  });
});

describe("web_fetch", () => {
  const page = `<html><head><title>Docs &amp; more</title><script>evil()</script></head>
    <body><h1>Hello</h1><p>Read <a href="/guide">the guide</a> first.</p>
    <ul><li>one</li><li>two</li></ul></body></html>`;

  function setup(fetch: Fetch, allowedDomains: string[] = []) {
    const asked: ApprovalRequest[] = [];
    const tools = createToolSet([createWebFetchTool({ allowedDomains, fetch })], context, {
      approve: async (request) => {
        asked.push(request);
        return "always";
      },
    });
    return { asked, tools };
  }

  it("asks once per site, then reads pages there freely", async () => {
    const fetch: Fetch = async () =>
      new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    const { asked, tools } = setup(fetch);
    const first = await call(tools, "web_fetch", { url: "https://docs.example.com/a" });
    await call(tools, "web_fetch", { url: "https://docs.example.com/b" });
    expect(asked).toEqual([
      {
        tool: "web_fetch",
        summary: "Fetch https://docs.example.com/a",
        always: "every page on docs.example.com",
      },
    ]);
    expect(first.output).toBe(
      "https://docs.example.com/a\n\nTitle: Docs & more\n\n# Hello\n\nRead [the guide](https://docs.example.com/guide) first.\n\n- one\n- two",
    );
  });

  it("doesn't ask for allowed domains and their subdomains", async () => {
    const fetch: Fetch = async () =>
      new Response("plain", { headers: { "content-type": "text/plain" } });
    const { asked, tools } = setup(fetch, ["example.com"]);
    const result = await call(tools, "web_fetch", { url: "https://api.example.com/x" });
    expect(asked).toEqual([]);
    expect(result.output).toBe("https://api.example.com/x\n\nplain");
  });

  it("refuses local and private addresses", async () => {
    const { tools } = setup(async () => new Response("secret"), ["localhost", "10.0.0.1"]);
    for (const url of ["http://localhost:3000", "http://10.0.0.1/", "file:///etc/passwd"]) {
      expect((await call(tools, "web_fetch", { url })).isError).toBe(true);
    }
  });

  it("stops at a redirect to another site", async () => {
    const fetch: Fetch = async () =>
      new Response(null, { status: 302, headers: { location: "https://other.org/x" } });
    const { tools } = setup(fetch, ["example.com"]);
    const result = await call(tools, "web_fetch", { url: "https://example.com/go" });
    expect(result.output).toBe(
      "https://example.com/go redirects to https://other.org/x, on another site. Call web_fetch with that URL to read it.",
    );
  });

  it("refuses files that aren't text", async () => {
    const fetch: Fetch = async () =>
      new Response("%PDF", { headers: { "content-type": "application/pdf" } });
    const { tools } = setup(fetch, ["example.com"]);
    const result = await call(tools, "web_fetch", { url: "https://example.com/a.pdf" });
    expect(result).toMatchObject({ isError: true });
  });
});

describe("isPrivateHost", () => {
  it("tells private addresses from public ones", () => {
    for (const host of [
      "localhost",
      "intranet",
      "printer.local",
      "127.0.0.1",
      "192.168.1.4",
      "172.20.0.1",
      "169.254.169.254",
      "[::1]",
      "fd00::1",
    ]) {
      expect(isPrivateHost(host), host).toBe(true);
    }
    for (const host of ["example.com", "8.8.8.8", "172.32.0.1", "2001:4860:4860::8888"]) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });
});

describe("htmlToText", () => {
  it("decodes entities and drops styles", () => {
    expect(htmlToText("<style>p{}</style><p>a&nbsp;&lt;b&gt; &#233;</p>", "https://x.org")).toBe(
      "a <b> é",
    );
  });
});
