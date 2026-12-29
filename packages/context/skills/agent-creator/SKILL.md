---

name: agent-creator
description: Writes a new helper agent (subagent) with the user, with the fewest tools it needs. Use when asked to make, create or add an agent, helper or subagent, such as a reviewer or a test writer.
---

# Writing a new helper agent

A helper agent is one markdown file. The main agent hands it a self-contained job with the `task` tool; it starts with a fresh context, uses only its own tools, and only its final message comes back.

## 1. Work out the job

Ask at most two short questions, only what you can't infer: what the helper does, and when the main agent should hand work to it. A good helper does one kind of job that would otherwise fill the main conversation, such as reviewing a diff, surveying many files or writing tests for one module.

If a helper that does this exists (the `task` tool lists them; the built-ins are `researcher` and `general`), suggest changing that one instead.

## 2. Pick the tools: as few as possible

- Default to read-only tools: `read_file`, `ls`, `glob`, `grep`, `memory_read`, `memory_search`, `load_skill`, and `web_search` and `web_fetch` if it researches online.
- Add `write_file` or `edit_file` only when the user asks for a helper that changes files, and `run_command` only when they ask for one that runs commands. Say which you're adding and why before you write the file.
- Never give a helper `task`: helpers can't start helpers.

## 3. Write the file

The file goes in `~/.harness/agents/<name>.md` (every project) or `<workspace>/.harness/agents/<name>.md` (one project); ask which when it isn't clear.

```markdown
---

name: reviewer
description: Reviews a diff or a file for bugs. Use before finishing a change.
tools: [read_file, grep, glob]
effort: low
---

You review code for correctness bugs. ...
```

- `name`: lowercase letters, digits and hyphens; the file name is the same.
- `description`: what it does, then "Use when ..."; the main agent reads only this to decide.
- `effort`: `low` for most helpers; `medium` or `high` for hard reasoning.
- `model` (optional): leave it out to use the main model.
- Body: the helper's instructions. Always end with what its final message must hold, since that is all the caller sees: the answer first, then the evidence (files and line numbers), then what it couldn't do.

Write it with `write_file`; the user sees a diff and approves it. No secrets in the file: the write is refused anyway.

## 4. Finish

A new agent is available from the next session (the `task` tool's list is fixed for a session). Tell the user its name, its tools and how to try it: start a new chat and ask for a job that matches its description.
