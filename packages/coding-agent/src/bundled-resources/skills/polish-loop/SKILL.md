---
name: polish-loop
description: "Run iterative, evidence-backed product and codebase polish rounds from a living friction log using disjoint worker slices, plan merge/verify joins, peer review, and craft bars. Use for 'polish this', 'polish loop', 'fix paper cuts', 'find and fix UX friction', 'iterative quality pass', or recurring scheduled polish rounds."
---

# Polish Loop

## How to use the skill

Load this skill when a working feature or product feels rough, slow, inconsistent, or full of paper cuts and needs disciplined, multi-round improvement without regressions or parallel edit collisions. For single-shot orders-of-magnitude reframing of the core architecture, use skill `ambition` first.

Freedom Dial: Medium Freedom. The friction-log structure, disjoint write ownership, and revert-on-red verification are fixed; which journeys and craft upgrades you prioritize are yours.

## North Star

Every polish round turns real user-journey friction into verified, measurable improvements with zero merge collisions, zero layout or latency regressions, and a clean stopping point when returns diminish.

## Core Sections

### 1. Project reconnaissance and local friction log

1. Inspect the project's entrypoints, build/check commands, UI surfaces, and recent defects before proposing edits.
2. Create `.pi-polish/log.md` as the living friction backlog using [references/friction-log-template.md](references/friction-log-template.md).
3. Exclude `.pi-polish/` locally via `.git/info/exclude` (append `.pi-polish/` only if absent). Never dirty `.gitignore` or commit scratch friction logs unless the owner asks.

### 2. Walk real user journeys

Walk the product as a stranger and as a daily operator before touching code:

1. **First-run path:** cold launch, empty project/state, setup/auth, first task completion, and recovery from the first mistake.
2. **Daily power path:** repeated keyboard-driven loops, filtering/navigation, long output, streaming updates, interruption (`Esc`), and switching contexts.
3. **Edge and failure states:** `empty`, `loading`, `error`, `offline`, `unauthorized`, and `long` values.

Record every defect with `step / expected / actual / severity / files`, ranked `P0` through `P3`.

### 3. Partition non-overlapping rounds

1. Group `P0`/`P1` items into a bounded round where every slice owns disjoint files or directories.
2. **Solo rule for shared surfaces:** changes to shared design tokens, global stylesheets, shared layout shells, or core shared utilities must run solo in their own round—never alongside parallel workers that depend on them.
3. Keep each round small (typically 2–6 slices) so verification and integration stay crisp.

### 4. Dispatch workers with the craft bar

Give each slice a self-contained brief combining its friction entry, exact writable files, and the craft rules in [references/worker-craft-brief.md](references/worker-craft-brief.md):

1. Use `delegate` (`slices`, 2 to 24 disjoint slices with worktree isolation) for independent targets, or work sequentially on a solo shared-surface round.
2. For dependent multi-step rounds (implement -> merge -> verify), wire steps with the `plan` tool using `merge` and `verify` joins.
3. For web HTML/CSS/UI targets, pair with skill `frontend-craft` and run its `frontend-gate.mjs` static gate (plus Playwright walkthrough when available in the project).
4. Use the `peer` tool for an independent review when a round touches high-risk UX flows, state persistence, or shared rendering paths.

### 5. Verify, revert on red, and report compactly

1. Measure before and after against the target check (latency, layout stability, static gates, `frontend-gate.mjs`, or owner-requested tests).
2. **Revert on red:** if a slice fails verification or introduces regressions after merge, revert that slice cleanly rather than stacking speculative patches; log the failure reason in `.pi-polish/log.md`.
3. Update `.pi-polish/log.md` status and hand the owner a compact 5-line summary per target (`target`, `friction`, `change`, `before -> after`, `status/residual`).
4. Respect the local-test-on-demand boundary: run local test suites only when explicitly requested by the owner; otherwise verify via build, static checks, and targeted non-test probes.

### 6. Recurring rounds and stopping rule

1. **Foreground root vs unattended `routine` runs:** foreground root sessions run multi-worker `delegate`, `plan`, and `peer` integration rounds. Unattended recurring worker rounds scheduled via Pi's `routine` tool need `wakeSession: false` on an interval or cron schedule. They execute in worker mode without `delegate`, `plan`, or `peer`, so keep scheduled routine rounds scoped to reconnaissance, `.pi-polish/log.md` updates, and bounded single-target checks/reports using worker tools only.
2. **Human-on-the-edge boundary:** never auto-push, tag, publish releases, or mutate external trackers/deployments on a polish loop without explicit owner approval.
3. **Stopping rule:** stop the loop once `P0` and `P1` items are cleared and remaining `P2`/`P3` candidates yield diminishing returns (complexity cost exceeds user-facing gain). Summarize remaining low-priority notes cleanly for the owner.

## Anti-Patterns

- Editing code before walking real user journeys and logging a baseline.
- Assigning two parallel workers to overlapping files or shared theme/token files.
- Keeping an unverified or red slice because "it looks cleaner".
- Adding decorative slow animations to high-frequency daily shortcuts.
- Auto-pushing commits, polluting `.gitignore`, or silently expanding scope into unrequested features.

## Examples

- **Web dashboard polish:** Walk onboarding + empty/offline states -> log 5 friction items -> run round 1 solo on shared tokens/primitives -> fan out round 2 across 3 disjoint views with `frontend-craft` (`frontend-gate.mjs`) + `plan` `merge`/`verify` -> deliver 5-line handoffs.
- **CLI/TUI paper-cut sprint:** Measure cold start, list filtering, and resize/truncation jitter -> partition parser, selector copy, and empty-state guidance into disjoint slices -> verify static checks and before/after timings.

## Self-Check

- Is `.pi-polish/` excluded via `.git/info/exclude` without dirtying `.gitignore`?
- Did every friction entry record `step / expected / actual / severity / files` before edits began?
- Were shared tokens/components run solo while parallel slices kept strictly disjoint write scopes?
- Did every kept change include a concrete before/after check, with any failing slice reverted?
- Did the round respect human-on-the-edge gates (no unapproved push/release) and stop cleanly at diminishing returns?

## Known Gaps

- Static gates and headless checks catch structural, accessibility, and latency regressions, not every subjective visual nuance; pair with live browser or terminal inspection for final visual sign-off.
- Recurring `routine` polish schedules still require explicit owner approval before any push, release, or production deploy.
