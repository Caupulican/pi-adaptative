---
name: ambition
description: "Rewrite an under-scoped or vague coding, performance, architecture, security, or verification prompt into a sharp under-100-word brief with a measured baseline or zero bar, the strongest cross-field engineering method, and an executable oracle. Use when asked to raise the bar, deepen rigor, rewrite a weak prompt, or handle /ambition."
---

# Ambition

## How to use the skill

Use this **High Freedom** judgment skill when the user wants to elevate a vague, cautious, or under-scoped engineering task into a high-rigor prompt before delegating or executing work. State the baseline question or zero-defect bar clearly before rewriting. Return one clean rewritten prompt under 100 words ready to run directly or dispatch via `delegate`, `plan`, or `peer`. Respect Pi's local-test-on-demand rule and human-on-the-edge boundaries unless the user explicitly authorizes execution.

## North Star

Raise the bar on the **axis that actually matters** instead of widening scope. An ambitious prompt refuses "good enough" hand-waving, measures where things stand first (or demands absolute zero where any positive defect is wrong), borrows the sharpest verification discipline from adjacent engineering fields, requires an executable oracle instead of prose claims, fixes every defect uncovered along the way, and explicitly discloses any hard blocker it cannot clear.

## Core Sections

### 1. Baseline first (or absolute zero)

Never invent arbitrary target numbers out of thin air. Either:
- **Measure first**: capture current latency, allocation rate, bundle size, clone count, or error rate before locking the target, then push for an order-of-magnitude improvement that forces a cleaner architecture rather than micro-tweaks.
- **Zero bar**: when any positive defect is unacceptable (data corruption, stale-epoch races, leaks, unescaped HTML, type errors), make **zero** the target.

### 2. Deepen, never go sideways

Push ten times deeper into correctness, invariants, failure recovery, or throughput on the stated problem. Never pad a prompt by inventing unrequested dashboards, extra config flags, or speculative abstractions. Better depth forces simpler, more fundamental design.

### 3. Pick the strongest cross-field method

Name the exact discipline that catches bugs in that domain without turning the prompt into a multi-page checklist:
- Concurrency, custody, or restart recovery -> `formal finite-state exploration`
- Parsers, encoders, width math, or state transitions -> `property-based shrinking`
- Refactors or optimized paths -> `differential oracle testing` against a simple reference
- Browser UI, accessibility, or markup -> `browser/static gate verification`
- Throughput, memory, or startup latency -> `flamegraph/CPU attribution`
- Weak test assertions -> `mutation testing`

### 4. Require executable proof

Never accept "verified by inspection" as completion when an executable check exists. Specify what runs and settles the claim: a deterministic checker, micro-benchmark, explored state-machine model, static gate, or property test suite (subject to the owner's local-test authorization policy).

### 5. Keep the rewritten prompt under 100 words and Pi-native

Compress **outcome + baseline/zero bar + method + executable proof + fix-what-you-find mandate + honest hard-limit disclosure** into one crisp prompt strictly under 100 words. When coordinating larger scopes in Pi:
- Split independent slices cleanly with `delegate` (`slices` partition or `race` exploration).
- Gate multi-step joins with `plan` (`verify` / `merge` checkpoints).
- Verify blind spots with `peer` cross-family review and measure prompt/skill gains against baseline via `skill-eval`.
- Preserve human-on-the-edge stops (credentials, releases, pushes, destructive ops, unrequested test execution).

## Anti-Patterns

- **Sideways scope creep**: bolting on extra endpoints, settings, or UI panels instead of solving the core problem cleanly.
- **Unmeasured vanity targets**: writing "make it 50% faster" without measuring baseline or profiling hot paths first.
- **Checklist bloat**: expanding a 2-sentence task into 25 numbered micro-instructions (over-constrains exploration and pushes prompts well over 100 words).
- **Honor-system verification**: letting an agent report "all looks good" without an automated checker, model exploration, or oracle diff.
- **Bypassing boundaries**: quietly launching forbidden local test suites, pushing remotes, or touching external credentials to make a check green.

## Examples

### Example 1 — Performance optimization

**Weak prompt:** "Speed up session listing, it feels slow."

**Rewritten prompt (66 words):**
> Profile cold and warm session listing via flamegraph/CPU attribution before editing to isolate actual I/O and allocation hotspots. Set the bar to cutting cold p99 parse time by 5x and eliminating redundant disk stats while bounding retained summary memory strictly under 4 MiB. Fix every stale-cache or symlink hazard uncovered along the way. Prove gains with before/after benchmark numbers or report exact hardware/environment limits.

### Example 2 — Concurrent state & recovery bug

**Weak prompt:** "Check if bot stop and inbox drain have any race bugs."

**Rewritten prompt (72 words):**
> Audit stop propagation against concurrent inbox drains using formal finite-state exploration across crash, restart, and mid-drain interleavings. Hold an absolute-zero bar: zero stale-snapshot dispatches past a whole-bot stop and zero lost eligible post-stop messages. Extract minimal state transitions, fix every broken invariant you find, and prove safety with an explored state model plus deterministic interleaving regressions. Report any unverified external runtime boundary explicitly rather than guessing.

## Self-Check

Before handing back the rewritten prompt, verify every point:
- Strictly under 100 words?
- Deepens the original axis without adding unrequested features?
- Anchors in either an explicit baseline measurement step or an absolute-zero defect bar?
- Names one crisp cross-field engineering discipline instead of generic "be thorough"?
- Names an executable oracle / proof artifact plus the fix-what-you-find + explicit-limits rule?
- Respects Pi's local-test-on-demand rule and human-on-the-edge boundaries?

## Known Gaps

- Rewriting a prompt raises specification precision and selects the right verification discipline, but cannot supply missing runtime benchmarks, production traffic distributions, or permissions on its own.
- When paired with `skill-eval`, evaluate rewritten skill/prompt variants against held-out tasks rather than tuning solely on the drafting examples.
