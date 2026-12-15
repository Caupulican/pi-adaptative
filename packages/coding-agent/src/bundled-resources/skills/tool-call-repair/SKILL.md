---
name: tool-call-repair
description: "Investigate and repair malformed Pi tool calls, argument validation and provider tool-call assembly. Use when changing shared repair, tool preparation or the text tool-call protocol."
triggers: ["malformed tool calls", "tool call repair", "tool arguments fail", "invalid tool arguments", "chamada de ferramenta inválida"]
---

# Tool-call repair

## How to use the skill

Trace a concrete failure through provider assembly, tool-specific preparation, validation and execution. Inspect the affected caller and current schema before changing the responsible owner. The detailed [failure grammar](references/failure-grammar.md), [text protocol](references/text-protocol-grammar.md) and [repair catalogue](references/repair-catalogue.md) are starting points. Verify dated claims against source.

## North Star

Preserve the user's intended operation and make recoverable shape errors useful without inventing arguments or concealing a failed call.

## Core Sections

Tool preparation can run before shared validation. Shared `validateToolArguments` uses deterministic repair for eligible validation failures. The repairer bounds its passes with `MAX_REPAIR_PASSES` and checks candidates against the schema. Retain the unchanged valid-input path and do not turn ambiguous or relational errors into invented values.

Use a shared repair when the failure is genuinely shared. A tool-specific preparation belongs with that tool when its semantics require it. Preserve validation, bounded work and any telemetry or feedback that the actual path supports. Inspect the registry and implementation before asserting a mode or teaching behavior exists.

Keep meaningful fixture and regression coverage for changed behavior. Run tests, benchmarks or model trials only when requested for the task. Report observed evidence, checked paths and unverified behavior.

## Anti-Patterns

- Weakening a schema to admit a malformed call.
- Guessing required values or changing a valid argument silently.
- Treating dated model observations as current universal rates.
- Duplicating a repair across tools when one shared owner covers it.

## Examples

An array encoded as a JSON string can be parsed when the resulting value passes the target schema. A missing required value needs feedback rather than a fabricated default.

## Self-Check

Identify the failure, its owner, the intended transformation, the schema guard and the remaining failure path. Review callers and the unchanged valid path.

## Known Gaps

A valid call can still express the wrong operation. Validation alone cannot infer user intent.
