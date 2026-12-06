---
name: skill-eval
description: "Design, scaffold, score, and interpret controlled evaluations for skill edits and new skills. Use when asked to benchmark a skill, run an A/B skill eval, score a rubric, test held-out or negative-trigger prompts, measure whether a skill edit helped, run leave-one-out ablations, or decide whether to promote, trim, reject, or delete a skill."
---

# Skill Eval

## How to use the skill

Load this skill whenever you need evidence—not intuition—about whether a skill helps, hurts, bloats context, or misfires on unrelated tasks.

Use `scripts/eval-runner.mjs` to plan or execute isolated trial runs and `scripts/score-eval.mjs` to aggregate rubrics, gates, A/A noise floors, paired confidence intervals, and blind comparisons. Read [the evaluation protocol](references/eval-protocol.md) for the exact `rubric.md`, task list, judge list, and JSON judgment formats.

Owner permission boundary: drafting eval directories, rubrics, task splits, deterministic graders, `--dry-run` schedules, and scoring existing outputs with `score-eval.mjs` is safe and self-contained. **Never launch live benchmark or model generation trials (`eval-runner.mjs` without `--dry-run`) unless the owner explicitly authorizes executing trials for the current task.**

## North Star

Measure skill value against real failure modes: every kept sentence must earn positive held-out lift above the A/A noise floor without breaking gates or triggering on negative-control prompts.

## Core Sections

### 1. Preregister the experiment before reading outputs

Define the comparison arms and stop rule upfront inside `<eval-dir>/`:

- **`control`**: Current skill baseline (unchanged).
- **`candidate`**: Proposed skill edit (or new skill under test).
- **`ablation-<part>`**: Leave-one-out variants whenever `candidate` changes multiple behaviors at once, isolating which clause drives the delta.
- **`no-skill`**: Empty-skill placebo arm proving the skill outperforms doing nothing. If `no-skill` ties or beats `control`, mark the skill a `DELETE_CANDIDATE`.
- **`aa`**: Duplicate control arm run independently to measure stochastic trial variance (the noise floor).

### 2. Split dev tasks from held-out and negative-trigger tasks

Maintain two disjoint prompt files:

- **`tasks.txt` (dev set)**: Used during iteration. Include target domain tasks plus subtle edge cases.
- **`heldout.txt` (confirmation set)**: Touched **once** at the end to guard against overfitting `tasks.txt`. Always reserve 20–30% of `heldout.txt` for **negative-trigger / overreach prompts**—adjacent tasks where the skill should stay silent or refuse to misapply its rules.

Never tune instructions after inspecting `heldout.txt` outputs unless you draw a fresh held-out set afterwards.

### 3. Grade deterministically first, then judge blind across families

1. **Code-first graders (`grader.mjs`)**: Check objective invariants first (schema validity, file paths, exit codes, forbidden leaks, byte/word caps). Code failures trip rubric `(gate)` flags deterministically.
2. **Blinded swapped pairs (`--pairs` / `eval-runner.mjs`)**: Present `(A, B)` and `(B, A)` in alternating order per task/repetition so position bias cancels out. Strip arm names from outputs shown to judges.
3. **Multi-family judging (`judges.txt`)**: Require at least 2 distinct judge model families (`peer` or multi-provider runners) and `k >= 2` repetitions per task so `pass^k` measures consistency rather than luck.
4. **Intention-to-treat scoring**: Missing or aborted generations score `0` with failed gates—never drop failed runs from the denominator.

### 4. Iterate strictly on dev, then read the transcripts

Resolve `<skill-dir>` from this loaded `SKILL.md` directory so project paths (`<eval-dir>`) stay relative to your working directory:

- **Dry-run first**: Run `node <skill-dir>/scripts/eval-runner.mjs <eval-dir> --set tasks --dry-run --json` to verify arm counts, resume digests, and paired judge schedule before requesting live trials (`--timeout-ms` defaults to `120000`). Identifiers (`arms`, `judges`) allow single `_` (e.g. `judge_a`, `judge_`, `candidate_v2`) and forbid `__`. Tasks, `reps` (inherited when `--reps` is omitted), `arms`, `judges`, `runner` (inherited when `--runner` is omitted), `--allow-slash-commands` (default off: literal prompts via `--no-prompt-templates --literal-prompt`), and `runner.json` stay locked to `manifest.json` on resume; pass `--reset` to archive the prior cohort before changing schedule, prompt mode, or backend config. If repeated interrupted recoveries hit the depth-8 lock recovery limit, run `node <skill-dir>/scripts/eval-runner.mjs <eval-dir> --set <set> --clear-stale-locks` once no runner is active to clear dead-PID locks and `.lock.reclaim.*` guards (refusing if any lock or guard belongs to a live PID or has malformed metadata). On Windows, backends resolve to native executables (`pi.exe` from `PI_ADAPTATIVE_ROOT` inside `pi.cmd`, `PI_INSTALL_DIR`, or `../`; global npm `node` + `cli.js`; `node.exe`, `python.exe`), refusing `.cmd`/`.bat` fallbacks. Use `--import-blind <response.json>` to import offline blind A/B ratings against immutable `out/<set>/dispatches/<dispatchId>.key.json` into comparison-scoped `out/<set>/judge-pairs/` (keeping `control:candidate`, `control:aa`, and `control:no-skill` independent while rejecting stale/regenerated pairs; when recovering a failed trial changes `dispatchId`, submit only the newly completed cells so already-admitted cells do not receive a competing second `dispatchId`, or use `--reset`), or `--import-judge-meta` for per-arm `out/<set>/judge/` files carrying full inline dispatch provenance.
- **Score and inspect**: Run `node <skill-dir>/scripts/score-eval.mjs <eval-dir> --set tasks --json` (or `--notes <arm>` and `--pairs control candidate`, which writes blind `out/<set>/pairs.md`, immutable `out/<set>/dispatches/<dispatchId>.{pairs.md,key.json}`, and operator-only `out/<set>/pairs-key.txt`). Each comparison verdict draws both sides, gates, coverage, and full-ITT paired CI strictly from one matched source (`paired-blind` or independent `judge/`, never substituting paired `control` into independent comparisons or vice versa, while `aa` calibration remains observed-only); gate regressions require comparable task evidence (`unknown` unjudged tasks yield `INCONCLUSIVE` rather than false `REJECT`), and `TRIM` compares `meanTokens` only when both arms have complete `.tok` files, otherwise `meanWords`. Inspect any task where judges disagree by `> 20` points and read raw transcripts before trusting averages.
- **Stopping rule**: Stop dev iteration as soon as improvements shrink inside the `aa` vs `control` noise floor, or once `ablation-*` shows simpler wording achieves the same score (`TRIM`).
- **One-shot confirmation**: Run `heldout` once and act on the final verdict:
  - **`PROMOTE`**: Candidate clears `control` beyond `aa` noise with positive 95% CI and intact `pass^k`.
  - **`TRIM`**: Candidate ties `control` with substantially fewer words/tokens, or an ablation matches `candidate`—ship the leaner version.
  - **`REJECT`**: Candidate regresses gates, `pass^k`, or negative-trigger accuracy.
  - **`DELETE_CANDIDATE`**: `no-skill` ties or outperforms `control`; remove or replace the skill rather than polishing it.

## Anti-Patterns

- Tuning prompts after peeking at `heldout.txt` results, turning confirmation into another dev set.
- Reporting means without `k >= 2` repetitions, an `aa` baseline, or intention-to-treat treatment of missing/crashed runs.
- Using a single judge model from the same family that generated the candidate answers.
- Omitting negative-trigger prompts, allowing a bloated skill to hijack unrelated requests while scoring high on positive tasks.
- Adding skill prose without leave-one-out ablation when a leaner edit performs within noise.

## Examples

Resolve `<skill-dir>` to this skill's directory while keeping `<eval-dir>` inside your project:

- **Plan an eval dry-run before asking to execute trials:**
  `node <skill-dir>/scripts/eval-runner.mjs ./evals/my-skill --set tasks --arms control,candidate,no-skill,aa --reps 2 --dry-run --json`
- **Score completed runs and audit judge disagreements:**
  `node <skill-dir>/scripts/score-eval.mjs ./evals/my-skill --set heldout`
- **Write blind swapped A/B comparison sheets and separate answer key:**
  `node <skill-dir>/scripts/score-eval.mjs ./evals/my-skill --set tasks --pairs control candidate`

## Self-Check

- [ ] `control`, `candidate`, `no-skill`, and `aa` arms defined before reading outputs.
- [ ] `heldout.txt` includes negative-trigger tasks and remained untouched during dev iteration.
- [ ] Deterministic code gates run before LLM judges; `>= 2` judge families used with swapped A/B order.
- [ ] `score-eval.mjs` reports `pass^k`, 95% paired CI, `aa` noise floor, token counts, and `> 20`-point disagreements.
- [ ] No live trials launched without explicit owner execution approval.

## Known Gaps

- Paired t-intervals assume task-level mean differences are roughly symmetric; with very small task counts (`< 5`), treat confidence bounds as directional and audit transcripts directly.
- Static scoring cannot verify judge blindness if generation artifacts leak arm names inside the model output text itself.
