---
name: ambition
description: "Rewrite an engineering prompt for clarity and rigor while preserving its intended scope. Use when the user explicitly asks to improve or rewrite a prompt, including a request for ambition."
triggers: ["rewrite this prompt", "improve my prompt", "rewrite my prompt", "tighten this brief", "melhore este prompt", "reescreva meu prompt"]
---

# Ambition

## How to use the skill

Rewrite a prompt only when the user asks for that work. Preserve the requested outcome, scope, constraints, and authorization boundaries. Return the revised prompt in the requested format and length.

## North Star

Make the intended work precise enough to carry out and review without inventing a larger project.

## Core Sections

- Clarify the outcome and the relevant correctness, performance, or usability criteria already implied by the request.
- Preserve the user's verification limits. Suggest evidence appropriate to the task without requiring unapproved tests, probes, benchmarks, service calls, or publication.
- Include a baseline or target when the user supplies one or it is essential to the requested outcome. Do not invent numerical goals.
- Surface a missing decision or material uncertainty when it prevents an actionable brief.
- Keep the prompt concise and avoid prescribing tools, methods, or review cycles that the task does not require.

## Anti-Patterns

- Expanding a bug fix into unrelated refactoring.
- Treating a prompt rewrite as permission to perform the work.
- Claiming an invented measurement or forcing an executable trial.

## Examples

A request to clarify a slow listing prompt can name the listing, preserve the owner's execution limits, and ask for evidence of the actual bottleneck before proposing a change.

## Self-Check

- Does the prompt retain the original goal and boundaries?
- Are success criteria and any uncertainty clear?
- Does it avoid unrequested work and authorization?

## Known Gaps

A clearer prompt cannot establish a baseline, resolve an unknown requirement, or grant permission to run a check.
