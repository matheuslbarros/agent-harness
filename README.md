# agent-harness

> **For study and experimentation only.** This is a personal learning project for understanding how agent harnesses work: the model loop, tools, permissions, planning, skills, memory, subagents and context management. It is not production software. Expect breaking changes, rough edges and missing safety features. Don't run it against data or systems you care about.

A small TypeScript CLI agent harness that talks to OpenAI and Anthropic through one provider interface. It's built in small milestones, and each one ends with something you can run and a test suite that stays green.

## Status

| #   | Milestone                | State                                                                 |
| --- | ------------------------ | --------------------------------------------------------------------- |
| 0   | Scaffold                 | Done, except a first live OpenAI call (needs an API key)              |
| 1   | Loop on a fake provider  | Done: 14 tests, no API calls                                          |
| 2   | OpenAI provider and CLI  | Built and tested offline; not yet run against the live API            |
| 3   | Anthropic provider       | Built and tested offline with shared contract tests; not yet run live |
| 4   | Read tools               | Done: read_file, ls, glob and grep, tested offline                    |
| 5   | Writes with permission   | Done: write_file and edit_file, each change approved in the chat      |
| 6   | Planning (`write_todos`) | Done: the plan prints in the chat as steps are ticked off             |
| 7   | Skills                   | Done: SKILL.md folders, `load_skill`, `/skills` and `/<skill-name>`   |
| 8   | Memory                   | Done: memory files and index, five memory tools, `/memory`            |
| 9   | Memory reflection        | Done: a review on `/exit` or `/reflect`; you approve each change      |
| 10  | Subagents                | Done: a `task` tool, built-in and markdown agents, parallel runs      |
| 11  | Context management       | Done: long outputs saved to files, server-side compaction, caching    |
| 12  | MCP tools                | Done: stdio servers from config files, each call approved             |
| 13  | Ship it                  | Done: session log, headless `-p` mode and live smoke tasks            |

## How it fits together

```
apps/cli ──input──▶ core: runTurn loop ──request──▶ ModelProvider (openai | anthropic | fake)
   ▲                    │        ▲                         │
   └──────events────────┘        └─────────stream──────────┘
                        │
                tool calls ▼
        permission gate ─▶ tool registry ─▶ file tools, todos, skills, memory, task, MCP
```

- **`packages/core`**: neutral item types, the `ModelProvider` interface, `runTurn`, the session, the event bus and a scripted `FakeProvider` for tests. No runtime dependencies.
- **`packages/providers`**: one adapter per API that maps neutral items to and from that API. The OpenAI adapter uses the Responses API with `store: false` and replays encrypted reasoning. The Anthropic adapter uses the Messages API with adaptive thinking, automatic prompt caching and server-side refusal fallbacks (a declined request is retried on a fallback model the API picks), and replays thinking blocks unchanged. Both pass the same contract tests.
- **`apps/cli`**: a terminal chat that streams the answer and prints token usage after each turn.
- **`packages/tools`**: tools defined with a Zod schema. The schema becomes the JSON schema the model sees, and every input is checked against it before the tool runs, so a malformed or cut-off input becomes an error result instead of a crash. The read tools (`read_file`, `ls`, `glob`, `grep`) and write tools (`write_file`, `edit_file`) only see one workspace folder: paths that leave it by `..`, an absolute path or a symlink are refused, `.git` can't be written, and long outputs are cut. A write runs only after you approve it, and a file must be read before it is changed, so the agent can't overwrite what it hasn't seen. `write_todos` keeps the agent's plan for multi-step work, and the chat prints it each time it changes.
- **`packages/context`**: skills and memory. A skill is a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`, then instructions). Only names and descriptions go into the system prompt; the model calls `load_skill` for the full text when a task fits. Skill folders are read-only to the agent.
- **`packages/mcp`**: starts MCP servers over stdio and turns their tools into `mcp__<server>__<tool>` tools that ask before each call.

## Rules the loop keeps

1. **Append-only history.** Items are frozen once appended and never edited or removed.
2. **Replay provider output exactly.** Each assistant item keeps the provider's raw items (reasoning, compaction) to send back unchanged.
3. **One provider per session.** A turn from another provider is rejected.
4. **Frozen system prompt and tools** for the whole session.
5. **Errors are results.** A failed tool goes back to the model as an error result; only API errors throw.
6. **One reply per turn.** Every tool call gets exactly one result, sent back together.
7. **Map every ending** to `done`, `tool_calls`, `paused`, `truncated` or `refused`, and never run tools from a `truncated` or `refused` turn.

## Getting started

Needs Node 22.18 or later.

```sh
npm install
npm test
npm run typecheck
npm run lint
```

To chat, copy `.env.example` to `.env`, fill in the key for the provider you use, then run:

```sh
npm start                          # gpt-6.2-astra, effort high
npm start -- --effort low          # faster and cheaper
npm start -- --model <model-id>    # another OpenAI model
npm start -- --provider anthropic  # claude-opus-5-5
npm start -- --provider fake       # echoes you back, no API key or calls
npm start -- --workspace ../other  # let the agent read another folder
npm start -- -p "Summarize README.md"  # one request, no chat
```

For Anthropic, sign in with `ant auth login` or set `ANTHROPIC_API_KEY` in `.env`.

In the chat, `/help` lists commands and `/exit` (or Ctrl+D) leaves. The agent works in the workspace, which is the folder you start it from unless you pass `--workspace`. Before any change it shows a diff and asks: `y` allows it, `n` refuses it, and `a` allows that tool for the rest of the session. It can't run commands.

## Headless mode and session logs

`-p` (or `--prompt`) runs one request with no chat. The answer goes to stdout and everything else (tool calls, subagent progress, token counts) to stderr, so you can pipe the answer on. The exit code is 0 when the agent finished and 1 otherwise. With no one to approve, the agent can read but not change anything, project MCP servers don't start, and there's no memory review.

Every session, chat or headless, writes `<workspace>/.harness/sessions/<session-id>/session.jsonl`: one JSON object per line for the session's settings, each user message, assistant message and tool call, tool results, token usage, compactions and the end of each turn. It's the first place to look when a run goes wrong. The folder has its own `.gitignore`.

## Trying it live

Everything above was built and tested offline with fake providers. [SMOKE.md](SMOKE.md) has five short tasks to run against OpenAI and Anthropic: reading, an approved edit, a skill, memory across sessions, and subagents in headless mode.

## Skills

Skills live in `~/.harness/skills/` (yours, for every project) and `<workspace>/.harness/skills/` (one project's; a project skill with the same name wins). Each is a folder named after the skill:

```
.harness/skills/commit-message/
  SKILL.md      frontmatter (name, description) and the instructions
  examples.md   any files the instructions point to
```

This repo ships one, `commit-message`, as an example. In the chat, `/skills` lists them and `/commit-message <request>` sends a request with that skill attached. Otherwise the agent loads a skill itself when a task matches its description, so write descriptions that say what the skill does and when to use it.

## Memory

The agent learns about you as you work and brings it back when it's useful. Memory is plain markdown in two folders:

- `~/.harness/memory/` is about you and follows you to every project (`user/...` paths).
- `<workspace>/.harness/memory/` is about one project (`project/...` paths).

Each file covers one subject and has a `description` in its frontmatter. Each folder keeps a `MEMORY.md` index with one line per file, and only that index goes into the system prompt; the agent reads a file with `memory_read` or `memory_search` when its subject matters. It saves with `memory_write` or `memory_edit` when you ask it to remember something, correct it, or state a preference, and each line ends with its source and date. Writes that look like passwords, keys or tokens are refused. The file tools can read the memory folders but not change them.

In the chat, `/memory` shows the index, `/memory forget <path>` deletes a file and `/memory forget <path> <text>` removes the lines containing that text. You can also edit the files by hand.

When you leave with `/exit`, a smaller model (`gpt-6.1-terra`, or `claude-opus-5-5` with Anthropic, both at low effort) reviews the chat for anything worth remembering that the agent didn't save, such as a correction or a stated preference. Each suggestion shows as a diff, and you answer `y` or `n`; nothing is saved without your yes. `/reflect` runs the same review mid-chat, `--no-reflect` turns it off, and `--reflect-model <id>` picks another model. Ctrl+D leaves without a review, since there's no one left to answer.

## Subagents

The main agent can hand a self-contained piece of work to a helper with the `task` tool. The helper starts with a fresh context, uses only the tools its definition names, and returns only its final answer, so a big search doesn't fill the main conversation. Several `task` calls in one turn run at the same time, helpers can't start helpers of their own, and every file change a helper makes still asks for your approval.

Two helpers are built in: `researcher` (reads only) and `general` (may change files). Add your own, or replace a built-in, with a markdown file in `~/.harness/agents/` or `<workspace>/.harness/agents/`:

```markdown
---

name: reviewer
description: Reviews a diff or a file for bugs. Use before finishing a change.
tools: [read_file, grep, glob] # optional; read-only tools by default
effort: low # optional: low, medium or high
model: gpt-6.1-terra # optional; the main model by default
---

You review code for correctness bugs. Report each with its file and line.
```

`/agents` lists them. Helpers show progress as one line per tool call, prefixed with their name.

## Context management

Three things keep long sessions inside the model's context window:

- **Long tool outputs go to a file.** An output over 30,000 characters is saved under `<workspace>/.harness/sessions/<session-id>/tool-results/`, and the model gets the first part plus the file's path, so it can read the rest in pieces with `read_file` or `grep`. That folder has its own `.gitignore`, and the file tools can read it but not change it.
- **Server-side compaction.** Past 150,000 input tokens, the provider summarizes earlier context itself: OpenAI with `context_management: [{type: "compaction"}]`, Anthropic with the `compact_20260112` edit. The summary comes back as an item the harness keeps and sends back, and the chat prints a line when it happens. For OpenAI, input before the latest compaction item is left out of later requests.
- **Prompt caching.** Anthropic requests use automatic caching, and OpenAI requests carry a `prompt_cache_key` per session. The token line after each turn shows how much input was cached.

## MCP servers

MCP servers add tools from other programs. List them under `mcpServers` in `~/.harness/config.json` (yours) or `harness.config.json` in the workspace (the project's):

```json
{
  "mcpServers": {
    "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] },
    "notes": { "command": "node", "args": ["notes-server.js"], "env": { "NOTES_DIR": "./notes" } }
  }
}
```

Each server starts over stdio when the chat starts. Its tools show up as `mcp__<server>__<tool>`, and every call shows its arguments and waits for your `y`, `n` or `a`, since the harness can't tell what a tool does. A project's config file can start any program, so the harness asks before starting each of its servers; your own file's servers start without asking. A server gets a small set of environment variables (PATH, HOME and the like) plus the `env` you give it, never all of yours. Same-named servers in the project file replace yours, and `"disabled": true` switches one off. `/mcp` lists what's running. The client is `@modelcontextprotocol/client` 2.4 (2.5 came out the day before this was built, so it's left for later).

## Project layout

```
packages/
  core/
    src/      types, loop, session, events, errors, fake provider
    test/     loop tests that run with no API calls
  providers/
    src/      OpenAI and Anthropic adapters
    test/     adapter tests on sample responses, shared contract tests, and each real SDK
              against a local server
  tools/
    src/      tool definitions, the tool runner, the workspace, read and write tools, todos,
              the task tool for subagents, and saving long outputs
    test/     tool tests on temporary folders, and a read_file call through the real loop
  context/
    src/      skills, memory, the memory review and agent definitions
    test/     tests on temporary folders
  mcp/
    src/      MCP config loading and the stdio client
    test/     tests against a small hand-written MCP server
apps/
  cli/
    src/      arguments, REPL, event rendering, headless mode, the session log, echo provider
    test/     CLI tests
```

Relative imports use `.ts` extensions with `rewriteRelativeImportExtensions`, so the same files run under Vitest, Node's type stripping and `tsc`.
