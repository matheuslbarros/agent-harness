---

name: skill-eval
description: Tests a skill against a few test requests by running the harness headless with and without it, and records the results so later changes can be compared. Use when asked to test, evaluate or check a skill, or whether a change to one helped.
---

# Testing a skill

## 1. Write the test cases

Load the skill under test with `load_skill`. If `evals/cases.md` exists in its folder, reuse those cases. Otherwise write three to five:

- requests a user would really type that should use the skill, including one that's phrased unlike the description
- one request that should not use it
- for each, a checklist of two to four things a good answer must contain or do

Show the cases to the user and adjust them before running anything.

## 2. Say what it costs, then run

Every run is a model call on the user's account. Say how many runs you plan (cases × 2, with and without the skill) and keep to six unless the user asks for more. Wait for their go-ahead.

The harness's entry point is four folders above the skills folder: if this skill's folder is `<repo>/packages/context/skills/skill-eval`, the CLI is `<repo>/apps/cli/src/main.ts`. Run each case with `run_command`, one request at a time:

```sh
node <repo>/apps/cli/src/main.ts --workspace <workspace> --effort low -p "<request>"
node <repo>/apps/cli/src/main.ts --workspace <workspace> --effort low --no-skill <name> -p "<request>"
```

Add `--provider anthropic` if the user's session uses Anthropic (ask if unsure). Quote the request safely; avoid requests with quotes or `$` in them. Headless runs can read but not change files, and every `run_command` asks the user unless they put the command on their allow list. Stderr shows which tools each run called: check whether `load_skill` loaded the skill.

## 3. Grade

For each run, tick each checklist item yes or no from the answer text, and note whether the skill loaded. Don't give credit for things the checklist doesn't ask for. A case passes when every item is yes.

## 4. Record

Write `evals/cases.md` (the cases and checklists) and append the run to `evals/results.md` in the skill's folder, with the date, model, each case's result with and without the skill, and one line on what to change. Both writes ask the user. For a built-in skill, write them under `~/.harness/skills/<name>/evals/` instead, since the built-in folder can't be changed.

If earlier results exist, compare: say which cases got better or worse since the last run.

## 5. Finish

Report in a few lines: cases passed with and without the skill, whether it loaded when it should and only then, and the one change most likely to help. Offer `skill-improver` for that change.
