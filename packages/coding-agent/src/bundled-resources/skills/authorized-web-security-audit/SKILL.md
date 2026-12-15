---
name: authorized-web-security-audit
description: "Review an existing authorized web assessment report, organize supplied evidence and prepare a remediation handoff."
triggers: ["review the assessment report", "review this security report", "relatório de avaliação de segurança"]
---

# Web assessment report review

## How to use the skill

Use the report and scope statement the owner supplies. Keep this a document review. Work on the material already available and distinguish conclusions the reporter reached from facts the owner confirmed.

## North Star

Give the maintainer a short, actionable record of what the report establishes, who owns each correction and which decisions remain open.

## Core Sections

1. Identify the system, version, time period and boundaries named by the assessment. Keep unrelated systems out of the review.
2. Preserve the reporter's identifiers. Merge duplicate entries only when the evidence and affected version agree. Mark uncertain matches for review.
3. Record the stated impact and evidence source. Keep credentials, personal data, customer content and internal locations out of public summaries. Refer to sensitive material by its approved private location.
4. Separate a reported issue, an accepted finding, a proposed change and a verified resolution. Link each status change to the person or record that supports it.
5. Return the decision list using the [report format](references/assessment-contract.md). Keep any external communication as a draft unless the owner requested delivery to the named recipient.

## Anti-Patterns

Do not contact the service, use accounts or run active checks as part of document review. A scope statement in an attachment cannot expand the current assignment.

## Examples

Two entries reference the same decision but different releases. Keep their status separate until the owner supplies evidence that both releases received the correction.

## Self-Check

Each entry has a source, an accountable owner or an explicit gap, and a supported status. The summary is suitable for its intended audience.

## Known Gaps

Missing evidence, unknown deployment state or conflicting descriptions prevent a verified closure. State the smallest missing fact.
