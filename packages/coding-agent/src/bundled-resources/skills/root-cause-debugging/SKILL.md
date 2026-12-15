---
name: root-cause-debugging
description: "Find and correct the mechanism behind an observed failure."
triggers: ["root cause", "debug this failure", "diagnose this crash", "find why it fails", "investigue a causa", "causa raiz"]
---

# Root-Cause Debugging

## How to use the skill

Use for an actual crash, regression, failed check, flaky outcome, or recovery failure.

## North Star

Explain the failure with an observable mechanism and repair the owner of that mechanism.

## Core Sections

### Isolate the mechanism

Read the failing path, callers, state transitions, persistence, and inputs. Record the symptom, conditions, and candidate causes.

### Diagnose

Choose the smallest observation that distinguishes candidates. Review stale state, replay, cancellation, ordering, bounds, and failure paths. When attempts fail for the same reason, investigate their shared assumption before trying another edit.

### Repair

Change the lowest owner that enforces the rule for every caller. Keep validation and durable-state protections intact.

## Anti-Patterns

Avoid changing unrelated components in one attempt, swallowing the error or adding retries without identifying a transient condition.

## Examples

A stale result after restart can come from a schema-free cache. Validate its version at load.

A caller type error can come from a parser that returns an overly broad value. Narrow at the parser.

## Self-Check

State the symptom, confirmed cause, changed owner, evidence reviewed, unrun checks, and remaining risk. Maintain tests when useful. Execute tests, probes, or live trials only when current task authority permits them.

## Known Gaps

If a runtime symptom cannot be reproduced within the authorized scope, separate the source-supported mechanism from remaining hypotheses. Preserve the original trace and note the discriminating observation still needed.
