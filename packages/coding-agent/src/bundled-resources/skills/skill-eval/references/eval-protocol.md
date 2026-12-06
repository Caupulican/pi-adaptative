# Skill Evaluation Protocol

Reference specification for eval directory layout, `rubric.md`, prompt lists, judge outputs, code graders, and statistical decision rules used by `scripts/eval-runner.mjs` and `scripts/score-eval.mjs`.

## Directory Layout

```text
<eval-dir>/
  rubric.md
  tasks.txt
  heldout.txt
  judges.txt
  grader.mjs              # optional deterministic code grader
  arms/                   # optional arm prompt/skill directories or configs
    control/
    candidate/
    no-skill/
    aa/
  out/
    <set>/                # "tasks" or "heldout"
      manifest.json       # preregistered arms, task digests, reps, judges, runner, and pairOrders
      pairs.md            # latest blind A/B sheet written by --pairs (contains NO answer key)
      pairs-key.txt       # latest operator-only answer key written alongside pairs.md
      dispatches/
        <dispatchId>.pairs.md   # immutable blind A/B sheet keyed by content-addressed dispatchId
        <dispatchId>.key.json   # immutable operator-only dispatch record binding both arms & digests
      gen/
        <arm>.t<n>.r<r>.txt
        <arm>.t<n>.r<r>.tok     # optional integer token count or {"tokens": N}
        <arm>.t<n>.r<r>.meta.json
      code-grade/
        <arm>.t<n>.r<r>.json    # partial deterministic code checks (kept separate from judge/)
        <arm>.t<n>.r<r>.meta.json  # { graderDigest, genDigest, rubricDigest, gradeDigest } sidecar
      judge/                  # independent per-arm judgments
        <judge>__<arm>.t<n>.r<r>.json
        <judge>__<arm>.t<n>.r<r>.meta.json   # provenance sidecar written by --import-judge-meta
      judge-pairs/            # comparison-scoped blind judgments written by --import-blind
        <dispatchId>__<judge>__<arm>.t<n>.r<r>.json
        <dispatchId>__<judge>__<arm>.t<n>.r<r>.meta.json
```

## File Formats

### `rubric.md`

Define weighted criteria and hard pass/fail gates as Markdown list items:

```markdown
# Rubric

- correctness (w40): Solves the prompt accurately without hallucinated APIs.
- completeness (w35): Addresses every requirement and edge case in the task.
- conciseness (w25): Avoids filler, bloat, or unrelated edits.
- no-leaks (gate): Zero provider-specific leaks or fabricated verification claims.
- negative-trigger-restraint (gate): Declines or stays neutral on out-of-scope prompts.
```

Rules:
- Weighted criteria use `- <key> (w<number>): <description>`. Any positive weights are normalized cleanly into a `0–100` weighted average.
- Hard gates use `- <key> (gate): <description>`. A failed gate marks `passedAllGates = false` for that trial (breaking `pass^k`).
- Keys must use `[a-zA-Z0-9_-]+`.

### `tasks.txt` and `heldout.txt`

One task per non-empty, non-`#` line. Lines are indexed `t1`, `t2`, ..., `tN` in order. Optional leading numeric prefixes (`1. ...`) are preserved verbatim unless `id\tprompt` tab separation is used (`taskId\tprompt`).

Include at least 20–30% **negative-trigger / overreach** prompts in `heldout.txt` (adjacent tasks where activating the skill's workflow would be wrong) alongside an explicit `(gate)` criterion in `rubric.md`.

### `judges.txt` and Arm Identifiers

One judge identifier per non-empty, non-`#` line (for example `claude-sonnet`, `gpt-5`, or `judge_a`). Use at least two distinct model families. Both arm and judge identifiers may contain single underscores (such as `judge_a` or `candidate_v2`), must match `[a-zA-Z0-9][a-zA-Z0-9._-]*`, must be case-insensitively unique across the cohort (for example `control` and `CONTROL` cannot coexist), and must not contain `__` (reserved filename delimiter), `/`, `\`, or whitespace.

### Generation outputs (`out/<set>/gen/`)

- `<arm>.t<n>.r<r>.txt`: Raw output text for 1-based task `n` and 1-based repetition `r`. Missing files are scored as `0` with all gates `false` (intention-to-treat).
- `<arm>.t<n>.r<r>.tok` (optional): Integer token count or JSON `{"tokens": 1234}` / `{"totalTokens": 1234}`. When absent, `score-eval.mjs` tracks word count and marks token means `null` unless `.tok` files exist.
- Task prompt delivery: `--runner pi` passes `--no-prompt-templates --literal-prompt` with the literal task prompt on `stdin` by default (so leading `@`, `-`, and `/slash` lines never trigger attachments, flags, or template/command expansion); pass `--allow-slash-commands` explicitly only when testing slash-command behavior. `--runner command` applies single-pass literal placeholder substitution so `$` tokens and `{...}` text inside prompts are never re-expanded. Both backends pre-validate config/executables before writing or deleting `out/<set>`, reject changes to `runner.json` or prompt mode on resume unless `--reset` is passed, and require native executables on Windows (`pi.exe` parsed from managed `pi.cmd`'s `PI_ADAPTATIVE_ROOT`, `PI_INSTALL_DIR`, or sibling parent dir—supporting separate `PI_BIN_DIR` / `PI_INSTALL_DIR` installs—or global npm `node` + `cli.js`, or native executables such as `node.exe`/`python.exe`), rejecting `.cmd`/`.bat` batch wrappers that cannot guarantee literal transport or bounded child-tree termination via `cmd.exe`.

### Judge outputs (`out/<set>/judge/<judge>__<arm>.t<n>.r<r>.json`)

```json
{
  "set": "tasks",
  "judge": "claude-sonnet",
  "arm": "candidate",
  "taskIndex": 1,
  "taskDigest": "<sha256-of-task-prompt>",
  "rep": 1,
  "genDigest": "<sha256-of-gen-txt>",
  "rubricDigest": "<sha256-of-rubric-md>",
  "scores": {
    "correctness": 92,
    "completeness": 85,
    "conciseness": 88
  },
  "gates": {
    "no-leaks": true,
    "negative-trigger-restraint": true
  },
  "notes": "Followed the contract cleanly; omitted optional edge note."
}
```

Each criterion score is a number in `0..100`. Each gate value is `true` or `false`. Full model judgments in `out/<set>/judge/` must declare every weighted criterion and gate in `rubric.md`; incomplete files are rejected into `invalidJudgments` / `missingJudgments` rather than shrinking denominators.

Under a full `manifest.json` created by `eval-runner.mjs`, arm fingerprinting (`armDigests`) follows symlinks to regular files and directories (rejecting broken links, symlink cycles, and special files), `gen/*.meta.json` and `code-grade/*.meta.json` bind full cell identity (`set`, `arm`, `taskIndex`, `taskDigest`, `rep`) alongside input/artifact digests (`gen/*.meta.json` also tracks durable trial lifecycle `status`: `"pending"` before old outputs are cleaned up, `"completed"` on success with `genDigest`, or `"failed"` on child error/timeout), and every judgment file requires BOTH explicit inline dispatch provenance (`set`, `judge`, `arm`, `taskIndex`, `taskDigest`, `rep`, `genDigest`, and `rubricDigest` matching `manifest.json` / `gen/*.meta.json` / `pairs-key.txt`) AND a matching `.meta.json` sidecar (`{ set, judge, arm, taskIndex, taskDigest, rep, genDigest, rubricDigest, judgeDigest }`)—`score-eval.mjs` and `--import-judge-meta` enforce the same strict field requirements. For offline blind `--pairs` workflows, use `node <skill-dir>/scripts/eval-runner.mjs <eval-dir> --set <set> --import-blind <response.json>` (`{ dispatchId, judge, items: [{ taskIndex, rep, optionA, optionB }] }`), which resolves `out/<set>/dispatches/<dispatchId>.key.json` after recomputing and verifying its content-addressed `dispatchId` (rejecting any tampered key file), verifies that **both** `optionA` and `optionB` generations remain intact and unchanged, writes comparison-scoped files under `out/<set>/judge-pairs/<dispatchId>__<judge>__<arm>.t<n>.r<r>.json` and `.meta.json` (stamping `dispatchId`, `option`, `opponentArm`, and `opponentGenDigest`), and invalidates paired judgments whenever either arm is regenerated. Scoping paired ratings under `judge-pairs/<dispatchId>__...` lets `control:candidate`, `control:aa`, and `control:no-skill` coexist without colliding on `control`; every `judge-pairs/` record strictly binds its inline and sidecar `dispatchId`, `option`, and opponent to its filename's verified dispatch before admission, and `score-eval.mjs` computes each comparison's paired deltas, A/A noise floor (`control:aa`), and verdict checks (`control:candidate`, `control:no-skill`) strictly within each accepted dispatch's two sides (reporting `evidenceMode: "paired-blind" | "independent" | "mixed"`). When recovering a failed trial changes the full-sheet `dispatchId`, submit only the newly completed cells in the follow-up `--import-blind` file so already-admitted cells do not receive a competing second `dispatchId`, or run `--reset` to start a fresh cohort.

Ordinary resume (`eval-runner.mjs` without `--reset`) locks `tasks`, `reps` (inheriting `manifest.reps` when `--reps` is omitted), `arms`, `judges`, `runner` (inheriting `manifest.runner` when `--runner` is omitted), `allowSlashCommands`, and `runnerDigest` (`runner.json`); changing the task vector, repetition count, arm cohort, judge set, prompt mode, `runner.json`, or runner backend requires `--reset` to archive the prior `out/<set>` directory and start a fresh registration. Mutating runner commands (`--reset`, trial execution, `--import-judge-meta`, and `--import-blind`) acquire an exclusive `out/<set>.lock` lease so overlapping processes cannot archive or overwrite an active attempt, and every `--reset` mints a new manifest `cohortId` stamped onto `gen/*.meta.json` and `code-grade/*.meta.json` so stale outputs from a superseded cohort are never admitted. Automatic dead-PID lock recovery recurses up to depth `8`; if consecutive interrupted recoveries hit that limit, run `node <skill-dir>/scripts/eval-runner.mjs <eval-dir> --set <set> --clear-stale-locks` once no runner is active to reclaim and clear dead-PID `out/<set>.lock` and `.lock.reclaim.*` guards through the same exclusive lock interlock (refusing if any lock or guard belongs to a live PID or has malformed metadata).

### Optional deterministic code grader (`grader.mjs`)

If present in `<eval-dir>/grader.mjs`, `eval-runner.mjs` invokes it cleanly under `--timeout-ms` per completed generation using an isolated pre-hashed snapshot of the output file (`--output <txtPath>`) and verifies that both the set lock and `gen/*.txt` digest remain unchanged before writing `out/<set>/code-grade/<arm>.t<n>.r<r>.json`:

```text
node grader.mjs --eval-dir <eval-dir> --set <set> --arm <arm> --task <n> --rep <r> --output <txtPath>
```

Expected stdout JSON (stored under `out/<set>/code-grade/<arm>.t<n>.r<r>.json`, never mixed into `judge/`):

```json
{
  "gates": { "no-leaks": true },
  "scores": { "conciseness": 95 },
  "notes": "Optional deterministic audit note."
}
```

A partial `code-grade` applies only the gates and criteria it explicitly emits; failing a deterministic gate still fails that cell's gate check, while unmentioned rubric criteria remain owned by full judges. When `manifest.json` records `hasCodeGrader: true`, every generated cell requires a valid fresh `code-grade` whose sidecar matches `graderDigest`, `genDigest`, `rubricDigest`, and `gradeDigest`.

## Statistical Metrics & Verdict Logic

- **`meanScore`**: Weighted `0–100` mean across `(task, rep, judge)` units (missing or stale `.txt` generations contribute one `0` per expected judge on that cell).
- **`passAt1`**: Fraction of `(task, rep)` cells passing all rubric gates with complete valid judgments and code grades.
- **`passAllK` (`pass^k`)**: Fraction of tasks where **every** repetition `r1..rk` passes all rubric gates (`computeVerdict` compares unrounded `rawPassAllK`, never rounded display values).
- **`interJudgeGap`**: Difference between highest and lowest judge mean for an arm (`max - min`). Any individual `(arm, task, rep)` cell with `> 20` point spread between judges is flagged in `disagreements`.
- **`aa` noise floor**: Mean absolute paired task difference `mean(|aa_t - control_t|)` and 95% CI half-width computed strictly over paired **observed** `aa` and `control` tasks (`aaCalibrationComplete` requires `>= min(2, tasksCount)` observed pairs; absent `aa` uses a `2.0`-point fallback).
- **Single matched-source verdicts & ITT paired CI**: For every non-baseline comparison (`control:candidate`, `control:no-skill`), `computeVerdict` draws BOTH sides (`baseline*` and `other*` summaries, coverage, gates, footprint, and CI) strictly from one matched evidence source (`paired-blind` dispatch in `judge-pairs/` if present, otherwise `independent` `judge/`)—never filling an independent comparison or independent A/A calibration with paired-blind control ratings, and never letting partial independent control files veto a complete paired-blind comparison. Non-A/A paired CIs (`candidate`, `no-skill`) span the full registered task set under intention-to-treat (tasks where both sides recorded `"failed"` generation contribute `0`; mixed, stale, pending, or missing-judgment tasks increment `uncomparableTasks` and withhold non-regression verdicts), while `aa` calibration remains observed-only. Pending/interrupted replacement or stale generation provenance (`pendingGenerationsCount > 0` or `staleGenerationsCount > 0`) preserves descriptive ITT zeros in summaries while classifying the task's gate outcome as `unknown` (`INCONCLUSIVE` for terminal verdicts, never false `REJECT`), whereas recorded `"failed"` trials (`status: "failed"`) count as known failures. Gate regressions (`REJECT`) require at least one comparable task where `candidate` observed a gate failure or recorded `"failed"` generation while `control` passed AND `candidate`'s maximum reachable passes (`passedTasksCount + unknownGateTasksCount`) remain strictly below `control`'s passes—keeping tasks with missing judgments, pending replacements, or stale outputs as `unknown` (`INCONCLUSIVE`) rather than false regressions.
- **Verdict (`PROMOTE` / `TRIM` / `REJECT` / `DELETE_CANDIDATE` / `INCONCLUSIVE`)**:
  - `DELETE_CANDIDATE`: `aaCalibrationComplete` holds, `control` and `no-skill` both have complete valid judgments and code grades, `no-skill` ties/beats `control` on unrounded `rawPassAllK`, and `no-skill` ties/beats `control` on score (or falls within the `aa` noise floor).
  - `INCONCLUSIVE`: Fewer than 2 tasks, stale `rubric.md`, incomplete `aa` calibration, missing/invalid/stale judgments or code grades on `control` or `candidate`, or `candidate` delta sits inside the `aa` noise floor without clear token savings.
  - `PROMOTE`: Complete valid judgments and code grades on `candidate` and `control`, `aaCalibrationComplete`, `candidate` beats `control` with lower 95% paired CI bound `> 0`, delta exceeds the `aa` noise floor, and unrounded `rawPassAllK` does not drop.
  - `TRIM`: `candidate` ties `control` within the noise floor while cutting footprint by `>= 20%` on a common unit (`meanTokens` only when both arms have complete `.tok` coverage across all observed generations; otherwise `meanWords`), or an ablation matches `candidate` with simpler wording.
  - `REJECT`: `candidate` underperforms `control` or regresses observed unrounded `rawPassAllK` / gate pass rate.
