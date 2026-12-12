# Self-Adaptation

Pi can turn something you just did into a durable, reusable capability. When a session reveals a repeatable workflow, Pi can draft a new **skill** or **extension** for it, check it for overlap with what you already have, validate it, and — once you approve — make it live the same turn. No restart, no hand-authoring boilerplate.

This keeps a human on the edge of the loop: Pi proposes, you confirm, then it activates.

## Table of Contents

- [Commands](#commands)
- [How proposal and activation are separated](#how-proposal-and-activation-are-separated)
- [Skillify](#skillify)
- [Extensionify](#extensionify)
- [Learn](#learn)
- [Harness self-adaptation](#harness-self-adaptation)
- [Comparing skill revisions](#comparing-skill-revisions)
- [Duplicate detection](#duplicate-detection)
- [Going live](#going-live)

## Commands

| Command | Purpose |
|---------|---------|
| `/skillify` | Capture a repeatable workflow from the session and draft a new skill. |
| `/extensionify` | Scaffold a new extension (a tool or command) from the session. |
| `/auto-learn run` | Ask a read-only learner to review the session and propose changes. |
| `/learn` | Review a proposed change to standing instructions. |

The same analysis is also available to the model as the `skillify`, `extensionify`, and `skill_audit` tools.

## How proposal and activation are separated

Authoring has a hard boundary between *drafting* and *committing*:

- **Proposal** is non-destructive. The `skillify` and `extensionify` tools analyze the session, generate a draft, validate it, and return it. They never write to disk and never reload anything, so they are safe for the model — or a subagent — to call.
- **Activation** is human-gated. The persistent write and the live reload happen only at the `/skillify` and `/extensionify` commands in your main session, and only after you confirm the draft.

Because activation lives only at the interactive layer, a subagent can at most produce a proposal — it can never persist or activate a capability on its own.

## Skillify

`/skillify` builds a [skill](skills.md) from what the session demonstrated:

1. It captures the repeatable process — goal, inputs, outputs, success criteria, and any corrections you made along the way.
2. It applies skill-authoring doctrine (a focused, one-job skill with clear frontmatter).
3. It drafts the `SKILL.md` and validates the name and description.
4. It runs [duplicate detection](#duplicate-detection) against your loaded skills.
5. It shows you the draft. On your confirmation, it writes the skill to `~/.pi/agent/skills/<name>/` and reloads it so `/skill:<name>` works immediately.

The doctrine skills it leans on (`skill-architect`, `pi-harness-learning`) ship with Pi as bundled skills, so skillify works out of the box. Like any bundled resource, they can be overridden by your own versions or filtered out with a [resource profile](resources.md).

## Extensionify

`/extensionify` scaffolds an [extension](extensions.md) — an `index.ts` factory that registers a tool or command, plus an optional `package.json` manifest.

Before anything is offered for activation, the candidate is **smoke-tested in isolation**: Pi runs the generated factory against a throwaway runtime, never the live one. If it throws, times out, or fails validation, the proposal comes back rejected with diagnostics, and activation refuses to write or load it. Only a clean isolated load — and your explicit confirmation — lets the real extension be written to `~/.pi/agent/extensions/<name>/` and loaded live.

## Learn

`/auto-learn run` starts a read-only learner. The main session handles each proposal under your learning settings. Use `/learn` to review a pending change to `AGENTS.md`, then `/learn apply ID` or `/learn reject ID`.

## Harness self-adaptation

When a worker needs another attempt, Pi builds the assignment from the original task and the latest requirement checks. A missing observation calls for evidence. A failed check calls for investigation. A fresh checkout starts with the full assignment. If the task changes during preparation, Pi drops the stale retry. Automatic reasoning changes skip levels that map to the same or a weaker provider effort when escalating. Persistent stays opt-in.

Use `/skill:harness-self-adaptation` to investigate a recurring problem in Pi. The skill guides the model to trace one case, find the first wrong decision, compare possible fixes and check the whole result.

## Comparing skill revisions

Pi borrows the idea of comparing alternative changes on the same work, then testing the combination, from [Harness²](https://github.com/google-research/harness2). You control when to use hosted quota. Pi uses isolated coding fixtures and leaves the live task alone.

1. Load the project skill and run `/auto-learn run` after the task. A learner can propose two different updates to one skill. Pi holds both against the same starting version. It also holds shorter updates and revisions informed by earlier comparisons, even when the new text is longer.
2. Use `/auto-learn export-comparison RUN INDEX` for each proposal. This saves the two exact skill bodies privately and prints a command. Run it from a Pi source checkout only when you want to spend hosted quota. Each version gets the same tasks and a separate single-submission safety check.
3. Use `/auto-learn comparison RUN INDEX`. Inspect which cases recovered or failed, how many corrections changed, and the token counts. Repetitions add observations of the same case. The full paired results stay in the private `report.json`.
4. Run `/auto-learn run` again to use that evidence. For example, one revision might preserve zero values during a migration while another avoids unnecessary edits. A combined revision must earn its own result. If the evidence is weak, keep the current skill.
5. Use the displayed `/auto-learn reoffer-comparison RUN INDEX STUDY_ID` only when the cases cover the behavior you need. Pi checks the active project, model, reasoning level, loaded skill, version and exact bodies again. It requires all candidate checks to pass, no extra corrections on any pair, and fewer tokens for both work and the full sample. A known regression on those bodies takes precedence over a passing subset. A body comparison cannot authorize a trigger change or a shared skill edit.

The private history holds up to 128 studies per project. Pi checks all retained studies for that exact change before a write, including results that arrive while the learner is working. The learner sees up to eight relevant studies for loaded revisions, with any matching proposals from its session marked as untrusted. Only studies sharing the same baseline, evaluator, corpus and case counts are grouped together. Older totals without case results remain available for reference.

## Duplicate detection

The `skill_audit` tool guards against accumulating near-identical skills. Given a draft's name, description, and body, it scans your loaded skills and scores keyword overlap. Matches above the similarity threshold are flagged so you can **merge or refine** an existing skill instead of adding a redundant one.

It runs entirely locally — no network call, no embedding model — so it is safe and instant. You can also call it on its own to audit an existing set of skills for overlap.

## Going live

Activation finishes by hot-reloading the new capability through the same live load/unload path the [Resources hub](resources.md#manage-library) uses. A skill or extension you just approved is usable the moment it is written — the ingest → author → live loop closes in a single turn.
