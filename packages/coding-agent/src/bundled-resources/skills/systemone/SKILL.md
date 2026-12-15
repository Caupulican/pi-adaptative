---
name: systemone
description: "Use Pi's System One tool for typed semantic evaluation, claim review, image judgment, or locating code when an independent judgment would help."
triggers: ["use system one", "system one classification", "system one judgment", "use o system one"]
---

# System One

## How to use the skill

Use the available `systemone` tool when its judgment is useful and within the session's authority and cost constraints. Check `status` when availability is unknown. The tool does not authorize actions or provide credentials.

## North Star

Keep observable facts and policy decisions in the host. Treat semantic judgments as evidence whose scope and uncertainty remain visible.

## Core Sections

Use `evaluate` for atomic Choice, Noul or Score questions. Supply the relevant evidence and ask separate questions for distinct conditions. Define decision thresholds and unresolved outcomes before interpreting results. [Decision design](references/decision-design.md) and [primitives](references/primitives.md) describe the request shapes.

Use `review` for a specific claim when a review is needed. Include the relevant implementation, checks, adverse evidence and known limitations. An accepted result applies only to the supplied evidence. [Review and evidence](references/review-and-evidence.md) describes retention and approval semantics.

Use `vision` for selected images and `locate` to rank candidate files. Read the candidates and verify their role. Use `evidence` to read a retained record. See [vision](references/vision.md) and [locate](references/locate.md) for their contracts.

## Anti-Patterns

- Asking a model to decide arithmetic or an exact source lookup.
- Hiding contradictory evidence or rerolling an unchanged judgment.
- Treating an unavailable or uncertain result as approval.
- Sending credentials or unrelated private material.

## Examples

For a cancellation claim, provide the relevant paths and ask whether the evidence shows an unreleased resource. A known symbol is better located with a text search.

## Self-Check

The question, evidence, threshold and result scope are explicit. Any unresolved material uncertainty remains visible.

## Known Gaps

The tool cannot establish evidence completeness on its own. Vision is advisory and does not approve or operate an interface.
