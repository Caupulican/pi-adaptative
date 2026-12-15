---
name: typescript-discipline
description: "Model and validate TypeScript data with clear types and boundary parsing. Use when a task involves TypeScript types, unsafe assertions, external data, or type errors."
triggers: ["typescript types", "fix type errors", "typescript type errors", "type narrowing", "discriminated union", "erros de tipo em typescript"]
---

# TypeScript Discipline

## How to use the skill

Follow the project's compiler settings and existing type conventions. Strengthen types where doing so protects an invariant needed by the task.

## North Star

Make valid states clear and check untrusted values before they become trusted domain data.

## Core Sections

- Use discriminated unions when variants have different required fields. Represent shared fields once.
- Parse external values from `unknown` with the existing schema or validation owner. A type assertion does not validate runtime data.
- Prefer inference and types derived from authoritative schemas or APIs. Add named types when they clarify a contract.
- Narrow values before use. Justify assertions and ensure user-defined guards check what they claim.
- Use branded identifiers when confusing values would cause a real error and the surrounding code can preserve the distinction.
- Handle variants exhaustively where future additions need compiler enforcement. Use the project's logger and conventions.

## Anti-Patterns

- Treating `JSON.parse` as validated data through a cast.
- A type guard that always returns true.
- Adding brands or abstractions that do not protect a meaningful boundary.

## Examples

A request result can use `loading`, `ready`, and `failed` variants so the ready case carries its data without an optional-field guess.

## Self-Check

- Are external values checked before use?
- Do types capture the states and distinctions this change relies on?
- Are assertions and exhaustive checks justified by the contract?

## Known Gaps

Types do not replace runtime validation or prove behavior. Compiler strictness varies by project.
