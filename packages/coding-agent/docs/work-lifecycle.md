# Five-step work lifecycle

This document is the canonical design for how Pi carries a request from first inspection to verified delivery. It defines five phases only, then maps each phase onto existing `goal`, `task_steps`, delegation, evidence, and approval owners. For tool syntax, read [Task steps](task-steps.md) and [Task worker presets](worker-profiles.md); this document does not duplicate those references.

## Confidence and scope

**Confirmed:** current Pi claims were checked against the source paths cited below. **External comparison:** Codex observations were checked against the adjacent `external/codex` checkout and are not claims about Pi. **Not checked:** provider-specific compliance beyond the deterministic prompt and gate tests, stochastic routing quality, and runtime performance under a large worker fleet.

## Core invariant

Pi uses this one five-phase spine:

1. **Survey**
2. **Contract**
3. **Plan/Route**
4. **Execute**
5. **Prove/Deliver**

The phase contract is owned by the rule hook `work-lifecycle` and the delegation playbook by the rule hook `delegation` (`packages/coding-agent/src/core/rule-hooks/rule-hook-rules.ts`). The host appends each rule, once per context under its own id, to the result of the first successful `create_goal`, `goal` (`start`), `task_steps`, `delegate` (`start`, `follow_up`), `assign` or `plan` (`start`, `revise`) call of a root session, once per context and again after compaction; the full-class system prompt carries no copy. Child workers never receive it and keep their narrower contract (`packages/coding-agent/src/core/provider-prompt-contracts.ts`; `packages/coding-agent/src/core/system-prompt-builder.ts`). Chat and minimal-class models receive the same five phases in a 56-character compact form so their stable prompts remain inside their 3,072- and 5,120-character capability envelopes; larger root profiles retain the full contract (`packages/coding-agent/src/core/model-capability.ts`). Short or read-only work may collapse phases, but it must not invent a sixth phase or another workflow state machine.

State ownership stays singular:

- `goal` owns the desired outcome, acceptance requirements, and trusted evidence.
- `task_steps` owns the foreground execution plan.
- `delegate` and the orchestration runtime own worker identity, attempts, grants, results, and independent verifier lanes.
- the risk and policy gates own authorization decisions.
- the root session owns integration and the final acceptance decision.

The runtime already joins these owners through a read-only projection; it does not cross-write their stores (`packages/coding-agent/src/core/orchestration/work-state-projection.ts:111-167`; `packages/coding-agent/src/core/goals/goal-runtime-snapshot.ts:18-87,136-151`).

## 1. Survey

Start project work with bounded, read-only discovery. Read the relevant project instructions, entry points, nearby tests, affected contracts, and existing implementation owners. Stop discovery when the evidence is sufficient to state a delivery contract and its uncertainty; do not scan the whole repository by default.

Survey happens before project mutation and before final delivery classification. Pi's existing model router is intentionally not the delivery classifier: routing receives the expanded original prompt during request preparation, before request-model validation and tool execution (`packages/coding-agent/src/core/agent-session.ts:2602-2624`; `packages/coding-agent/src/core/model-router-controller.ts:438-464`; `packages/coding-agent/src/core/risk-classifier.ts:87-179`). Reusing that prompt-only classifier for project scope would make POC-versus-complete decisions without source evidence.

**Exit condition:** relevant project facts, affected surfaces, uncertainty, and consequential owner choices are known. Routine implementation choices remain with Pi.

## 2. Contract

Translate the request and Survey evidence into a project-relative outcome contract. Record that contract in the goal objective and requirements, not in task titles. Goal state already owns requirement status and evidence bindings (`packages/coding-agent/src/core/goals/goal-state.ts:34-128`), and the goal tool now tells the root to make delivery depth explicit after Survey (`packages/coding-agent/src/core/tools/goal.ts:428-442`).

Use these delivery meanings:

- **POC:** a bounded executable proof that establishes whether the requested capability works. Production integration is intentionally outside the contract unless explicitly named.
- **MVP:** the smallest usable project slice that proves the requested feature in its real context. Deliberately omitted integrations must be explicit.
- **Complete feature:** a production-ready feature integrated across every affected project surface. A demo, isolated helper, or passing happy-path test is not complete.

For a complete feature, inspect and include every applicable surface: public entry points and callers; types and wire contracts; configuration and defaults; persistence, migration, and compatibility; cancellation, failure, retry, and resume behavior; UI or CLI exposure; tests and production-shaped verification; documentation and changelog; obsolete-path cleanup. “Applicable” matters: the contract must not manufacture irrelevant work merely to fill a checklist.

**Exit condition:** acceptance criteria distinguish requested outcome from implementation method, name the delivery depth, cover applicable project integration, preserve authority boundaries, and identify what evidence can prove each criterion.

## 3. Plan/Route

Create the mutation plan in `task_steps`, link steps to goal requirements, and keep one step active. `task_steps` already enforces one active item and preserves notes/evidence (`packages/coding-agent/src/core/tasks/task-state.ts:358-400,431-488`); its tool contract now makes Plan/Route precede project mutation and forbids a second outcome state (`packages/coding-agent/src/core/tools/task-steps.ts:316-332`). Detailed plans may contain more than five checklist items—the five-item limit applies to lifecycle phases, not implementation decomposition.

Choose solo versus team execution adaptively. Long duration alone never mandates a team. Evaluate:

- risk and invariant sensitivity;
- uncertainty and missing expertise;
- urgency and available parallelism;
- reversibility and blast radius;
- test strength and verification cost;
- cognitive load and integration coupling.

Keep dependent, trivial, context-heavy, or interactive work local. Delegate separable discovery, implementation, tests, or specialist review when doing so improves speed or confidence. Require a different reviewer identity when the factors make implementation self-review insufficient. Worker profiles already support mandatory independent verification and resolve a dedicated verifier shipment (`packages/coding-agent/src/core/delegation/worker-delegation-controller.ts:710-734`).

**Exit condition:** ordered work, stable owners, dependencies, acceptance evidence, verification depth, and solo/team route are explicit before mutation.

## 4. Execute

Work the first open plan item. The root remains integration owner; a worker result is evidence, not accepted truth. Workers receive immutable authority and result contracts through the existing orchestration runtime rather than a lifecycle-specific executor (`packages/coding-agent/src/core/orchestration/contracts.ts:367-509`).

Record changed files, focused tests, rejected hypotheses, and blockers on the relevant task and goal requirement. Wait event-driven at true dependencies. Worker terminals already pass through one durable notification coordinator and one foreground handoff path; matching active-goal completions wake the parent (`packages/coding-agent/src/core/background-lane-controller.ts:174-200`; `packages/coding-agent/src/core/foreground-terminal-handoff-controller.ts:197-205,341-429`). The goal continuation decision waits on bound in-flight workers and resumes once work can advance (`packages/coding-agent/src/core/goals/goal-continuation-controller.ts:284-353`).

To continue with a different model, call `delegate` with `{"action":"handoff","agentId":"<source agent>","model":"<favorite or provider/model>"}`. The root receives a command receipt after admission and can continue other work. A running source gets a chance to report its progress. Its successor receives the original task, a bounded account of the prior attempt, and the same checkout and permissions. The source retires once the successor has accepted the work. Use `delegate status` with the source agent ID to inspect the disposition and the successor ID. An unavailable target leaves the source available. Uncommitted changes still go through the ordinary review process.

A failed implementation or review does not create a new phase. Update Contract only if the requested outcome changed; otherwise return to Plan/Route or continue Execute with the new evidence.

**Exit condition:** planned mutations are integrated, no required work is silently deferred, and evidence is ready for independent acceptance.

## 5. Prove/Deliver

Verify from narrow to broad in proportion to risk: focused reproduction and negative control, adjacent tests, type/build/static gates, then production-shaped checks when the contract requires them. Independent review must inspect the integrated result, not only worker claims or exit codes. Goal completion already distinguishes proven requirements from open work, waits for cited background tasks, and requires an explicit completion transition (`packages/coding-agent/src/core/goals/goal-continuation-controller.ts:198-237`; `packages/coding-agent/src/core/goal-loop-controller.ts:88-199`).

When checks are green and the owner requested or authorized a checkpoint, create a local commit inside Prove/Deliver. Commit is not a sixth lifecycle state. The risk classifier now admits one plain local `git commit` as a reversible scoped write, while composed shell commands, history-rewriting commits, push, reset, clean, stash, rebase, release, deploy, and publish operations stay approval-gated (`packages/coding-agent/src/core/risk-classifier.ts:220-265`; `packages/coding-agent/src/core/autonomy/gates.ts:189-219`). A commit message containing words such as “release” does not turn a local checkpoint into publication.

`git push`, tags, releases, package publication, deployment, destructive operations, credential/authentication changes, settings/authority expansion, and other external side effects remain owner-gated. Approval produces authority for the requested operation; it is not proof that the feature is correct (`packages/coding-agent/src/core/orchestration/contracts.ts:486-509`; `packages/coding-agent/src/core/orchestration/policy-compiler.ts:161-186`).

**Exit condition:** every required criterion has trusted evidence, integrated review is clean, no active work remains, authorized local checkpointing is complete, and either delivery is complete or Pi is explicitly waiting at an external authorization boundary. Any failed criterion loops to Contract, Plan/Route, or Execute.

## Long-running workers and recovery

Pi keeps up to 4,096 worker checkpoints in the active session. At 512 checkpoints it begins replacing superseded progress reports in batches. It keeps the latest progress and cumulative usage for each attempt, resume points and all checkpoints with artifact or evidence references. Later archives include the retained checkpoints. Worker transcripts and usage receipts have separate lifecycles.

If those retained records leave no room for another worker, Pi refuses the start before dispatch. Review and settle existing work before retrying. Switching models cannot free this capacity. A worker that already began executing can report failure, observed file changes and unsettled accounting without saving another progress report.

Upgrade every runtime sharing a session together. The first rotation writes an `attempt.checkpoint_rotated` event. Older runtimes that do not recognize this event may reject the session during replay or snapshot loading.

## Local test permission

When local testing is on demand, ask explicitly for the run on the current task. For example, “run the tests” grants local testing and “use Windows for tests” restricts execution to Windows. An ordinary follow-up on the same task preserves that scope. “Stop running tests” withdraws it. New tasks, other branches and restored history need their own permission. Unsupported narrow requests stay blocked. Cargo's `test --no-run` builds test executables. Launching those executables still needs permission.

Pi recognizes a limited set of direct requests and restrictions. “Only in CI” and “don’t run locally” withdraw a previous local request. Pi checks recognizable commands in local package scripts, including active npm hooks. For a workspace selected on the command line, Pi checks the script name only. Dynamically generated commands can require separate inspection.

## Worker completion handshake

A worker that is about to stop with something the host can check (task requirement ids, commands it ran, files it changed) is asked once for a report instead of being taken at its word. The host records what it saw (a receipt per command: tool, bounded credential-free command head, error state, exit code, output path; the files it changed) and sends one request: submit a report through `submit_report`, with a status for each requirement id, the checks it ran citing receipt names (`c1`, `c2`), the files it changed and what each does, what remains, what it assumed, what could regress. `submit_report` is a per-attempt tool outside the worker's granted surface (it records its arguments and ends the run through the loop's ordinary tool-batch termination, so the transcript keeps a complete call and result). A worker is never forced: a plain text answer is accepted and parsed as before (`outputFormat` `unstructured_after_request`, host verdict `unverified`), one repair request is allowed, and no request is made when the provider-turn budget leaves no room. `workerDelegation.reportHandshake: false` restores the plain text path.

The host checks a submitted report against its receipts in code and records a verdict on the claim:

- `accepted`: the stated claims match the receipts. A requirement the report marked met is covered only when a reference it cites resolves, in the host's own records, to a receipt that shows a pass or to a file the host recorded as changed (the worker's `checks` list plays no part); a cited receipt that failed contradicts the claim (`rejected`), one with no explicit exit outcome or a reference the host has no record of needs more. A requirement marked `not_applicable` needs a stated reason and, even with one, is resolved but never covered. `coveredRequirementIds` lists the covered ids, and the verdict carries `allRequirementsCovered`, true only when the task named required ids and every one is covered. A completed claim whose changed files are in scope and whose report the host accepted needs no explicit `delegate review`: the host already checked it. Blockers, inconclusive findings and any other verdict still require the parent's review. The root reads the report and samples the transcript on demand (`READ_REPORT`) only for an accepted code verdict with `allRequirementsCovered` and no pending review; a task without required ids, a waived requirement or a legacy verdict keeps the full transcript read (`READ_ALL`).
- `needs_more`: named proof is missing (a requirement with no entry or no evidence, a check with no receipt, changed files with no explanation), or a requirement is honestly reported partial or not met. When the proof is missing the worker gets one follow-up turn with the list; an honest partial or not-met report gets no follow-up (there is nothing left to prove) and reaches the root as it is.
- `rejected`: a stated claim is contradicted (a check reported passed whose receipt shows a failure, a change reported for a file the host recorded no change to). The same single follow-up applies.
- `blocked`: the worker reported a blocker. `unverified`: nothing could be checked.

Cost, measured live with one worker, one file and one command (n = 1 each, so noise-level): 5 worker requests and $0.0107 with the handshake, 6 requests and $0.0121 without; the report request replaced the worker's own read-back and self-review calls. The verdict is advice: the host never closes, cancels or retires a worker. The root receives it in `delegate status` and in `delegate list`, together with a recommended disposition derived from host facts; the terminal handoff states the task's host-computed outcome instead (an `Outcome:` line with status, blocker code, requirement coverage and assurance, and a `Next:` line with the next step and the disposition chosen from it). The dispositions: `needs_follow_up` for a missing or contradicted proof, a blocker, an unsettled finding or an unreviewed change; `idle` when the goal still has open requirements this worker's task correlation can take or other open tasks for its profile (an idle worker is reused on the exact same model and context by the next compatible `start` or `follow_up`); `retire` when nothing further needs it. The root decides. For a goal with several workers, a requirement counts as covered only when a completed claim with an accepted verdict lists it and its review is settled; that coverage becomes verified `worker` evidence the goal's completion account can cite, and a claim whose verdict is `needs_more`, `rejected` or `blocked` cannot verify a requirement. Nothing satisfies a requirement automatically: the model still calls `satisfy_requirement` with the evidence.

## Current-code audit

### Retained as authoritative

**Confirmed:** goal state, task state, delegated task runtime, worker lifecycle, foreground handoff, continuation, risk assessment, and approval compilation are live owners with focused tests. The goal/task/worker read model already links stable IDs without merging their mutation paths (`packages/coding-agent/src/core/orchestration/work-state-projection.ts:89-167`). Historical hardening of these owners is documented in [Goal/Task-Steps/Subagent Fix Cycle](goal-task-subagent-cycle-2026-07-19.md); this document links rather than restating that dated fix ledger.

### Rewired in this feature

**Confirmed:**

- one root-only lifecycle contract is always assembled, with goal/task/delegate ownership wording added only when the corresponding planning surface is available;
- goal and task tool guidance directs Contract and Plan/Route into their existing owners;
- delegation guidance makes team use adaptive rather than duration-triggered;
- plain local commits no longer hit the publication/destructive approval path;
- focused tests lock the five exact phases, root/child/tool-surface prompt gating, project-relative delivery wording, adaptive factors, and local-commit negative controls.

No lifecycle database, controller, event type, planner store, or delivery enum was added. Delivery completeness is contextual and belongs in acceptance requirements; a global enum could not determine which project surfaces are applicable after discovery.

### Deliberately not reused as delivery classification

**Confirmed:** `classifyModelRouterRoute(prompt)` and its `intent-classifier.ts` re-export remain model-cost/risk routing mechanisms. They run on prompt text before Survey and cannot safely decide project delivery depth. The orchestration event store remains the delegated execution owner; mirroring root lifecycle phases into it would duplicate goal/task state.

### Residual limits

**Confirmed limitation:** adaptive routing and the decision to request an independent reviewer are semantic decisions made by the root under the lifecycle contract. The host deterministically enforces worker authority and a profile's required verifier once selected, but it does not infer project risk after Survey or auto-spawn reviewers for solo work.

**Confirmed limitation:** automatic local checkpointing means the root invokes a plain `git commit` after green evidence. Pi does not run an ambient auto-commit daemon, because that could capture unrelated owner changes without a proven patch boundary.

**Not checked:** prompt conformance cannot prove every provider follows the lifecycle under all context-pressure conditions. Deterministic prompt-shape tests and completion gates reduce that risk; evidence-gated review remains necessary.

## Codex mechanisms considered

**External comparison, confirmed against the adjacent checkout:** Codex's Thread Store exposes one raw history append API, one metadata update API, and a preferred `LiveThread` path for active persistence (`../../external/codex/codex-rs/thread-store/README.md:3-30`). That supports Pi's one-owner-per-invariant decision; it does not justify copying Codex's storage types.

Codex review launches a one-shot subagent with an explicit review prompt, disables collaboration features inside that reviewer, and marks it as `SubAgentSource::Review` (`../../external/codex/codex-rs/core/src/tasks/review.rs:103-140`). Pi retains the same useful separation—implementation evidence is reviewed by a distinct identity when warranted—through its existing verifier shipment instead of adding a second review subsystem.

Codex approval handling is tool/operation scoped rather than a generic “commit phase”: the tool orchestrator computes an execution approval requirement, requests approval when needed, then attempts the tool under the selected sandbox (`../../external/codex/codex-rs/core/src/tools/orchestrator.rs:154-233`). Pi follows the same separation: lifecycle acceptance and execution authority remain different decisions. No Codex rollout or thread-store code is copied.

## Verification map

- Prompt lifecycle, base prompt and approval negative controls: tests removed on 2026-10-04, rebuilt by area.
- Existing goal/task/delegate behavior: the focused suites referenced by [Task steps](task-steps.md) and [Goal/Task-Steps/Subagent Fix Cycle](goal-task-subagent-cycle-2026-07-19.md).

## Documentation scope note

Covered in depth: lifecycle semantics, delivery-depth contract, ownership, current wiring, local checkpoint authorization, and the directly compared Codex mechanisms. Structurally checked: goal continuation, worker verifier admission, terminal handoff, work-state projection, and approval compilation. Not checked in depth: every provider adapter, every worker profile, UI rendering, pipeline internals, release automation, and performance under fleet load.
