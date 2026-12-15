---
name: skill-eval
description: "Design and interpret controlled comparisons of skill revisions, including negative triggers, blind ratings and held-out tasks. Use when evaluating whether a skill helps or regresses."
triggers: ["compare skill revisions", "evaluate this skill", "benchmark a skill", "skill evaluation", "avaliar esta skill"]
---

# Skill Eval

## How to use the skill

Define the comparison and the evidence needed before running it. Read [the evaluation protocol](references/eval-protocol.md) for files, formats, scripts and scoring. Resolve script paths from this skill directory.

## North Star

Compare skill changes on equivalent tasks and report quality, uncertainty, failures and cost with enough evidence to understand the result.

## Core Sections

Choose a current baseline and candidate. Where useful, include no-skill, independent repeated baseline and targeted ablations. Separate development tasks from held-out confirmation and include requests that should not trigger the skill. Preserve failures and missing runs in the analysis.

Use deterministic checks for objective invariants and blinded comparisons for judgments that need them. Inspect disagreements and source transcripts. Small samples and a noisy baseline limit conclusions. A simpler variant needs its own evidence.

`scripts/eval-runner.mjs` can plan isolated trials with `--dry-run` or execute generations and graders without that flag. `scripts/score-eval.mjs` scores completed outputs and can write blind comparison artifacts. The runner's import and reset operations also write local artifacts. Inspect the requested mode and follow the owner's permission for tests, trials, model calls and writes. A plan or static review is not a trial result.

## Anti-Patterns

- Tuning on held-out results and presenting them as independent confirmation.
- Dropping failed generations or hiding adverse checks.
- Comparing different inputs as though they were matched.
- Running paid or local trials without authorization.

## Examples

Compare a candidate with its baseline on the same tasks and include a negative trigger. If only existing results can be inspected, report that limit rather than claiming new performance.

For an authorized evaluation, these commands use a project-local evaluation directory.

```bash
node <skill-dir>/scripts/eval-runner.mjs <eval-dir> --set tasks --arms control,candidate,no-skill,aa --reps 2 --dry-run --json
node <skill-dir>/scripts/score-eval.mjs <eval-dir> --set tasks --pairs control candidate
```

## Self-Check

Record inputs, arms, relevant checks, missing evidence, sample size and the basis for any recommendation.

## Known Gaps

Small samples make confidence bounds fragile. Static scoring cannot prove a judge was blind to leaked arm identity.
