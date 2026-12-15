---
name: deduplicate-by-evidence
description: "Audit or remediate textual and semantic duplication using source evidence and scanner coverage. Use for a requested clone audit, repeated rules, ownership drift, or scoped deduplication."
triggers: ["deduplicate code", "remove duplicate logic", "code duplication", "audit duplication", "clone coverage", "duplicação de código", "remover duplicação"]
---

# Deduplicate by Evidence

## How to use the skill

Determine whether the request is an audit or authorizes edits. Record the scope and preserve unrelated work. Treat scanner matches as candidates until source review establishes their meaning.

## North Star

Give each shared invariant a clear authoritative owner while preserving distinct trust, timing, failure, and performance boundaries.

## Core Sections

- Identify production roots, languages, generated and vendored files, exclusions, and relevant existing owners. Separate production findings from fixtures and tests.
- Inspect the scanner and its actual configuration before relying on results. Account for file types, ignored paths, size limits, parser errors, sensitivity, and skipped files. Compare candidate and analyzed coverage where available.
- For jscpd, check the pinned version, `maxLines`, `maxSize`, minimum match thresholds, formats, and ignore rules. Ensure limits cover the largest owned files and account for every omission before interpreting a green report.
- Search for semantic duplication in validation, authorization, state transitions, retries, serialization, and provider policy. Similar syntax alone does not establish common ownership.
- Verify each candidate against callers and behavior. Record locations, the shared invariant or meaningful difference, and the risk of divergence.
- For authorized fixes, route callers through the appropriate owner and remove replaced paths. Preserve security boundaries and hot-path costs. Maintain focused tests when warranted and respect the user's local execution limits.
- Use existing scanner tooling when available. Avoid dependency installation and repository-generated reports unless authorized. Never weaken thresholds or hide files merely to make a report green.
- Report confirmed findings, rejected candidates, coverage limitations, verification performed, and unresolved risks.

## Anti-Patterns

- Treating a green percentage as proof when files were skipped.
- Merging separate security or failure boundaries because their code looks alike.
- Adding a new shared helper while leaving the competing rules active.

## Examples

Two provider adapters may share error policy while keeping their transport code separate. Two similar parsers with different trust boundaries may correctly remain separate.

## Self-Check

- Are scan scope and omissions understood?
- Does each proposed merge share an actual invariant?
- Are remaining verification limits and risks explicit?

## Known Gaps

A textual scanner cannot prove semantic uniqueness. Source review and appropriately authorized verification remain necessary.
