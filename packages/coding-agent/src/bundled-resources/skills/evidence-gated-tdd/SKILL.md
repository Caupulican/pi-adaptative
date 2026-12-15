---
name: evidence-gated-tdd
description: "Test-first workflow for an explicitly requested TDD or test-first task."
triggers: ["use tdd", "using tdd", "test driven development", "test first workflow", "red green refactor", "do tdd", "test first", "use desenvolvimento orientado a testes"]
---

# Evidence-Gated TDD

## How to use the skill

Use only when the user explicitly requests TDD or test-first work. A request to add or maintain tests does not request TDD.

## North Star

Express one observable invariant as a focused test before implementation changes.

## Core Sections

### State the invariant

Read the owner, callers, tests, fixtures, and trust boundaries. Define expected behavior and a competing explanation.

### Red

Write a focused test that would fail if the named invariant were violated. Add a negative control when it separates the cause. Preserve tests that expose current defects.

### Green

Implement the smallest complete change at the authoritative owner. Keep validation, persistence, cancellation, and recovery behavior intact.

## Anti-Patterns

A test added for an unrelated branch can pass even if the requested behavior is absent. Never weaken the assertion so the existing implementation qualifies.

## Examples

For idempotency, replay identical intent and reject changed intent using the same key.

For a parser, accept a valid record and reject a malformed field.

## Self-Check

Report the invariant, test source, implementation owner, unrun execution, and residual risk. Test maintenance is ordinary work. Execute tests only when current task authority permits them.

## Known Gaps

A source-only review can establish the intended order of edits. Red and green are execution results. Leave them unconfirmed until the requested checks have actually run.
