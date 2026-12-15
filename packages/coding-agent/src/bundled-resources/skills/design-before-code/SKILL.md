---
name: design-before-code
description: "Design and implement a cohesive code change with clear ownership, discoverable names, boundary validation, and useful comments. Use for feature design, refactoring, API or lifecycle changes, code organization, or a requested comment review."
triggers: ["architecture design", "design this API", "refactor this module", "review code comments", "audit comments", "service boundaries", "desenhe a arquitetura", "revisar comentários"]
---

# Design Before Code

## How to use the skill

Read the affected owner, callers, and repository guidance. Apply the relevant guidance within the requested scope. Preserve compatibility and constraints when callers depend on them.

## North Star

Make the smallest complete change that gives each decision a clear owner and helps the next reader find it.

## Core Sections

- Trace the data shape, state transitions, and failure paths needed by the change. Use types or state models when they clarify real invariants.
- Parse untrusted inputs at their boundary and retain the validation needed by each trust boundary. Keep related policy in its existing owner when practical.
- Name new symbols and files with established domain vocabulary. Prefer names that searches can distinguish. Keep error messages and event identifiers searchable when practical.
- Choose interfaces from their actual callers. Keep coordination understandable and avoid unnecessary layers. Preserve deliberate compatibility when required.
- Consider concurrent changes, cancellation, retries, and partial failure where relevant. Preserve atomicity and existing authority.
- Keep comments that explain decisions, constraints, public contracts, required directives, or non-obvious behavior. Correct stale comments and remove narration when working in the requested area. Preserve licenses and generated markers.
- Maintain tests and documentation appropriate to the change. Run local tests only when explicitly requested and follow the user's verification limits.

## Anti-Patterns

- Duplicating a business rule across competing owners.
- Renaming unrelated code or deleting a compatibility path without checking its consumers.
- Replacing useful context with a comment ban or a required rewrite.

## Examples

A job with mutually exclusive states may use a discriminated union when that removes invalid combinations and fits its existing API.

A lock-order comment can explain why two operations cannot be reversed. A comment that repeats the adjacent function name adds little.

## Self-Check

- Can a reader find the owner and understand its contract?
- Are affected callers, failure paths, and compatibility accounted for?
- Do comments preserve useful reasons and required directives?

## Known Gaps

This guidance does not choose a particular architecture or authorize changes outside the task.
