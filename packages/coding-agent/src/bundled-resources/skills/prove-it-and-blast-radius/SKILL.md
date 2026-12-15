---
name: prove-it-and-blast-radius
description: "Verify a specific impact claim and identify affected boundaries of a change."
triggers: ["blast radius", "impact analysis", "verify the fix", "verify this change", "análise de impacto", "verifique a correção"]
---

# Prove It And Blast Radius

## How to use the skill

Use for a requested impact analysis or a disputed claim about a change.

## North Star

Separate measured facts, source-supported inferences, unknowns, and risks for one stated claim.

## Core Sections

### Locate the evidence

Read the changed owner, callers, persisted formats, adapters, lifecycle boundaries, and relevant configuration. Identify the fact on which the claim depends.

### Verify

Use the smallest permitted check that observes the claim. Source reading supports an inference. A permitted check provides measurement. Do not report an unrun check as passing.

### Map impact

Trace data, control, timing, and authority across callers and durable boundaries. Include stale, replayed, cancelled, and malformed inputs.

## Anti-Patterns

Avoid using command success, a worker summary or the absence of complaints as the sole evidence for user-visible behavior.

## Examples

A renamed durable field requires reviewing old-file migration and every reader.

A cache cleanup change requires reviewing holders, eviction timing, and restart recovery.

## Self-Check

Label each claim measured, inferred, or unknown. State verification performed, skipped execution, remaining risk, and the focused next check when authorized.

## Known Gaps

Without a representative runtime observation, identify the remaining behavior as unverified. A lack of permission to run a check does not invalidate evidence already collected.
