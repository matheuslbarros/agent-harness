# Smoke tasks

Five short runs to try the harness against a real model. Everything here was built and tested offline with fake providers, so these are the first live checks. Each one costs a few cents of API usage.

Set up first:

```sh
npm install
cp .env.example .env   # put OPENAI_API_KEY in it
```

For Anthropic, sign in with `ant auth login` or set `ANTHROPIC_API_KEY` in `.env`, then add `--provider anthropic` to each command below. Run each task once with each provider if you can, because the two adapters are separate code.

Use a scratch folder next to the repo as the workspace, so nothing you care about is touched:

```sh
mkdir -p ../harness-smoke
printf 'def add(a, b):\n    return a - b\n' > ../harness-smoke/calc.py
```

Run every command below from the repo folder. Start the chat with:

```sh
npm start -- --workspace ../harness-smoke
```

## 1. Read and answer

Ask: `What does calc.py do, and is anything wrong with it?`

Expect: a `read_file` call shows in the chat, then an answer that spots the minus sign. The token line prints after the turn. Nothing is changed.

## 2. Edit with approval

Ask: `Fix the bug in calc.py.`

Expect: the agent may write a short plan (`write_todos`), then shows a coloured diff and asks `y/n/a`. Answer `n` once and check the agent says it was refused and doesn't retry the same change on its own. Ask again and answer `y`, then check `calc.py` now has `a + b`.

## 3. Skill

Make a skill in the scratch workspace:

```sh
mkdir -p ../harness-smoke/.harness/skills/haiku
cat > ../harness-smoke/.harness/skills/haiku/SKILL.md <<'EOF'
---
name: haiku
description: Write a haiku about a file in the workspace.
---
Read the file the user names, then answer with one haiku (5, 7 and 5 syllables) about what it does. Nothing else.
EOF
```

Start the chat again. `/skills` should list `haiku`. Then run `/haiku calc.py`.

Expect: a `load_skill` call (or the skill text loaded by the command), a `read_file` call, and a three-line poem.

## 4. Memory across sessions

In a chat, say: `Remember that I prefer answers in Brazilian Portuguese.` Approve the `memory_write` it asks for. Leave with `/exit` and look at the review it offers; answer `n` to anything you don't want kept.

Start a new chat and ask: `What's in calc.py?`

Expect: the answer is in Portuguese without you asking again. `/memory` lists the saved file under `user/`, and it's on disk in `~/.harness/memory/`.

## 5. Subagents, headless mode and the session log

Headless:

```sh
npm start -- --workspace ../harness-smoke -p "Use two researcher subagents in parallel: one lists every file here, one counts the lines in calc.py. Then sum it up in one sentence."
```

Expect: progress for `researcher #1` and `researcher #2` on stderr, and one sentence on stdout. The exit code (`echo $?`) is 0. Headless runs can read but not change anything.

Then open the newest folder in `../harness-smoke/.harness/sessions/` and check `session.jsonl`: one JSON object per line, starting with the session's settings and ending with `turn_end`.

Optional, MCP: if you have `uv` installed, put this in `../harness-smoke/harness.config.json`, start the chat, approve starting the server, and ask the agent to fetch a web page.

```json
{ "mcpServers": { "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] } } }
```

`/mcp` should list the server and its tools, and each call should ask you first.

## If something fails

Note which task, which provider and the error, and check the newest `session.jsonl`: it has every request item and tool result from the run. Errors that mention a schema, `strict`, a model id or a beta header are the likeliest live surprises, since those are the parts the offline tests can't prove.
