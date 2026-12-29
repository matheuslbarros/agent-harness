# Smoke tasks

Eight short runs to try the harness against a real model. Everything here was built and tested offline with fake providers, so these are the first live checks. Each one costs a few cents of API usage.

Set up first:

```sh
npm install
cp .env.example .env   # put OPENAI_API_KEY in it, and TAVILY_API_KEY for task 7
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

Expect: progress for `researcher #1` and `researcher #2` on stderr, and one sentence on stdout. The exit code (`echo $?`) is 0. Headless runs can read but not change anything, and only run commands on your allow list.

Then open the newest folder in `../harness-smoke/.harness/sessions/` and check `session.jsonl`: one JSON object per line, starting with the session's settings and ending with `turn_end`.

Optional, MCP: if you have `uv` installed, put this in `../harness-smoke/harness.config.json`, start the chat, approve starting the server, and ask the agent to fetch a web page.

```json
{ "mcpServers": { "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] } } }
```

`/mcp` should list the server and its tools, and each call should ask you first.

## 6. Commands and the allow list

Add a test file to the scratch workspace (skip this if task 2 already left `calc.py` fixed and you want to see a failure first):

```sh
printf 'import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\nunittest.main()\n' > ../harness-smoke/test_calc.py
```

In the chat, `/tools` should list `run_command` as asking first. Ask: `Run the tests in test_calc.py and tell me if they pass.`

Expect: `? Run: python test_calc.py (run_command)` or similar, with `(a)lways for this exact command`. Answer `y`, and the answer reports the exit code and the result. Then ask: `Run ls | wc -l.` It asks even if you answered `a` before, because a pipe always asks.

Now add an allow list and restart the chat:

```sh
mkdir -p ~/.harness
echo '{ "allowedCommands": ["ls", "python test_calc.py"] }' > ~/.harness/config.json
```

(If you already have a `~/.harness/config.json`, add the key to it instead of replacing the file.) Ask it to list the files and run the tests again: both run without asking. `ls; rm calc.py` or `python test_calc.py && echo ok` still asks; say `n`.

## 7. Web search and fetch

Needs `TAVILY_API_KEY` in `.env`. Without it, the chat starts with a line saying web search is off, and that's the check.

Ask: `Search the web for what's new in Python 3.14, then read the official What's New page and give me three points.`

Expect: a `web_search` call with no question, then `web_fetch` asking `Fetch …` with `(a)lways for every page on docs.python.org`. Answer `a`; a second page on the same site doesn't ask again. Ask it to fetch `http://localhost:8080` and check it refuses without asking you.

## 8. Writing a skill

Ask: `Make me a skill called shout that answers in capital letters. Put it in my user skills.`

Expect: a `write_file` call to `~/.harness/skills/shout/SKILL.md` with a diff and `y/n/a`. Answer `y`. `/skills` won't show it yet; restart the chat and it's there, and `/shout hello` answers in capitals. Delete `~/.harness/skills/shout` when you're done.

## 9. State and compaction

In a chat that has done a few things (task 6 is a good one), type `/state`.

Expect: one line each for the session, the model, the context size of the last request, the token totals, your message count, the plan, skills, memory, what you allowed with `a` (for example `run_command: ls`), helpers, MCP servers and the log path. `/state forget` says how many it took back, and the next `ls` asks again.

Then type `/compact the README`, and after it ask `What were we doing before, and what's next?`

Expect: `Summarizing the session...`, then a `Compacted:` line with the new session id. `/state` now shows `compacted from <old id>`, a context of `no model calls yet` and a note that the summary goes in with your next message. The answer to your question should recall the earlier work and name the README as the focus. In `.harness/sessions/`, the old session's log ends with a `compacted_to` line and the new one starts with `"from"`.

## 10. Built-in skills

Type `/skills`: the seven built-ins are listed with `(built-in)`.

Ask: `Make me a skill that answers in a haiku. Put it in my user skills.`

Expect: the agent loads `skill-creator`, asks at most a couple of questions, then `write_file` to `~/.harness/skills/haiku/SKILL.md` with a diff. Answer `y`. Then ask `Use the haiku skill to describe this repo`: it loads `haiku` in the same session, without a restart.

Then ask `What did we learn from my last sessions?`: it loads `learn-from-session`, reads a few files under `.harness/sessions/` and proposes lessons one at a time; answer `n` to any you don't want. Delete `~/.harness/skills/haiku` when you're done.

## If something fails

Note which task, which provider and the error, and check the newest `session.jsonl`: it has every request item and tool result from the run. Errors that mention a schema, `strict`, a model id or a beta header are the likeliest live surprises, since those are the parts the offline tests can't prove.
