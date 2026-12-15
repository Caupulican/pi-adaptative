---
name: harness-self-adaptation
description: "Investigate Pi harness behavior, repair recurring friction, and route an evidenced lesson to memory, skills, prompts, extensions or runtime code. Use for introspection and harness improvement."
triggers: ["improve the harness", "why did pi", "fix pi behavior", "harness friction", "adapte o pi", "por que o pi"]
---

# Improve how Pi handles the next task

## How to use the skill

Trace one real task end to end. For a focused repair, check the failing handoff.
For an effectiveness audit, compare outcomes on equivalent work.

## North Star

Finish the owner’s task first. Change the harness only when a named change can
prevent a repeat failure or improve a result the owner cares about. A useful
outcome can be keeping the current behavior.

## Core Sections

### Find the first wrong decision

1. Read the applicable instructions, current source, callers, fixtures and
   relevant history. Check the working tree. Pick one observable result, its
   baseline, and a check that would disprove your explanation. If there is no
   baseline, say `baseline unavailable` and prove only the invariant you can check.
2. Follow one case from the original request through the decisions, tools and
   final artifact. Where did two parts make different assumptions about the
   same state, identity, time or permission? Compare with a case where it worked.
   Check another explanation, including stale input, provider behavior, setup
   and the grader. Treat recalled, web and worker claims as leads.
3. Prefer a deterministic defect, a controlled comparison, or the same failure
   in two independent tasks. One noisy run is a lead. A material safety, data
   loss or cost risk can justify action before recurrence.
4. Read [the layer guide](references/adaptation-layers.md). Fix the lowest
   existing owner. Keep provider rules in provider metadata or adapters and
   runtime invariants in code. Reuse `tool-call-repair` for malformed tool calls.
   Merge or remove competing instructions before adding another.

### Compare alternatives on the same work

- In a retry, start from the original task and the latest verified evidence.
  Preserve work still present. If a claim lacks proof, find the missing
  observation. If the result is wrong, repair it. A new checkout must establish
  its own evidence. Recheck the combined result after a handoff or merge.
- When there are two plausible fixes, isolate a general change and a
  task-specific one. Predict what each should change and what must stay true.
  Keep the same model, effort, inputs, tools, grader and budget for each.
  Use isolated fixtures.
- Compare each task’s actual result, failures, corrections and cost. One
  cheaper safety check can hide more expensive work. Repeated runs measure
  variation, not wider coverage. Report sample size and failures or variance.
- Keep the baseline, choose the better revision, or combine supported parts.
  A combination is a new candidate. Check it independently against the same
  baseline, including cases where either parent failed. Several changes in one
  run cannot tell you which one helped.
- For a project skill, use the existing Auto Learn comparison and owner review.
  Treat the study and case IDs as evidence in the proposal rationale. Keep
  task details out of reusable instructions. Leave weak or conflicting results
  as proposals. Never grant yourself a test run, paid trial, write or release.

### Check the outcome and keep the lesson

Check the public path and affected interactions. Keep the guard and regression
coverage with the fix. Local tests require an explicit request for this task.
Review what `npm run check:static` would execute before using it. Release claims
need CI on the exact revision and the applicable owner-run live gate
(`npm run accept:harness-live`). Identify unrun checks and use independent
review for material judgments. Never weaken validation to manufacture a win.

Keep a fix when the original failure is resolved or the measured outcome
improves, with quality, safety, cost, latency and compatibility preserved.
Otherwise reverse only your change. Preserve unrelated work and permissions.
When progress stalls, identify the blocker and pursue an independent path within scope. Keep out-of-scope changes as proposals.

### Route a lesson

Explain the observed behavior from the available instructions, source and tool evidence. Distinguish evidence from an inferred cause. Keep a durable preference or fact in the relevant memory owner, a repeatable procedure in a skill or prompt, an event-driven capability in an extension, and an enforced runtime invariant in its existing code owner. A transient detail may need no durable change. Search the target for overlap first. Use `skill-creator` for instruction and package design.

Current-session reflection can run as a dedicated root turn after eligible work ends. `/auto-learn run` explicitly launches a bounded read-only learner whose proposals the root evaluates. Availability, persistence and application follow the active runtime and owner permissions. Do not assume an optional extension, CLI or memory backend exists. Never record private context or start a learner without the applicable authorization.

## Anti-Patterns

- Do not teach the model to work around a defect Pi can fix in its own code.
- Never replay a live write to compare drafts or treat adoption as proof of success.
- Do not retain sensitive raw histories when a bounded observation answers the question.

## Examples

**Owner steering**

When the owner asks how often they have to steer, count follow-ups to visible
agent replies. Check the original request, the reply and the correction. Count
repeated instructions, avoidable handoffs and corrections of a demonstrated
mistake. Record new scope, genuine decisions and ambiguous nudges separately.
For several clients, report each client's reviewed numerator and denominator,
dates and coverage. Exclude worker traffic, copied turns and fixtures. Input
history alone can establish wording; a correction rate needs the exchange.
For a repeatable sample, rank eligible follow-ups per client by a fixed hash of
the client, session and turn index. Save the method, date range, source digest,
rank and per-turn verdict in the existing audit database. Derive the totals from
those rows. Keep backup cohorts separate and omit raw messages and session paths
from shared reports.

**Recovery**

Grade the answer the owner received and read the
completion state for the same request. Record both when they disagree. Compare
the evidence served to the foreground, the stop judge and the independent
grader. Identify reconstructed inputs. When testing a change to judgment,
include a correct answer, a superseded correction, an unrelated or incomplete
result, and a revoked request. Label a replay of a recorded decision separately from a fully live run.

When a remembered preference appears in a provider prompt but the answer ignores it,
inspect the classification stored for that exact revision and the requirements exposed
to the reviewer on that turn. Record whether the independent review actually ran,
what action the host reserved and what the owner received. A successful classifier
request can persist an uncertain result. Replaying the reviewer alone skips that failure.

**Autonomy delay**

Inspect the first handoff or repeated decision. Which
missing fact or grant did it supply? Compare time to the first useful edit and
the same completion criterion when the choice was already reversible and allowed.

## Self-Check

Can a fresh reader tell which decision changed, why it helped, what still fails,
and how to undo it? Report the checked revision and what you kept, reversed,
proposed or left alone. Include the untested cases and remaining risk.

## Known Gaps

Only observed behavior supports these conclusions. Incomplete history cannot
establish recurrence. Without repeated trials, any model-quality gain remains
unconfirmed. This skill grants no changes to settings, secrets, authority,
durable memory, dependencies or release state.
