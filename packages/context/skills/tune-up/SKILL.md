---

name: tune-up
description: Checks the agent's own setup (skills, helper agents, memory) for problems and suggests fixes. Use when asked to check, audit or tune up the setup, or why a skill or agent isn't being used.
---

# Tune-up

Look, report, then fix only what the user picks. Nothing changes without their yes.

## 1. Look

**Skills** (in `~/.harness/skills/`, `<workspace>/.harness/skills/` and the built-ins listed in the system prompt):

- frontmatter that won't load: the chat lists these as "Skipped a skill" at startup; check each folder has a `SKILL.md` whose `name` matches the folder
- descriptions that overlap, so the wrong skill could load
- descriptions with no "Use when" part, or too vague to match a real request
- bodies over about 200 lines, or files the body mentions that aren't in the folder

**Helper agents** (`~/.harness/agents/`, `<workspace>/.harness/agents/`):

- tools the job doesn't need, above all `write_file`, `edit_file` or `run_command` on a helper that only reads
- a body that doesn't say what its final message must hold

**Memory** (the index in the system prompt, `memory_read`, `memory_search`):

- index lines with no file, and files missing from the index
- lines that contradict each other, or that are clearly out of date
- `project/lessons.md` lessons that repeat or no longer apply

## 2. Report

A short list, worst first: each problem in one line with its file and the fix you'd make. Say plainly when everything looks fine.

## 3. Fix what the user picks

- skills and agents: hand to `skill-improver`, or edit with `edit_file`; the user approves each diff
- memory: `memory_edit` or `memory_delete`; each asks
- a built-in skill: copy it into `~/.harness/skills/<same-name>/` with the fix, since the built-in folder can't be changed

Never change harness code, `~/.harness/config.json` or the command allow list: if one of those is the problem, tell the user what to change.
