# agent-harness

> **For study and experimentation only.** This is a personal learning project for understanding how agent harnesses work: the model loop, tools, permissions, planning, skills, memory, subagents and context management. It is not production software. Expect breaking changes, rough edges and missing safety features. Don't run it against data or systems you care about.

A small TypeScript CLI agent harness that talks to OpenAI and Anthropic through one provider interface. It's built in small milestones, and each one ends with something you can run and a test suite that stays green.

## Status

| #   | Milestone                | State                                                                    |
| --- | ------------------------ | ------------------------------------------------------------------------ |
| 0   | Scaffold                 | Repo, configs and README done; first live OpenAI call waits for packages |
| 1   | Loop on a fake provider  | Done: 14 tests, no API calls                                             |
| 2   | OpenAI provider and CLI  | Next                                                                     |
| 3   | Anthropic provider       |                                                                          |
| 4   | Read tools               |                                                                          |
| 5   | Writes with permission   |                                                                          |
| 6   | Planning (`write_todos`) |                                                                          |
| 7   | Skills                   |                                                                          |
| 8   | Memory                   |                                                                          |
| 9   | Memory reflection        |                                                                          |
| 10  | Subagents                |                                                                          |
| 11  | Context management       |                                                                          |
| 12  | MCP tools                |                                                                          |
| 13  | Ship it                  |                                                                          |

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
- **`packages/providers`** (milestone 2): one adapter per API that maps neutral items to and from that API.
- **`packages/tools`**, **`packages/context`**, **`packages/mcp`**, **`apps/cli`**: added as their milestones land.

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

From milestone 2 you'll also need an OpenAI API key: copy `.env.example` to `.env` and fill in `OPENAI_API_KEY`.

## Project layout

```
packages/
  core/
    src/      types, loop, session, events, errors, fake provider
    test/     loop tests that run with no API calls
```

Relative imports use `.ts` extensions with `rewriteRelativeImportExtensions`, so the same files run under Vitest, Node's type stripping and `tsc`.
