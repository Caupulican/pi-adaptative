# Objective execution and session ownership

December 11, 2026

A user should be able to leave Pi working, return in a later session and tell what ran,
which result is current, what changed outside the session and what still needs a decision.
YOLO lets authorized work proceed without routine prompts. Evidence, explicit delivery limits,
worker scope and the owner's hard boundaries apply in every mode.

## How decisions compose

Each row names the code that decides a question. An adapter can translate a decision, never
promote it. All paths below are relative to [coding-agent/src](../packages/coding-agent/src/).

| Question | Authority | Where decisions meet |
| --- | --- | --- |
| Which request owns this work? | `core/goals/goal-session-controller.ts` and the goal journal | `GoalExecutionCustody` interrupts a replaced execution. Compare-and-append checks the goal revision and its read basis. Accounting can change without changing the proof under review. |
| Who may act? | `core/autonomy/execution-charter.ts`, owner policy and active grants | Model choice and execution authority are separate. The model router selects an executor. A worker may submit a candidate within its assignment. |
| What has actually run? | `core/orchestration/task-runtime.ts` owns attempts, grants, leases and checkpoints. The background tool controller owns shell task terminals. | `SessionObjectiveRuntime` reconciles the goal into a durable objective before routing. Projections describe these records and do not issue new receipts. |
| What is still unresolved? | `kernel/verification-obligations.ts` orders command receipts. `VerificationCoordinator` owns semantic findings. | The background controller bridges an unread failed check until handoff. Compaction carries already-counted history and bounded ordering evidence. The operator sees distinct commands for command failures and findings. |
| What should happen next? | `GoalSessionController` selects the loop. `ObjectiveExecutionController` owns primary routing. | System One judges the evidence it received. A worker report, tool exit or advisory judgment alone cannot settle the goal. |
| Can this goal close? | `core/goals/goal-completion-admission.ts` joins current blockers through `sessionGoalCompletionSources`. | Goal tools, objective preparation and final settlement use the same decision. `CompletionCoordinator` evaluates the objective candidate. The goal journal commits the resulting state. The owner's explicit override has its own recorded path. |
| What was delivered? | `core/objective-execution/delivery-coordinator.ts` orders effects. Git and release adapters observe the resulting state. | The charter bounds intent, the candidate fixes identity, and the live check can still stop a write. Finalization consumes receipts. An unattempted step has no receipt. |
| Who can consume a delayed result? | The initiating session, turn or editor owns its lifetime. | On replacement, cancel work where possible. Recheck identity after an asynchronous read before mutating any shared queue, UI or store. Durable results stay with their originating session. |

## Runtime choices

- In `legacy_goal`, the goal loop drives continuation. In `objective_shadow`, that loop still
  drives work and the objective controller evaluates a comparison route.
- In `objective_primary`, missing controller bindings stop the operation. The session supplies
  the objective adapter and executors. Existing goal tools use the shared admission path directly.
- With System One off, deterministic checks stay active. A configured controller retained
  after a live toggle can still list and waive its findings. Starting without a controller
  does not create one for waiver management.

## Reviewing a change

Trace a request from admission to the first durable write, then through replay and the
operator's view. Identify who can supersede it at each await. Check one schedule where the
change should take effect and one where it must be ignored. For an external effect, distinguish
refusal before dispatch, attempted but unproven delivery and a proven receipt. Never repeat a
proven step merely because a later step failed.

Record the witness, negative control and verification level in the
[interaction register](SYSTEM_INTERACTIONS.md#session-handoffs-and-delivery). The
[doctrine](doctrine.md) describes enforced behavior. The composition entries in
[contracts.json](../contracts.json) run alongside the harness journeys. They exercise real owners
with controlled inputs, and do not certify live providers, production delivery or crash recovery
outside the scenarios they cover.
