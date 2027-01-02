# Doctrine

The invariants this harness enforces on itself. Each entry names the rule and why it holds. The test
suite was removed on 2026-10-04 and is rebuilt by area, so no entry is pinned by a test until a rebuilt
test is registered in `contracts.json`. A contract test or its registration may only change in a commit that
also changes this file (`npm run check:contract-doctrine` refuses anything else), so a superseded rule
is superseded here, in words, before its test moves. The hook reads the staged manifest and staged
paths together. CI checks the destination commit of the push. Unstaged files cannot satisfy a missing
registration or change which contracts a commit must preserve.

Behavior tests, everything not listed in `contracts.json`, follow the design and may be rewritten
freely when the design changes.

The accounting and remote-leader contracts keep their existing spend and custody rules.
Their tests wait for the relevant admission, receipt or placement because disk latency varies
across runners. Continuous-chat backlog catch-up completes on the runtime's `idle` event and
fails on `failed`. The test still crosses the real view threshold and checks that one wave
admits exactly eight distinct summary requests.

**Every workspace Vitest file has an explicit execution policy.** CI runs the composition and
provider selections plus the remaining release performance suites. Other retained suites are
listed individually in `scripts/test-fixtures/local-only-vitest.json` for explicit local runs.
A local listing records an omission from CI and does not establish equivalent journey coverage.
New files must join a CI selection or be explicitly listed. Duplicate entries, missing files,
overlaps and undisclosed omissions fail the inventory check. The repaired bundled-skill,
clipboard, goal evidence, host publication, quota, calibration, profile graph, cancellation and
worker resource suites run with the composition selection so their repairs remain exercised.
Enforced by: scripts/test-inventory.test.mjs; contracts.json

## Turn economics

**Every provider request is a byte-append of the previous one.** Host transients (memory evidence,
goal context, skill context, the failure ledger, the alias legend) are durable records appended
once per change, never rebuilt at the tail; the only rewrites are context-GC packs and compaction
summaries the harness makes on purpose. Why: the provider prefills against the longest
byte-identical prefix, and a rewrite anywhere re-prefills everything after it; measured on real
sessions, losing this took cache reuse from 0.97 to 0.11. The ordinary workload
requires reuse p50 at or above 0.98 and no more rewrites than grid crossings of the context-GC
boundary plus one. The large-output workload cannot use that ratio as a correctness gate because
newly appended tool bytes are legitimately uncached; it instead requires every append to retain
the complete previous byte prefix, and every rewrite to be exactly a bounded GC pack or a requested
self-compaction checkpoint, with no packed-to-original flip. The gate's cache report still prices
rewrites: bytes the provider could not serve from its prefix cache, overall and on rewrites, each
rewrite's depth before the previous request's end, and packed stubs replaced by their original,
because a rewrite 30 messages deep and one 300 messages deep are not the same cost.
Enforced by: packages/coding-agent/src/core/context/cache-custody.ts; packages/coding-agent/src/core/orchestration/request-snapshot-fingerprints.ts; packages/coding-agent/test/cache-trace.test.ts; packages/coding-agent/test/request-snapshot-fingerprints.test.ts

**Sent bytes are never rewritten.** Deduplication and erasure act only on history the provider has
not seen (`sentPrefixCount`); host records are opaque to path aliasing so their bytes are the same
on the request that introduces them and every request after. When a tool call consumes a harness
notice, follow-up requests in that submission retain the marker and body beside the admitted owner.
This placement creates no new delivery or consumption record. It ends when that owner leaves the
request window or the submission ends.
Enforced by: packages/coding-agent/src/core/context/path-alias-table.ts; packages/coding-agent/src/core/context/prefix-stability.ts; packages/coding-agent/src/core/parent-input-projection.ts; packages/coding-agent/test/context-gc-policy-snapshot.test.ts; packages/coding-agent/test/parent-note-request-loop.test.ts

**Planner records preserve an isolated request's history.** Commit a data-only snapshot of each new
record to the isolated history. Keep the original for public events and persistence. An ordinary
append or replay must not rescan the accepted prefix. Mutable rows cannot certify reuse.
Enforced by: packages/coding-agent/src/kernel/transient-records.ts; packages/coding-agent/test/provider-request-budget-work.test.ts

**Legacy path aliases need visible evidence.** Check a summary slice or a continuation of a sent
prefix against the admitted history once. A visible path outside the slice can support its alias.
A withheld parent note or an excluded local shell command cannot. Do not rewrite the saved history.
When the legend and stored table name the same unresolved path in the same directory, check each
new text once for both. The pipeline opens a session's alias index under its context-store lease.
An existing directory without a matching ownership manifest is not a session store. With aliasing
turned off, sanitize retained legends without creating the index.
Enforced by: packages/coding-agent/src/kernel/messages.ts; packages/coding-agent/src/core/models/compaction-support.ts; packages/coding-agent/src/core/context-pipeline.ts; packages/coding-agent/src/utils/work-directory.ts; packages/coding-agent/test/active-work-proactivity.test.ts

**Query visibility preserves prefix custody and reports its signed cost.** A relevance verdict is
scoped to the exact query and bounded evidence revision it judged. An unsent stale result may become
hidden, short, long or full; an already-sent raw result stays byte-identical; and evidence context GC
already packed returns only as a request-tail projection. A bounded tail projection advertises a
GC retrieval key only after the original is readable; until then it fails open to the full evidence.
Missing judgments also fail open, and a changed verdict invalidates the request plan before send.
The context dashboard subtracts only in-place reductions, adds tail-projection tokens, and counts an
advisory eviction only when high-confidence irrelevant evidence was actually hidden.
Enforced by: packages/coding-agent/src/core/context/context-prompt-enforcement.ts; packages/coding-agent/test/context-gc-policy-snapshot.test.ts

**A host record carries only what changed, and the sent prefix survives a new prompt.** Append
once per change was not enough: measured on the owner's 0.97.25 sessions the alias legend was
re-persisted as its whole cumulative table on every change (91 copies, 2.7 times all tool output),
the goal context changed every request because it embedded running counters, and the failure
ledger was re-appended in full whenever ordinary growth displaced it from the tail. The rule is now:
the legend rides as a cumulative delta (only lines no legend record in the history carries, no
superseding note, never packed); the goal context is byte-identical while the goal is unchanged
(budget as a 10 percent bucket, no counters); a trailing kind displaced without a content change
reclaims the tail with a one-line pointer, and the full record returns only when its content
changes. The sent-prefix mark is carried across runs, so a user, reflection or continuation turn
appends to the cached prefix instead of letting context GC repack the whole previous run (the
measured prompt halving and head miss). A sent message is part of the provider's cache, so context
GC rewrites below the mark only as a priced cache break: at a grid crossing of its quantized recent
boundary, every packable message below the mark (what aged out, plus deep supersessions such as an
older read of a re-read file) is offered as one batch, and it packs only when the tokens it saves at
the cache-read price over the remaining requests (the fewer of the requests left before the compaction
trigger and the median further requests recorded lineages of this length went on to make, learned from
the decision ledger; the lineage's own elapsed requests when none that long has ended) cover
at least 150% of the positive re-prefill cost and save at least $0.01 net, on the executing model's
catalog prices. A leading continuous-chat frame counts toward capacity, while turn growth is
estimated from turn messages alone. The re-prefill price includes the frame when the request has no
proof that the same frame is already present on its provider lane.
Workers price at most 12 remaining requests. A superseded host record below the sent mark must
save at least 2,000 characters and meet the configured minimum savings before it can move the
batch's earliest index. A grid crossing requires a nonzero recent window and an effective stride
greater than one. Every verdict is recorded as a `gc_pack` cache decision. Without established
positive re-prefill cost the sent prefix stays as sent. A declined batch stays as sent and is
offered again, larger, at the next crossing; a message packed once
stays packed while frozen (already-accepted packed bytes remain compacted across context-store retention
epoch bumps while `retrievalAvailable` refreshes from current store availability). Rewrites therefore happen at most once per stride, never per turn and never
because a run started; the long-session gate counts them against the number of crossings instead of a
flat append share. Compaction summarizes the packed projection, and a deterministic checkpoint is
recorded as `fallback` with its cause, never `success`. If an auxiliary summarizer cannot resolve
auth or readiness, the compaction loop tries the session tier once. If that tier was already
selected or also fails, the next step is a deterministic checkpoint.
Enforced by: packages/coding-agent/src/core/context/context-gc.ts; packages/coding-agent/src/core/memory/continuous-chat-projection.ts; packages/coding-agent/test/context-gc-policy-snapshot.test.ts; packages/coding-agent/test/continuous-chat-provider-history.test.ts; packages/coding-agent/test/compaction-sent-context.test.ts; packages/coding-agent/test/deterministic-compaction.test.ts

**Local mesh admission belongs to the broker.** A persisted address never attests to a peer.
Native Windows sessions prove shared private state before exchanging frames. Concurrent first
sessions serialize private initialization and an inherited config cannot enable broadcast until
confirmed. Windows verifies every allow rule against the process token's security identifier.
Existing private paths are verified without changing their permissions. Workers stay outside the mesh.
Enforced by: packages/coding-agent/test/chat-state.test.ts; packages/coding-agent/test/chat-transport.test.ts; packages/coding-agent/test/virtual-windows-acl.test.ts; packages/coding-agent/test/windows-user-acl.test.ts

**Transport records stay with their owners.** Late RPC replies cannot become agent events or
settle a restarted process. Displaying recent machine chat can include a complete final record
without a newline. Receipt recovery uses committed lines. PID-only cleanup requires reliable
parent evidence.
Enforced by: packages/coding-agent/test/machine-chat-log.test.ts; packages/coding-agent/test/rpc-client-turns.test.ts; packages/coding-agent/test/process-termination-protection.test.ts

**Owner evidence remains scoped.** A manual learning request may index correction kinds,
counts and timestamps for the selected transcript only. A candidate cannot authorize a
change. Follow-up deduplication respects owner edits throughout the session file.
Enforced by: packages/coding-agent/test/lesson-candidates.test.ts; packages/coding-agent/test/owner-follow-up-history.test.ts

**Each run uses its own settings and messages.** Changes to provider hooks apply to the
next run. An isolated peer request captures its input before callbacks can change it. The peer
has a separate, tool-free conversation even on the lead model. Only an explicitly stronger
review needs a distinct model and a higher effort. A saved session reuses the reviewer's bounded
history within the same checkout, host home and provider binding. A root consultation uses only
bounded, redacted material from the active request, stays on the lead provider, API and endpoint
and yields advisory plan feedback. Its receipt follows the selected branch, request and observations.
Consulting cannot certify delivery or settle earlier findings. A plan review that needs source
must include the proposal, verbatim code and caller excerpts as evidence. Discovery and the
start of a shortened insufficient-evidence response explain how to provide them.
The lead's resolution flag follows
the receiving lane's outstanding delivery findings, including on replay. Only the current snapshot can
ground a finding. The requesting branch owns the paid report until disposition, independently
of reviewer history rotation. Declared changes in multiple checkouts need separate reviews,
including when the session starts in their common parent directory. Review scope excludes native system directories and shared roots on every host, including paths reached through aliases.
An open delivery finding stays with its checkout across edits and objectives. A later review
cannot clear it. The lead uses the report's public `reviewId` to recover a saved result or
record an explicit decision, which remains distinct from receipt-based validation. An ordinary
request can spend one existing continuation on its pending reports. If they remain open, the
request stays unverified. A fulfilled request remains in the ledger and leaves active work
and recovery. A different request cannot inherit its continuation. An ordinary
stop review takes the newest contiguous set of complete call and result pairs that fit the
evidence budget. A long call may fit even when a short preview would truncate it. The first
gap ends the evidence window so a newer contradiction cannot be skipped. Citations must
match the result itself, and acknowledging a finding supplies no proof that it was fixed.
An explicit fallback remains part of the request when its trigger occurs. Respect its
original permissions. Review earlier answers from the same request even after an interrupted
turn. Keep the newest whole replies that fit after redaction. A cleanup reply cannot hide a
skipped fallback or erase a later recovery.
Enforced by: packages/coding-agent/test/agent-loop-abort-listener.test.ts; packages/coding-agent/test/peer-review.test.ts; packages/coding-agent/test/peer-consultation.test.ts; packages/coding-agent/test/peer-session-store.test.ts; packages/coding-agent/test/ordinary-work-stop.test.ts; packages/coding-agent/test/unsettled-ladder-budget.test.ts

**A chat import accounts for the sessions it actually handled.** Save the session IDs
before publishing the migration marker. After validation, persist the listing cutoff and any
timestamp ties before writing a note. Recovery keeps later arrivals as messages across a restart.
The legacy transcript summary hierarchy has been retired in favor of ICM continuous chat, so `packages/coding-agent/test/transcript-summary-backups.test.ts` is removed from `contracts.json`.
Enforced by: packages/coding-agent/test/continuous-chat-handoff-authority.test.ts

**Publish a complete snapshot before switching authority.** Windows migration checkpoints
and closes the database, stages a durable copy, and rechecks the source before each rename.
Publish the authority marker last. Edits must also recheck their original target on retry.
A worker handoff opens a foreground turn. Only a compaction task requests a summary line.
Enforced by: packages/coding-agent/test/continuous-chat-scheduler-win32-ebusy.test.ts; packages/coding-agent/test/crash-durability-and-ci-dedupe.test.ts; packages/coding-agent/test/continuous-chat-provider-history.test.ts

**Continuous-chat extensions preserve delivered skill records and prior arrivals.** A discovered
skill has a stable record identity and rides in the turn body. A fresh frame can replay the
exact unchanged journal record after the turn opens without adding another journal row. Replay
uses an immutable snapshot tied to the original record's revision. An accepted
extension carries its prior headers forward and appends only changes or clears. An unexplained
disappearance or authority change requires a fresh frame. Optional history can leave an
active turn at a measured token or message limit. Record the limit and size on acceptance.
Only a preserved active tail and a change inside that lane's rebuilt frame can explain the
resulting cache break. Rejected and superseded requests earn no such authorization.
A single proactive input at the tail can extend an accepted frame when its original input and
wake manifest match the delivered rows. Reuse beyond the wake also requires a live settlement
for that exact answer on the same branch. A restricted window or a mixed batch rebuilds the frame.
An empty error or abort can retain it only with the same provider and
terminal identity and either its exact durable terminal or the accepted input endpoint.
A prior request-only suffix, a partial reply, or a tool call disqualifies empty-failure recovery. Goal triggers and tool-failure directives preserve frozen rows.
Enforced by: packages/coding-agent/test/continuous-chat-provider-history.test.ts; packages/coding-agent/test/skill-header-discovery.test.ts; packages/coding-agent/src/core/goals/compact-goal-context.ts; packages/coding-agent/src/kernel/tool-failure-memory.ts

**Tool discovery follows the provider's declaration contract.** Native search defers schemas on
the provider. With foreground harness search, a native function caller receives declarations
when tools are activated. Cache custody sanctions a proven append of activated declarations on
the same granted surface and history. A text tool protocol loads deferred definitions from
search results without changing its primer. Workers with a harness catalog of at most three
deferred tools keep their granted declarations eager and omit the synthetic search tool.
Tool hints stay fixed for the selected model, even when it has no evidence. A model switch
refreshes them. Current access and the hint switch can still hide them.
A same-lane compaction reads tool activations from the live transcript even when its summarized
messages are pruned. The checkpoint carries ordered activations from the replaced history across
resume. Current grants decide which declarations it can send. A summarizer reuses a sent prefix
only while the live instructions and tool declarations match. A Codex Responses model with
`supportsToolSearch: false` uses harness search when the tool set qualifies for deferred disclosure.
Enforced by: packages/coding-agent/test/tool-selection-observation.test.ts; packages/coding-agent/test/request-snapshot-fingerprints.test.ts; packages/coding-agent/test/worker-conversation-cache-retention.test.ts; packages/coding-agent/test/compaction-sent-context.test.ts

**Worker cache routing is shared independently of transcript ownership.** Sibling workers share
a cache routing key only for the same parent, model, static system prompt and ordered tool surface.
Cache-affinity headers use the shared routing key. Codex keeps continuation state keyed
by the worker's own transport identity. Model guidance is snapshotted for the parent
session. Task instructions, admitted resources and scoped guidance ride with the worker's task
message. A lean or minimal capability budget also bounds admitted task context. Existing attempts without that task-context record retain their
guidance in the system prompt. A reusable or tool-enabled worker whose opening prefix exceeds
4,096 estimated tokens requests extended retention when the provider supports it.
Enforced by: packages/coding-agent/src/core/delegation/worker-system-prompt.ts; packages/coding-agent/test/worker-conversation-cache-retention.test.ts

**A worker retry keeps the original request evidence.** Replay preserves typed authority and
path-alias records through planning, including on a cold read. Only the provider request can
shorten identical task guidance with a visible anchor or the adjacent delivery of the same native
dispatch. The provider sees the task body once and the adjacent control retains its delivery ID.
Changed grants, peer messages and missing anchors require the original text. Transcript count
and byte limits apply per page. Review must follow matching boundaries through all pages in
order, with the earlier evidence fully reviewed.
Successful native file operations can supply path receipts. Shell effects still require proof.
A worker can cite an earlier command after its live receipt window rotates. Recover the
citation from host records in the same attempt and reject missing or conflicting evidence.
Merge direct results and saved observations in transcript order before selecting the latest
outcome. A discarded report cannot reserve space in the recovered command history.
Enforced by: packages/coding-agent/test/worker-command-claim-receipts.test.ts; packages/coding-agent/test/worker-mutation-review.test.ts; packages/coding-agent/test/worker-task-provider-projection.test.ts; packages/coding-agent/test/worker-transcript-projection.test.ts; packages/coding-agent/test/worker-terminal-handoff-guidance.test.ts; packages/coding-agent/test/foreground-history-work.test.ts

**Cache reporting includes expected rebuilds.** Session reports count retained decisions for the
session and its workers. These counts alone cannot establish a cache miss or a dollar amount.
Enforced by: packages/coding-agent/test/cache-expiry-policy.test.ts; packages/coding-agent/test/cost-unresolved-display.test.ts

**Code Mode output stays recoverable.** Only successful discovery or shell-only results with
complete receipts can enter stale-output cleanup. Keep recent, failed, mixed and uncertain
results in full. The request must have retrieval access and a saved original before replacing
an eligible result. Stage at most one stride of originals at a time. A failed write gets one
later retry before waiting for the storage lease to change. Each change to an already sent
prefix still needs the ordinary batch pricing decision, using the same rates as usage accounting.
Enforced by: packages/coding-agent/test/context-gc-policy-snapshot.test.ts; packages/coding-agent/test/idle-compaction.test.ts

**A cache break passes the custody gate, or it is a defect.** Every foreground and worker request is
classified against its lane's previous one: an append, the lane's first request, a break the gate
sanctioned for that request, or an unsanctioned break at a kind and index. Sanctioned breaks are the
ones the harness makes on purpose: a priced context-GC batch, a compaction, a side trip's own small
brief, a safety removal the loop declares (the runaway-stop closing request withholding every tool),
and a surface change applied at a cold moment. Both kinds are recorded as `cache_break` decisions in
the decision ledger; an unsanctioned one names the defect. A surface change that is not mandatory
waits for a cold moment (the turn's lane and the talker's lane have no warm cache, or a compaction
rewrote the history): an extension's system prompt (unless it returns `systemPromptUrgency: "now"`)
and the prompt's date, which is pinned per session and advances only then. Reasoning is surface too:
a lane keeps the level it last sent against a host adjustment (host-turn and bookkeeping lowering)
while its cache is warm; the owner's own level, a return to it, and the owner's cost ceiling always
pass. Why: measured on the owner's sessions a reasoning-only change made a cold cache five times as
likely (47% against a 9% baseline).
Both foreground and worker lanes use the same learned compaction costs. Each supplies its own
history and request overhead. Idle work owns one wake or one admitted job. Cancelling a job
keeps its runtime reader until cleanup finishes. A prepared summary can be applied only to
the branch, model, endpoint, prefix epoch, scope and settings it describes. A missing epoch
invalidates a saved preparation. A preview cannot replace a committed request. Only that request's
usable response can publish a priced rewrite, using the durable row count captured at dispatch.
Late replies, errors, cancellations and branch changes leave its replacement alone.
A provider reading supplies an absolute
context budget only for its matching checkpoint, timestamp and token count. New measured
cache evidence refreshes estimates on its provider while keeping account and wire policies
separate. An unfinished history counts through its last request, including a tied ending.
Enforced by: packages/coding-agent/src/core/context/cache-custody.ts; packages/coding-agent/src/core/context/cache-lane-guard.ts; packages/coding-agent/src/core/session-cache-controller.ts; packages/coding-agent/test/foreground-history-work.test.ts; packages/coding-agent/test/harness-long-run-stalls.test.ts; packages/coding-agent/test/idle-compaction.test.ts; packages/coding-agent/test/context-audit-history.test.ts; packages/coding-agent/test/cache-expiry-policy.test.ts

**Each daily charge has one source.** Collect the live session once. Verify archived sources,
select the reporting window and match live receipts within one database snapshot. A replacement
projection can supersede a stored charge. Only the exact receipt set of a complete source earns a
certification. An old certification or a new receipt requires reconciliation against session history.
An abort before dispatch releases its reservation only after durable settlement. After
dispatch, initial zero counters cannot establish usage. Keep the request recoverable until
its receipt arrives. An unmeasured subscription request can free its dispatch slot while
unknown metered spend continues to block further spending.
A pending or quarantined journal invalidates even a cached certification. Check journal
timestamps across day boundaries and keep backfilling unaffected sessions. Shutdown drains
the final transcript revision before certifying the projection, even after disposal begins.
An unavailable index leaves the file-based calculation usable.
Enforced by: packages/coding-agent/test/continuous-chat-summary-abort.test.ts; packages/coding-agent/test/cost-pricing-completeness.test.ts; packages/coding-agent/test/session-accounting-history.test.ts; packages/coding-agent/test/session-shutdown.test.ts

**A live knowledge replacement authorizes only its own proved wire interval.** The request planner
marks the exact final provider-message range occupied by request-only projections. A replacement may
be classified as mandatory only when exact system, tool, reasoning and every previously sent
non-projection message still agree, with ordinary history append allowed. Missing, malformed or
incomplete proof never grants an exception. The actual prefix remains broken in cache observations;
authorization changes its custody classification, never the measured cache fact. Current knowledge
is still replaced immediately and never committed to durable conversation history.
Enforced by: packages/coding-agent/src/kernel/provider-request-planner.ts; packages/coding-agent/src/core/orchestration/request-snapshot-fingerprints.ts; packages/coding-agent/src/core/context/cache-custody.ts; packages/coding-agent/test/request-snapshot-fingerprints.test.ts

**Accepted knowledge stays current through the final dispatch handoff.** A nonconsumptive predicate
survives plan commit and asynchronous snapshot, redaction and admission work. A present predicate
must synchronously return true; stale or malformed proof yields a normal terminal refusal before
physical accounting begins. Consumable reflection and brief validators remain precommit checks.
Enforced by: packages/coding-agent/src/kernel/provider-request-planner.ts (isContextPlanDispatchCurrent); packages/coding-agent/test/request-dispatch-freshness.test.ts; packages/coding-agent/test/request-dispatch-lifecycle.test.ts

**History catch-up has a separate limit within the current turn.** A turn or explicit recovery
retry replaces the previous allowance with at most eight physical summary requests. Only one
can cover entirely older work. A replay can open initial recovery once. Chunks, idle time,
completed jobs and hold wakeups cannot refill it. Retries and corrections count at dispatch.
An undispatched reservation returns only to its original allowance. Tool-only subtrees can
merge locally from typed evidence while zoom retains the original records. A completed import
can leave a model summary deferred. Opening an empty session cannot fund that summary.
Local catch-up inspects at most 16 candidates per writer lock. When fresh work has
priority, recheck that work after each deferral.
Enforced by: packages/coding-agent/src/core/memory/continuous-chat-summary-demand.ts; packages/coding-agent/test/continuous-chat-accounting-circuit.test.ts; packages/coding-agent/test/continuous-chat-reduced-output.test.ts; packages/coding-agent/test/continuous-chat-spend-durable.test.ts

**Summary accounting admission survives the process that dispatched it.** The shared spend owner
records a fenced physical claim before transport, rechecks the daily limit under that same lock, and
atomically records available measured cost before releasing the claim. Each exact session and model
identity has one physical request at a time. A proven-dead reservation is cancelled as undispatched
before cooldown. A live local reservation or request blocks competing summaries silently. Its
completion wakes dispatch immediately, and a pending settlement or unrecovered receipt still
requires a warning. An attempted request without recoverable usage remains globally held
unless its physical admission proves subscription billing. Keep those pending receipts
inspectable and pause at capacity. Preserve the v3 spend format. Under the same lock,
record the subscription token and session identity digest before marking the request in
flight. Missing or mismatched evidence grants no exemption. Foreign or uncertain ownership
also fences new spending. Known receipts across all keys replay before the
shared cap decision. Semantic receipt retention and the meter token remain pinned until canonical
persistence and exact-token spend acknowledgement both succeed. Holds survive day rollover, and
unreadable state refuses new paid work. Models require declared prices, including explicit zeros;
recovery requires explicit price proof. Measured cost from an unhealthy or late response still
counts once on its physical observation's UTC day; expired-day measured amounts remain archived.
Enforced by: packages/coding-agent/src/core/memory/continuous-chat-spend.ts; packages/coding-agent/src/core/memory/continuous-chat-runtime.ts; packages/coding-agent/src/core/cost/semantic-usage-journal.ts; packages/coding-agent/test/continuous-chat-restart-cost-witness.test.ts; packages/coding-agent/test/continuous-chat-spend-durable.test.ts; packages/coding-agent/test/semantic-summary-recovery-races.test.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-1-summary-accounting.ts

**Summary retries count failed dispositions, not cancelled claims.** Claiming reserves one attempt;
release or interrupted-claim recovery refunds that reservation exactly once under its claim fence.
Only failure consumes the retry budget. A configuration-only hold requires a concrete nonblank
identity matching the current configuration; absent or mismatched identities use ordinary backoff.
Enforced by: packages/coding-agent/src/core/memory/continuous-chat-scheduler.ts; packages/coding-agent/test/continuous-chat-scheduler-retry-budget.test.ts

**A worker's context allowance excludes only its own in-flight token reservation.** Settled usage
and sibling reservations still reduce next-request headroom. Aggregate unreserved capacity and
actual pooled admission count every reservation; fitting context cannot grant extra spending room.
Enforced by: packages/coding-agent/src/core/delegation/worker-tree-budget-coordinator.ts; packages/coding-agent/src/core/orchestration/capability-gateway.ts; packages/coding-agent/test/worker-knowledge-budget-currency.test.ts

**Every owner message reaches the selected root model.** Greetings, substantive requests and
toolkit names enter the root's full conversation with its tool surface. The host does not pre-route
them to a cheap tier or run a toolkit script before the root decides. Internal turns stay on that
root; `/model` or a hard provider failure can move it. The root may delegate bounded work under
worker authority, and a worker reads a brief instead of silently becoming the owner-facing model.
A selected local root boots its managed runtime or fails visibly; it is not silently replaced by a
configured cloud tier. An explicitly routed local model may use the configured tier fallback when
its runtime is unavailable. Why: automatic foreground model swaps re-send the conversation and
override the owner's selected root.
Enforced by: prose only

**A discretionary retrieve fan-out is priced as the execution it will actually launch.** The root
pays its learned request count against its warm prefix. The worker alternative freezes one question
list for both the decision and execution, then prices every independent worker's fixed prefix, actual
brief, repeated cache reads, and generated bounded report; the combined bounded evidence is charged
once when it returns to the root. Missing prices, learned request counts, worker-prefix evidence, or
a valid fan-out count keep work on the root. Capability-required workers and failure recovery remain
constraints, not cost-vetoed choices.
Enforced by: prose only

**Every agent runs the conversation mechanics; only the head orchestrates.** A worker plans each
request with root's own request-context controller (context GC on its own lane, path aliases, the
authority context), pays its early compaction and GC rewrites by root's prices on its own cache facts,
summarizes on its own warm lane, records its cache observations, tool choices and compaction outcomes
into the same stores root learns from, and shares root's tool mechanics (output reduction, shell,
encodings, artifact packing; never credential injection). What stays with the head is command:
model routing, System One intake and report acceptance, spawning, goals, reflection and
self-adaptation, memory writes, extensions and the owner surface. A worker prices on its own lane's
inputs, never on root's. A routed worker whose account runs out of quota moves to its next routing
candidate on retry (its contract's ordered-fallback policy), and the attempt records the model it ran on.
Enforced by: prose only

**Per-request host work is bounded.** Every request-time scan resumes from the history prefix it
already covered; the profiler's last decile of pre-request time may not exceed twice its first.
Path aliasing resumes from the message contents it already scanned (fingerprints persisted in
`path_alias_scanned`), not from a timestamp mark: a mark skipped a message stamped in the same
millisecond, a replaced message, and an older unscanned message reached by a branch switch or
restart. A message sent while minting is paused is not marked scanned.
Enforced by: prose only

**A profile measures executed work, not skipped or failed synthetic actions.** Valid scripted
actions must execute with zero tool errors and the exact expected foreground action count. Each
configured delegation must perform its assigned read, return a valid claim, be accepted, and reach
the succeeded state. Summary requests use their own response path; consuming foreground or worker
responses during compaction would silently remove work from the measurement. This strengthens the
workload evidence without changing the cache or latency thresholds. Synthetic runs do not prove
real-provider behavior or indefinite memory boundedness.
Enforced by: prose only

**Every request carries an output cap.** `maxOutputTokens` narrows the model's registry limit, the
capability tier narrows it further, a goal budget further still; nothing widens a model's limit, and
provider adapters clamp `max_tokens` to `model.maxTokens` (defaulting to `model.maxTokens` under
reasoning on Command Code's simple stream only when the caller omitted `maxTokens`).
Why: one full-class model streamed a single sentence for twenty-three minutes against a 500,000
token limit.
Enforced by: packages/coding-agent/src/core/provider-request-runtime-controller.ts (installedAdmission narrows maxTokens to maxOutputTokens, goalMaxTokens and model.maxTokens); packages/ai/src/providers/command-code-request.ts (outputCap clamps max_tokens to model.maxTokens; other adapters are prose only)

**A turn the host starts for itself runs one rung cheaper, and the live row says where the time
went.** The request that answers a host-delivered completion (`background-tool-completion`,
`background-worker-completion` - recognized on the durable agent messages, never on the wire
context, where `convertToLlm` has already flattened every custom message into a `user` one) is
requested one thinking rung below the session level, floored at `low`, never above the session
level and never raising effort; `reasoning.hostTurnThinking` sets an explicit level (clamped to the
session level) or `"inherit"` to switch the policy off, and the session's own level never moves.
Its expected work is bookkeeping: read the delivered result, cite it, continue. The same policy
covers the model's own bookkeeping: the request that answers ONLY `goal` / `task_steps` results (the
assistant message called nothing else) runs at `low`, clamped to the session level
(`reasoning.bookkeepingThinking`: a level, or `"inherit"` to switch it off); a message that mixed a
`task_steps` update with real work is real work, and the request after the next real tool result is
back at the session level. Separately, the
interactive live row marks the turn's first token - the same `isFirstTokenEvent` predicate that
stamps `AssistantMessage.firstTokenAt` and splits the model perf profile - and shows
`(9s, no token yet)` then `(23s, first 9s)` once the wait passes three seconds, so a fast provider
renders exactly the elapsed figure it always did. Why: on a slow-first-token provider the first
token is p50 11.5 s, about 40 % of a turn's active time, and the operator could not tell "waiting
for the provider" from "generating" while paying full reasoning effort for a turn that only had to
quote a finished result.
Enforced by: prose only

**The agent sees its context gauge and hands itself off at a clean checkpoint.** The root reads
its usage and three lines through `self_compact` without a note and `context_audit`. Notice, warning
and forced thresholds are fractions of the hard trigger. A lower early trigger does not reduce
them again. Round fractional token counts down and preserve exact whole-token boundaries.
Guidance is a transient host record whose text is stable per
level (a configured prompt renders once per crossing), so it is appended once per level and never
churns the cached prefix; the cleared marker is sent only when a guidance record exists. A note is
admitted only at or above notice, or after the owner asked (`/self-compact-now`) and before the
agent finishes its next reply, and only when
there is history to compact; it is kept byte for byte. Siblings of an admissible note in the same
batch are refused before any runs, in either order; an ordinary parallel batch is untouched. At
forced every other tool is refused only while there is history to compact, so nothing strands the
agent. The handoff runs through the host's own compaction (`AgentSession.compact`: summary model,
retry ladder, deterministic fallback, cache and pricing unchanged) after every foreground run the
owner did not interrupt; a compaction tagged with the note's id carries it, the exact note comes
back as the next message and the agent continues without a user turn. State is derived only from
branch entries, so restart, rebind and branch switch rebuild it, in interactive, print and RPC
modes alike (print mode finishes a handoff before its first prompt and before it prints); an answered or owner-aborted
handoff never replays, a transport failure after delivery continues without re-sending the note,
failed or cancelled compactions retry within three attempts, and a compaction that does not carry
the note ends the handoff instead of looping. Host early, idle and hard compaction are never
cancelled. `self_compact` is root-only: worker compaction is inline in the worker's request planning
with no idle checkpoint, so the tool is in the worker forbidden set rather than silently inert.
Its projected schema has a separate 140-token allowance (aggregate 5,953 = 5,813 + 140 self_compact).
Enforced by: packages/coding-agent/test/self-compaction.test.ts, packages/coding-agent/src/core/compaction/self-compaction-controller.ts (only: gateToolCall refuses note siblings and, at forced, other tools); packages/coding-agent/src/core/execution/worker-tool-ceiling.ts (isWorkerProcessToolAllowed denies self_compact)

**Automatic compaction learns from repeated output limits within a live session.** Two length
stops on the same automatic route, each recovered by a session-model summary, select the working
retry settings first for comparable histories. Smaller histories can try the cheaper model again.
Explicit selections, extension summaries and deterministic fallbacks cannot teach this shortcut.
The ordinary harness journeys exercise selection and retry together using offline model responses.
Enforced by: packages/coding-agent/src/core/compaction/compaction-route-memory.ts, packages/coding-agent/test/deterministic-compaction.test.ts

**Opening an empty chat alone does not authorize model backfill.** Local history maintenance
continues. Current conversation activity, new imports, turn preparation, summary retries and
required projection rebuilds can activate the budgeted queue. Replaying already stored messages
from an unrelated prior conversation leaves it idle. Unresolved charges keep their accounting holds.
At session close, keep already admitted history requests counted while they settle for up
to 2.5 seconds (plus a 1.5 second post-abort drain cap inside the 5 second memory shutdown
budget). Start no new summary or correction.
If cleanup outlasts the budget, keep its provider slots until memory actually shuts down.
Reload and lease loss still cancel immediately. Missing usage stays unknown until an exact
receipt arrives. A later attempt at the same node cannot settle a different request.
Exercise both startup and recovery through the history store, scheduler and accounting adapter.
(2026-12-19 WS1–WS10 invariants updated: compaction summarization clamps `model.reasoning` and
adds output headroom instead of defaulting `off` to the model's `defaultThinkingLevel`; idle
preparation skips cold non-shared lanes, filters floating-point dust, and cancels stale
in-flight preparations before foreground waits; Responses reasoning summary deltas stream past
delimiter prefixes; evidence retention runs lazily after compaction admission, scopes past the
last whole-path compaction boundary, caps concurrency at 4, and marks self-settled middle bands
non-uncertain; `verification-obligations` uses v3 compact deltas with 256-char truncated previews
and `peer-review-journal` uses v2 single-review deltas; `active_skill_context:*` participates in
ICM prefix retention with exact refusal codes; `gc_pack` calibrates rewritten tokens, guards thin
Kaplan-Meier tails, and gates unmetered mid-turn rewrites below 65% of trigger; `tools.peer`
enforces hard request timeouts, optional bounded `waitMs` detach/join, and optional
`planThinkingLevel`; `AccountWindows` bounds epoch timestamps and decays stale `ssthresh` after
30m keeping `lastDecreaseAt`; `continuous-chat-spend` prunes clean expired holds on rollover and
allows 4 unmetered summary slots while keeping 1 metered slot; `SessionAccountingHistory` skips
non-`system_one_tool` `semantic_usage`, debounces retries, and deduplicates `group.evidence`;
`SteeringCertificateStore` keeps ephemeral `JEV-WORKER-SUPERVISION` entries in memory;
`CodeDuplicateReviewer` updates live postings incrementally scoped to the file's repo root;
`HostStateStore` caches stat-validated reads, prunes folded legacy host IDs, and flushes async;
managed releases launch directly without boot-time staging while `PI_UNSUPERVISED` separates
in-process CPU profiling from supervised startup benchmarks; `process-matrix` applies a 24h TTL
to dead `parent_lost` resumable workers; `pi-chat` prunes `.key` files past 30 days on creation;
`scripts/check-file-size.mjs` enforces the 1,200-line per-file cap and shrink-only oversized-file baseline in `scripts/file-size-ratchet.json`, retiring the aggregate `totalLimit` in favor of the shrink-only structural `implementation` clone ratchet in `scripts/implementation-clone-ratchet.json`.)
Enforced by: packages/coding-agent/src/core/memory/continuous-chat-runtime.ts, packages/coding-agent/test/continuous-chat-accounting-circuit.test.ts, packages/coding-agent/test/session-shutdown.test.ts

## Tool surfaces

**A slip the harness can absorb normalizes; only real ambiguity refuses, and the refusal names the
rule.** Refusals per hundred assistant turns are the measure (`scripts/refusal-census.mjs`); the
ceiling on the frontier tier is one. Catalog `grep`/`find`/`ls`/`repo_read` requested for a worker
whose parent surface has `bash` are lent natively (read authority, never `bash` in their place); a
sibling such as `write` that is not on the parent surface still refuses and names the rule. A
delegate spelling with exactly one reading is absorbed and reported — `task` on `follow_up`/`send`
is the message, `agentId` on `status`/`review` is that agent's latest lane, `message` on
`interrupt` is the reason the halted worker is told (never a queued message), `retire` with undelivered control messages lists them
and takes `force: true` — while a plural on a singular action or two selectors still refuse. An
invented `sN-<slug>` or `sN-<uuid>` task-step selector names the one step carrying that number; a
trailing numeric fragment (`s1-2`) still refuses. When an exact `step-N` is absent and not archived, an
ordinal position selector resolves to the open step at that 1-based index.
Enforced by: prose only

**A cited command matches its producing call on what was executed, and a miss says what to cite.**
Tool evidence compares the citation and the call's `command` (bash, `run_process`) or `code` /
`scriptPath` (python) after normalizing layout only: surrounding and internal whitespace runs and
one trailing `;`. Case, flags, ordering and every other character stay significant, so a
paraphrase cannot select a call it did not produce; a `toolCallId` still matches exactly and wins.
A miss names the newest producing call ids with a 60-character excerpt each, or says no producing
call is recorded. `add_evidence` accepts `requirementId` / `requirementIds`: once the evidence
verifies, the same call satisfies those requirements through the satisfy reducer, citing the new
evidence id, and the reply names what it satisfied; evidence that does not verify satisfies
nothing; an unknown requirement keeps the evidence and the satisfies that already landed and names
the miss. A directory cited as file evidence is refused naming a file inside it. Why: a re-typed
command with a collapsed run of spaces cost a rejected goal turn each time, and every verified
evidence entry cost a second request just to satisfy its requirement.
Enforced by: packages/coding-agent/src/core/goals/session-goal-evidence.ts (resolveSessionToolEvidence refuses a citation matching no producing call after layout normalization; the rest is prose only)

**Tool output is a shorter version of the real output, never a different one; the original is one
read away.** Every reducer only removes lines, collapses repeats or regroups what the command
printed (a search hit keeps its path and line, a diagnostic its file, position, code and message;
the diagnostics reducer keys on the location grammars every compiler and linter prints, not on a
list of tools, so an unknown toolchain reduces the same way or passes through whole);
an unknown shape passes through untouched; the raw output is persisted and named in the notice
whenever lines were dropped (for a JSON document the notice ends with a jq projection over the
persisted file, so the omitted records are one jq call away, never a full read), and the model
bypasses every stage with `fullOutput: true`. Each session acquires its own private
`outputs/tool-streams` run directory under `<agentDir>/work` (removed when the session disposes),
and provably observational reads of that directory pass the credential path policy, capability
envelope and worker private-path scope while writes, symlinks resolving outside it, `<agentDir>/work`
itself, sibling sessions' run directories and dotenv or credential filenames remain refused; an
in-process worker lane's own process scratch directory is likewise readable for spilled output.
Reduction is byte-stable: the same output reduces to the same bytes, so a re-sent result never
re-prefills. Measured on live sessions (`scripts/output-reduction-census.mjs`): search results save
a quarter of their bytes, compiler reports three quarters.
Enforced by: packages/coding-agent/src/core/secrets/credential-path-policy.ts (forToolCall exempts a session's own tool-streams directory only on observational reads and never for dotenv or credential files); packages/coding-agent/src/core/autonomy/envelope-enforcement.ts (exemptReadPaths admits read-only access to the session's own tool-streams directory); packages/coding-agent/src/core/orchestration/capability-gateway.ts (scratchReadPaths admits read-only access to a lane's own process scratch directory); .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-1-worker-tool-streams.ts (asserts per-session tool-streams read recovery and sibling, write and .env refusals; reduction ratios are prose only)

**A NUL never reaches a text file through `edit` or `write`.** U+0000 in a replacement or in
written content is a transport defect, not content: an editing model has been observed sending it in
place of a space next to multi-byte characters, and once it lands git reports the file as binary and
every importer breaks, invisibly, because a NUL renders as nothing. Both tools refuse it in their
validation phase, before the mutation queue, before the file is read and before anything is created,
so a missing target still reports the NUL rather than a path failure. The diagnostic names the
1-based edit index, the code point, the character offset counted in code points and twenty
characters of context on each side with the NUL escaped as `\0`, and it demands the same replacement
re-sent without that character, never the file written through a shell instead. Neither tool repairs
the string: guessing which character the NUL replaced is how a corrupted space becomes a corrupted
file. `edit` skips the check for a replacement whose own `oldText` also carries U+0000, so this guard
never becomes the layer that refuses a NUL-bearing source; that stays the edit encoding contract's
decision. Repair codes `nul_in_replacement` and `nul_in_content` carry the guidance.
Enforced by: packages/coding-agent/src/core/tools/text-nul-guard.ts (assertNoNulInEditReplacements and assertNoNulInWriteContent, called by edit.ts and write.ts, refuse U+0000)

**The tool list stays stable between explicit runtime or provider transitions.** It sits before
the messages in every prompt, so ordinary turns must not churn disclosed schemas. Explicit reload
commits a new tool generation, and provider-specific tools follow the active model; those intentional
transitions can invalidate the prompt cache and do not promise a cache hit. The root default surface
includes `runtime_update` and `webfetch`. Persistent
multi-project control deliberately adds `task_directory` (132 measured tokens against its separate 350
ceiling): every status or mutation response pages whole rows within 128 KiB instead of returning the
reproduced 1,970,171-byte registry, and the byte budget retains a complete maximum-size JSON-escaped
active path and a full row. Cursors identify the snapshot, task and session; changed state requires
restarting the listing, while unchanged cursor replay is read-only. Task-local deterministic automation
deliberately adds `task_automation` (681 measured tokens against a dedicated 720 ceiling) covering
action-discriminated contracts (`spec`, `validate`, `run`, `bind`, `status`). Deliberate feature additions
recalibrate individual tool budgets: `skill` rises from 105 to 160 (150 measured tokens, 6.7% headroom)
for `inspect`, versioned `repair` with `versionToken`, and session-wide `exclude` with `reason`; `goal` rises
from 280 to 305 for narrow toolkit selectors (`toolkitScript`, `toolkitArgs`) and then 333
(323 measured tokens, retaining 10 tokens of headroom) for the six literal `edgeClass` values.
The latter adds exactly 28 tokens; schema annotations are already removed and unions compacted,
so retaining those validation values is deliberate. Explicit independent specialist work adds the
`delegate.parallelWork` object: its projected field costs at most 75 tokens, measured separately
from the unchanged 875-token ceiling for the prior delegate surface. The 4,500-token combined
base-tool ceiling stays fixed. This is a deliberate new control for mandatory specialist reuse;
it does not permit unrelated description growth. Explicit `peer` review has a separate 350-token
schema allowance, historically measured at 344 tokens, for independent or stronger review, durable obligation inspection and proof resolution.
The consult action, optional question and retry flag have a separate 26-token ceiling.
The full catalog, resident schemas and existing review surface keep their ceilings.
Canonical System One input validation shares one schema with provider projection, replacing the permissive compact rubric. Under identical live runtime framing, the prior schema costs 358 tokens and the canonical schema costs 828; its explicit 470-token delta receives a separate allowance. The root may also list and disposition current advisory uncertainties in its own journal through `systemone`; these owner-model judgments do not prove verification, satisfy mandatory obligations, or authorize actions. The canonical schema now costs 932 tokens, adding a measured 104-token allowance for those uncertainty actions and their validated disposition object. The pre-Wave C default surface measured 6,991 schema tokens
against a 7,039-token aggregate ceiling (4,500 base + 350 task_directory + 720 task_automation +
100 decision_ledger_read + 143 repo_read + 140 self_compact + 162 goal-check growth + 350 peer + 574 canonical System One tool schema, comprising the original 470-token delta and 104-token advisory-uncertainty addition).
The unchanged 4,500-token base subtotal excludes the actual costs of those separately budgeted
tools, including `peer`, and the measured growth of `goal` and `create_goal` over their respective
330-token and 84-token baselines. Every pre-existing aggregate component and individual schema
ceiling stays unchanged; the peer allowance cannot subsidize unrelated tool growth. The additions address
reproduced wrong-directory execution and safe task automation without widening worker grants or introducing
per-turn schema churn.
The four `delegate.slices` scope fields
have a separate 66-estimated-token allowance, up from 48 after nonempty and uniqueness validation
adds 74 characters to the original 190-character projection. The disclosure estimator rounds up
at four characters per token. Wave C's aggregate ceiling is 7,105. Same-turn `assign`, batch status
by group ID, and enriched `wait_many` results require no input schema growth. The public web
tools add narrowly scoped allowances: `web_search` projects 612 characters (153 tokens), the
`webfetch` batch, query, and navigation expansion stays within 276 characters (69 tokens), and the two names
in the delegate worker tool enum pattern add 20 characters (5 tokens). The historical aggregate
ceiling is 7,332. The unchanged 4,500-token base subtotal retains the original 73-token `webfetch`
surface and excludes only the measured web additions. Both web tools require HTTP authority
on worker lanes. Search and fetch use one public-address admission path for DNS, each redirect
and each retry. Cache reads are bounded and partitioned by representation and search-provider
configuration. Owner watches continue to sample current HTTP responses.

Use the original `delegate` actions from `b24f6d4db` and the inventory in
`057f8d0b5^:packages/coding-agent/test/context-composition.test.ts` for those historical
comparisons. The 875-token delegate limit covers those actions. Account separately for later
briefs, grants, events, subscriptions, narrowed alternatives and examples. The 4,500-token base
includes `improvement_loop`, parallel work and argument guidance. System One belongs in the
aggregate. The historical report counted the first description line and projected schema. Bound
the additional provider argument lists for `edit`, `write`, `task_steps` and `task_directory`
at 225 tokens together and include them in all current totals.

Pin the complete default inventory and bound every later tool. At four characters per estimated
token, the offline root fixture allows 15,900 for all schemas including deferred tools, 8,650
for resident declarations including `tool_search`, and 9,000 for the first harness request
including the catalog. Check the actual provider projection against the context report. A
missing tool or a resident-only tool moved behind search fails the contract.
Enforced by: packages/coding-agent/test/tool-schema-budget.test.ts (historical subtotals, feature costs, full inventory and actual disclosure)

**Deferred tool schemas remain bound to the model and surface that will execute them.** Any
request whose final capability-filtered list has at least ten real tools may defer schemas behind
the stateless, zero-authority `tool_search`; smaller lists omit the synthetic tool and send every
real schema eagerly. A tool whose definition declares `neverDefer` is always resident; the other
tools fill a resident schema-token budget in list order, and the search tool never counts against
it. A verified native surface (Anthropic `defer_loading`, Codex client tool search) discloses
through the provider; every other provider gets harness disclosure at the shared request boundary:
the search tool lists each deferred tool by name and one line, a search result carries the full
schemas, and a loaded, called or forced tool is appended after the resident tools in first-use
order for native function calls. Text-tool protocols keep deferred schemas out of the primer.
Workers can use eager declarations for a small deferred catalog. Disclosure is recomputed per
request against the model that will execute it, so worker routing and quota fallback re-plan it
and a native surface cannot lend native search to another provider. Search results reference only
the exact current request's deferred set. `/context` reports the latest accepted native disclosure
counts, estimated hidden schema tokens, misses, and latency as historical evidence without
subtracting them from the current request estimate. Provider projections isolate their schema
trees before retaining size estimates or searchable text across requests. A request entering
Codex shares that snapshot across transports and continuation frames. Mutable SDK declarations
are measured afresh, including changes nested inside the same schema object. A mutable payload
hook receives private tool declarations. Read-only projections can reuse the captured schema.
Enforced by: packages/ai/test/tool-schema-disclosure.test.ts and packages/ai/test/codex-account-models.test.ts (deferred catalog refresh, request snapshots and provider-specific disclosure)

**Equivalent action branches compact only at the provider boundary.** Identical `anyOf` branches
may share an enum discriminator when every other validation constraint matches. Exclusive unions
remain intact; local validation retains the original branches and their actionable repair text.
This preserves the schema budgets without weakening execution validation.
Enforced by: prose only

**A tool failure record resolves after two later calls of the same tool executed without
retrying it; one later call keeps it.** Why: one corrective call may precede the retry a record
asks for; a record kept forever re-appended the trailing ledger on every request.
Enforced by: prose only

**A cancelled call never enters the failure ledger.** An abort (operator interrupt, send now,
compaction, dispose) stops a call that was doing what it was asked; a tool that throws while the
run's signal is aborted finalizes as `aborted` with the abort's name in its text, is not a kind
mistake, and is not an active failure. Why: a 30-minute hang ended with two killed siblings charged
to the model as mistakes with no diagnostic.
Enforced by: prose only

**A successful text-protocol replay compares the whole ordered operation.** The shared execution
key retains mutation payloads and exact values while treating resource-envelope changes as the same
operation. Editing the same path with a different patch remains executable; an unchanged successful
batch is refused only within the same bound execution scope. Coarse runaway signatures do not decide
whether two successful operations are identical.
Enforced by: packages/coding-agent/src/kernel/agent-loop.ts; packages/coding-agent/test/text-tool-success-replay.test.ts

**A background command occupies neither the exclusive mutation barrier nor the agent's shell
session.** `background: true` waits only for the file writes its own message emitted before it,
releases the barrier the instant its body starts, and runs in its own child shell started from the
session's current directory with the session's exports (its own cd and exports do not persist; on Windows a throwaway engine
coordinator); a clock or manual handoff releases the barrier the moment the call becomes a session
task; a call still queued on the barrier unwinds at once when its signal aborts. Why: a background
`svnproject` held the process-wide writer lock AND the one-command-at-a-time persistent shell for
its whole life, every sibling bash/python parked behind it, the turn hung 30 minutes and Escape did
nothing; the shell half was only found by a live run after the barrier half was fixed.
Enforced by: prose only

**Commands emitted together run together.** A session owns its shell pool, current directory and
export history. Windows starts only the selected backend. Startup joins the first lane, so a
command can reuse it and shutdown can close it. A closed session cannot start another process.
Warm-up applies the session's restrictions without loading project credentials. Direct and model
commands use the same shell policy. A filtered Git command inherits the live directory and resolves
eligibility before executing any directory change. Full Git output goes through the live shell
and preserves both empty output and Git's own status lines. The Windows fixture locates the
installed interpreter through filesystem metadata so only the actual shell starts Python.

Foreground commands share the pool's three initial lanes. It grows to eight lanes and retires
idle extras after a minute. Commands and file mutations each run in groups. The groups never overlap,
admission follows emission order and unannounced work stays exclusive. Shutdown begins independent
closes together, reports every failure and keeps late producers with their dependencies until
settlement. Repeated hangups join that cleanup. A forced or timed-out exit cannot certify cleanup.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-1-windows-prewarm-shutdown.ts (warm-up, reuse and shutdown), packages/coding-agent/test/git-filter-display.test.ts (shell directory), packages/coding-agent/test/agent-session-runtime.test.ts (environment)

**A maintenance terminal covers every durable mutation it admitted.** Independent reconciliation
mutations all start, all settle, and only then report one failure or their aggregate; `waitForIdle`
and session shutdown cannot finish while a sibling durable write is still pending. Why: fail-fast
process-matrix startup reconciliation let a failed prune settle the master maintenance promise while
an interrupted-worker recovery write could still land after stop.
Enforced by: prose only

**Integrity hooks inspect snapshots; they never borrow execution state.** One point-in-time context
snapshot is captured per hook run, and every extension receives its own detached copy. A timed-out
hook may finish late but cannot rewrite the caller's admitted tool arguments; one extension cannot
change the evidence a later extension evaluates. High-impact timeout remains fail-closed.
Enforced by: prose only

**The group lock belongs to the worktree; emission order belongs to the session; the per-path
queue belongs to the process.** The barrier's holders and waiters live in a scope keyed by the
canonical directory a session or worker lane works in (`worktree:<realpath>`), so every session in
one tree interlocks: a lane's write waits for the parent's running command and the reverse, exactly
as one session's own calls do. Announcements are per announcer inside that scope: a reservation
wave switch retires only the announcing session's older announcements, and "an earlier call" is
measured only among one session's emission indexes, so a parent and its lanes never order or retire
each other's calls. The per-path mutation queue stays process-wide: two sessions writing one file
take turns whatever tree they think they are in. A scope is held open by every session and lane
constructed in it and disposed when the last one leaves; callers that name no scope share one
default scope, which is what a single-session process always had. Why: every piece of that state
used to be a module global (a parent and its lanes shared one announcement table), and a first
per-session cut removed the interlock along with the bug.
Enforced by: prose only

**An export on any lane is an export of the session.** Every bash lane reports its `export -p`
listing in the command sentinel (frame v2) only when the listing changed since that lane's previous
command, compared in the shell against an unexported snapshot variable (one `$(export -p)` subshell
per command, no external process, payload only on change). The session's export ledger merges the
DELTA each lane's command produced (set, changed, unset) into the session set, so two lanes finishing
in either order both contribute and a sibling's stale snapshot can never erase an export; a lane
behind the ledger replays the `declare -x` lines it lacks and `unset -v` for names the session no
longer exports before its next command. Windows engine lanes share one `WindowsShellState` and need
no ledger; the PowerShell floor stays lane-local. Why: with the lane pool, `export FOO=1` in one
command and `$FOO` two commands later could land on different shells.
Enforced by: prose only

**A file's encoding is the harness's problem, never the model's.** Read and edit resolve it in
this order: the `encoding` argument, the `fileEncodings` setting (glob to codec), the nearest
`.editorconfig` charset, a BOM, strict UTF-8, and finally the managed Python codec's detection
(UTF-16 by NUL pattern, otherwise the total windows-1252 / latin-1 decode). Every edit of a
non-UTF-8 file is a byte splice through that codec: untouched bytes are copied verbatim, each
replacement is encoded in the resolved codec, the write is verified by re-reading, and a
replacement the codec cannot represent fails before any byte is written and names the character.
The only encoding failure a model can see is "Python is unavailable". Why: eleven read failures in
one live session told the model that "exact UTF-8 replacement is unsafe" and it abandoned the tool
for shell decoding; the owner's rule is that Python is applied to do the edit safely, mandatorily.
Enforced by: prose only

**The sanitizer keeps a rejected attempt out of the agent's context.** Measured on the request
after an omission, the server prompt cache still hit almost fully; the omission costs one request
without the transport delta, not a re-prefill.
Enforced by: prose only

**A read miss locates; it does not invite create.** `read` file_not_found publishes
`filesystem.file.exists` plus ancestor locate evidence. Write-create is
`filesystem.file.missing.create` and is not loaded from that observation. A later same-path write
is still a different tool and can re-admit the read.
Enforced by: prose only

**A chart preview describes its saved view.** Search includes bounded field descriptions so a
request for table columns or rows can find the tool. Check chart data and the requested graph kind
before creating output. Rendering stays within terminal bounds. Cancellation stops film generation
before another renderer can start.
Enforced by: packages/coding-agent/test/visualize.test.ts, packages/coding-agent/test/codemode-tools.test.ts

## Guards

**The edge owns approval and revocation.** The ordinary guard covers destructive filesystem
operations and registered dangerous toolkit scripts. The repository tier can additionally
require approval for a protected operation, including editing a published GitHub release.
A refusal identifies the required class. An owner grant must quote the exact owner message
on the branch. The owner can inspect or revoke it through `/edge`. Third-party grants remain
separate and cannot substitute for owner approval. A worker sees only grants applicable
to its own live attempt and origin, using the same authority as execution.
Enforced by: packages/coding-agent/test/repo-tier-and-test-guard.test.ts; packages/coding-agent/test/worker-execution-boundary.test.ts; packages/coding-agent/src/core/orchestration/agent-session-edge.ts (only: enforceSessionEdge asks or blocks); .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-1-owner-lifecycle.ts (asserts only: rm -rf .git asks, denial never runs)

**System One judges every operation that can reach beyond the task; no pattern list decides it.**
A shell command or a script says what it does in any language and any spelling, and a model blocked
on one reaches for another (measured live: a blocked `curl` POST came back as Python `urllib`), so
pattern gates are bypassed more easily than they control anything. The only deterministic decisions
are by tool contract and exact path: tools that cannot have effects (reading, searching, planning),
typed writes inside the task or the temp directory, and the edge's literal extreme-destruction rules.
Every shell or code call (`bash`, `run_process`, `powershell`, `python`) and every write outside the
task goes to System One as one batched request: does it leave the machine, can it not be undone, does
it touch files outside the task, does it acquire external code, does the owner's request ask for it.
The reading scales with what an interruption costs: an effect is established at 0.8, unsettled above
an even chance, absent below (live: `npm test`, `git status`, a build script and a `sed` edit stay at
or below 0.22 on every effect; `pip install` reads 0.99 acquires external code; a Python POST 0.93
leaves the machine). The operation row of the authority line then decides: no likely effect runs
silently; an established effect runs when the request asks for it (0.8), is refused when it clearly
does not (0.2), and otherwise goes to the operator as `operation.irreversible` at the edge, as does
an unsettled effect; a worker is refused instead of asking. A System One that cannot answer within
2 s (`OPERATION_JUDGMENT_TIMEOUT_MS`) lets the operation run with the outage shown to the operator, since code already decided every
edge class. A broad standing `operation.irreversible` grant authorizes both root and worker before
semantic classification; an existing owner decision cannot be vetoed or delayed by another evaluator
call. Scoped grants retain their exact operation identity and never become blanket authority.
Cancellation, capability envelopes, path boundaries and mandatory verification remain authoritative.
Verdicts for ungranted work are cached for identical calls within a turn; a session without System One keeps
the deterministic gates alone.
Enforced by: packages/coding-agent/src/core/system-one/operation-gate.ts (OperationGate.check refuses a held operation for a worker and asks for root; the judgment itself is prose only)

**System One checks a plan when it is published or changed.** After a `task_steps` set, intake or
add, the whole current plan and the owner's request go to System One in one batch. Four questions
check for missing requested work, a step that needs a later result, an unchecked result, and
unrequested or speculative scope. A defect at the noul hard-fail band (0.8) is appended to the tool result as a
steer, so the model revises the plan before working from it; a defect above an even chance is a
doubt shown to the operator; a failing System One is a doubt, never a block. Status updates are not
reviewed.
Enforced by: prose only

**One classification is conditional on live state, not on the command alone.** Several pi sessions
share one worktree, so `git reset --hard`, `git clean -f`, `git checkout -- …`, `git restore` and
`git stash` (push, save, drop, clear) can delete another session's uncommitted work with no reflog
to recover it. They stay ordinary work whenever every dirty path in the tree is one this session
wrote; they classify into `destructive.fs` only while the tree also holds changes it did not. The
classifier never touches the filesystem: it emits the operation with a `condition`, and the session
layer resolves it once per call against `git status` and the objective's own mutation ledger. A
directory that is not a repository has no worktree to discard and resolves to no condition, and a
discard of the session's own work never reaches the operator. A status that cannot be read (a timeout,
an oversized status, a lock) resolves to *the condition holding*: the discard is irreversible, so on a
state nobody could establish the operator decides, the authority line's rule for an irreversible
operation. Toolkit script authority is a host-owned edge: dangerous
toolkit script operations are classified into `toolkit.script` with a narrow scope key derived
cryptographically from `(cwd, scriptPath, runner, scriptName, argv)` (`toolkit:<scriptName>:<digest>`).
A narrow grant persists across session compaction and reload, but changing script registration
(altering script path or runner under a fixed script name and argv) invalidates the scope key and denies
unconfirmed execution until restored. Explicit owner authorization is reused directly without artificial
model confirmation prompts. A class granted by the
task instructions (`goal grant_edge` with the operator's exact words, verified verbatim against a
user message on the branch — a paraphrase grants nothing, and scoped toolkit script grants match on
their derived scope key), by the operator in this session (`/edge allow <class…|all>`) or by the machine (`edge.allow` in settings) never asks. An omitted
`edge.allow` resolves to all registered classes as standing edge authority, independently
of the learning preset. `edge.mode` remains `guarded` unless set to `yolo`, which bypasses routine harness
execution permission checks for foreground and delegated lanes without deleting guarded paths. YOLO
still blocks catastrophic machine commands, repository deletion, and explicit command denies.
An explicit edge class list, including `[]`, replaces the default grants. Malformed or
unreadable policies withhold standing grants while ordinary diagnostic requests remain available;
reload and compaction preserve the resolved authority. Provider context reuses those grants and
tool/self-modification prose cannot introduce another confirmation. The edge contract's restricted
fixtures now explicitly select `edge.allow: []`; they still prove that missing authority blocks and
that worker grants remain bounded. A session or
instruction grant is a durable record on the session branch and lasts until revoked. All tool
permission checks settle with existing authority or return a refusal. The harness does not pause a
call, create a deferred question, or show a phone approval control for a missing grant. The owner can
inspect and explicitly resolve a held draft outside the refused call. The former keyword `risk_assessment`
gate (regular expressions over command text that turned "token", "clean", "delete" or a Python
`subprocess`/`shutil` mention into a block under a capability envelope) is gone on purpose: it
asked questions the owner had already answered with the handoff. What remains is structural — the
capability envelope (a tool without its capability, a denied or unlisted tool, a path outside the
allowed roots) and the literal edge classes above — and `bash`/`python` stay explicit host-trust
execution boundaries (`session-role.ts`): no gate reads Python source or shell text for intent, and
none claims to contain arbitrary process code. The session proof of an ungranted class uses
`npm publish` (`package.publish`). Root bash refuses a git invocation before the edge confirmer,
so that proof is not a git command.
Enforced by: packages/coding-agent/test/repo-tier-and-test-guard.test.ts; packages/coding-agent/test/worker-execution-boundary.test.ts; packages/coding-agent/src/core/orchestration/agent-session-edge.ts (only: resolveEdgeConditions keeps a git discard when unowned changes may exist or status is unreadable); packages/coding-agent/src/core/autonomy/edge-policy.ts (only the toolkit scope key)

**A failed admission cannot erase already-executed work.** The scheduler drains dispatched siblings
before terminating after reservation failure or cancellation. Completed tool results remain in
source order, agree with message callbacks, and precede the unsuccessful terminal signal. Calls
whose bodies never started are not fabricated as successful results. A cancelled batch never
issues another provider request. This supersedes the old scheduler characterization that returned
only one synthetic abort and discarded earlier evidence.
Enforced by: prose only

**Progress observation cannot change execution.** A listener throwing or rejecting cannot interrupt
the tool body or erase its returned result. Admitted observations drain before finalization; late
callbacks cannot emit after settlement. The engine retains only bounded delivery status, not raw
listener diagnostics or delivered-update history. `piToolInvocation` separates execution state
and operation status from progress/after-hook failure tags. A generic throw leaves effects unknown;
an explicit operation-outcome exception is completed-negative. Foreground delivery failure stops
after retaining results. Background persistence and notification retain request-bound execution
facts; unavailable completion remains unknown. Tools and hooks cannot manufacture those facts.
Enforced by: .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-1-proactivity-investigation.ts (asserts only that piToolInvocation keeps execution state and operation status apart)

**Reporting dimensions keep their scope.** `ToolInvocationReport` owns receipt classification and
replay reconciliation. A background terminal updates the original call and cycle, not a second
action. Completed-negative operations, unknown effects, rejection, postprocessing faults, and raw
error results remain distinct. The workbench labels cycle calls separately from retained error
results; their quotient is never a failure rate. Bounded retention discloses saturation as partial,
and missing or conflicting evidence never certifies success.
Enforced by: prose only

**The host verifies evidence.** A legacy SDK report records an observation and returns its actual ID.
Satisfaction proposals need independent host proof. Goal migration preserves the current evidence
rules, including worker admission and check freshness. Goal test evidence must resolve
to a passing receipt on the active branch; complete user quotations resolve only to user-role
records. An unrelated successful command never clears a failed test. Literal argv and actual
execution directory identify a check; opaque shell expressions retain their exact source.
Direct Vitest and Node TAP/spec output must confirm nonempty executed tests through one bounded
raw-output lifecycle. Goal test citations require explicit executed-test evidence; opaque command
success and historical receipts without that witness remain ordinary tool evidence, not test proof.
This closes the gap where a successful wrapper or a Node command that never ran tests could certify
a test requirement. Verification path syntax comes from the executing backend, never a guessed
drive or the operator's ambient directory. Only an explicitly linked, newer
executed pass with matching host-derived scope can supersede an empty-test setup failure;
executed or unknown failures cannot be downgraded into setup failures. Compaction retains those
relationships. Historical receipts without that proof remain unresolved.
The executor's receipt is captured before hooks and survives hook mutation, replacement, failure,
and background handoff. A hook cannot turn an executed failure into a passing witness or invent
a witness for an opaque result; ordinary content and policy overrides remain available.
Worker proof sheets and plan votes require a recorded zero exit and no tool error to show
a command as passed. A goal proof sheet keeps a background handoff unresolved until a terminal
record matches the session, task, tool and call. An explicit unknown execution stays unresolved
even when delivery reports completion.
Enforced by: .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-2-orchestration.ts (receipt order and scope), packages/coding-agent/test/orchestration-composition.test.ts (legacy reports), packages/coding-agent/test/goal-state-migration.test.ts (imported evidence)

**Completion includes receipts in transit.** A failed background check owned or cited by the
goal can hold completion before the conversation receives it. Replay orders checks by known start,
including after compaction. A retained row already covered by the checkpoint contributes once.
The checkpoint retains the 16 most recent background starts and 16 recent check resolutions.
When ordering evidence expires, a late failure can reopen a check. A background pass without
its recorded start cannot clear a failure. A fresh, verified pass can resolve it.
Loss of individual failure identities requires a separate acknowledgment of that loss.
Command failures and semantic findings have separate recovery paths, even with identical IDs.
A configured controller retained after a live disable still permits reasoned waivers. A waiver
creates no passing receipt. Each verified invocation owns its outcome. Dispatch checks the
receiving branch and active findings after asynchronous work. A judged checkout must still
match the candidate used for admission. A prepared decision binds the current branch, finding,
candidate and selected receipts. An unrelated read can finish during judgment without invalidating
that proof. Losing proof after execution leaves the finding open and preserves the tool's actual result.
Queue receipts and completed judgments behind active session writes. Recheck the branch
and proof before committing a judgment. A receipt remains usable for surviving findings
that were open at dispatch. It cannot prove a finding opened during execution.
A nested command can support a goal only after the host commits its parent result.
Concurrent calls and shortened or omitted trace entries cannot redirect a premature citation
to an older command. Only a retained receipt can be cited after execution.
Enforced by: packages/coding-agent/test/session-goal-evidence.test.ts; packages/coding-agent/test/goal-verification-composition.test.ts; packages/coding-agent/test/verification-obligations.test.ts; packages/coding-agent/test/retained-verification-findings.test.ts; packages/coding-agent/test/verify-commands.test.ts; packages/coding-agent/test/verification-cross-repo-and-storage.test.ts; packages/coding-agent/test/verification-resolution-token.test.ts

**Delivery uses the proven candidate.** Commit proof is local. A no-push binding covers branch and
tag pushes. A dependent action waits for the preceding receipt, and the branch push names the
reviewed revision or proven commit. A failed remote step preserves the local receipt and cannot
trigger a retry of the entire sequence. These checks apply in YOLO.
An alternate index still writes to the real Git object store. Flush the snapshot's blobs and
trees before retaining its reference or certifying a delivery candidate. Scope the durability
settings to Pi's Git subprocesses.
Enforced by: packages/coding-agent/test/session-work-diff.test.ts; packages/coding-agent/src/core/objective-execution/delivery-proof.ts; packages/coding-agent/test/delivery-composition.test.ts

**Send Now restores undelivered input exactly once.** Ordinary and tool-driven turns use the same
editor and clipboard queue. A known failure before dispatch returns the draft and its pasted ranges.
A committed or uncertain append, a held input or a withdrawal prevents automatic replay.
Enforced by: packages/coding-agent/src/modes/interactive/queued-message-controller.ts; packages/coding-agent/test/queued-message-send-now.test.ts

**Worker selection respects a supplied role pin.** The provider, model and thinking
level must all match within the allowed pool. Shared model names keep separate provider
evidence. Ranking uses outcomes for the requested role. A named orchestrator profile supplies
ordered candidates inside the allowed pool. An explicit owner pin stays fixed. The selected role
narrows the worker's tools, capabilities, time, concurrency and spending limits within the host
grant. Preserve those limits in the saved execution profile, including for resumed YOLO runs.
A required verifier keeps its admitted provider separation on retries, even after
a profile change. A replacement profile may tighten that requirement.
Enforced by: packages/coding-agent/test/worker-adaptive-routing.test.ts, packages/coding-agent/test/orchestrator-profile.test.ts, packages/coding-agent/test/goal-worker-ceiling.test.ts

**One admitted turn owns the current goal instruction.** An assigned route determines the action.
The wake explains why the turn started and the branch checklist supplies progress. The host
appends a changed record or clears it when the goal ends. A steer retires the instruction.
Continuation markers retain their source positions and carry no assignment on the wire.
Checkpoint and request conversion preserve owner quotations. A change of branch, assignment
or checklist invalidates a request planned from the earlier state. Worker claims need verification.
Inspect omitted results before relying on them. A stopped parent remains stopped.
Enforced by: packages/coding-agent/test/goal-turn-context.test.ts, packages/coding-agent/test/task-steps-context-projection.test.ts, packages/coding-agent/test/harness-long-run-stalls.test.ts, packages/coding-agent/test/session-context-compaction-order.test.ts, packages/coding-agent/test/worker-terminal-handoff-guidance.test.ts

**Wait for the work that can resolve the goal.** A running plan, bound worker or relevant tool
takes precedence over a stall. Recovery reconciles an expired assignment and checks its identity
again at admission. An unchanged completed recovery gets one fixed recheck deadline. New evidence
or a replacement assignment invalidates that delay. Ownership, verification and authority checks
continue to govern each route. The goal tool, prompt and refusal share the threshold for a block.
When all remaining work waits on outside state, a live watch holds continuation. Use only
unbound watches for unrelated outside waits. Preserve the earliest deadline when an executor
also has a backoff. An ended watch cannot keep a goal waiting. Pausing a goal from its own
turn must leave that turn able to reply.
Enforced by: packages/coding-agent/test/goal-continuation-controller.test.ts, packages/coding-agent/test/goal-plan-ownership.test.ts, packages/coding-agent/test/objective-worker-wait.test.ts, packages/coding-agent/test/objective-wait-recovery.test.ts, packages/coding-agent/test/goal-check-retention.test.ts, packages/coding-agent/test/goal-auto-continue-controller.test.ts, packages/coding-agent/test/goal-block-guidance.test.ts

**Retry the failed delivery under its original identity.** A timer wakes reconciliation after
a failed publication, acknowledgement or durable plan transition. Recheck the live record before
writing it. A failed hold keeps the failure detail for its plan revision so retrying that write
does not repeat the vote or merge. Each retry sequence is bounded and disposal retires its alarms.
A successful retry leaves no further alarm. Exercise this through the worker publication and
acknowledgement sequence so duplicate delivery after recovery is observable.
Enforced by: packages/coding-agent/test/receipt-delivery-retry.test.ts, packages/coding-agent/test/worker-receipt-delivery-retry.test.ts, packages/coding-agent/test/plan-update-recovery.test.ts, packages/coding-agent/test/plan-result-gate-recovery.test.ts, packages/coding-agent/test/plan-join-error-hold.test.ts

**Queued input changes hands at message start.** If cancellation wins during polling or
admission, return each unstarted occurrence to its queue. Finish delivery of a started message
and balance an opened turn even if no provider request follows.
Enforced by: packages/coding-agent/test/agent-loop-abort-listener.test.ts

**Ground session checks in the owner's request.** A new plain recurring clock wakes the same
open session. Explicit worker settings select workers and saved worker schedules keep their mode
on ordinary edits. Intake and the routine tool share an accounted intent check and a 15-minute
minimum for new model-authored session checks. Validate the requested action against the existing
definition on an edit, resume or manual run. Recheck the request and its branch before writing.
Only a validated call for a session check can dispense with worker delegation on a clock.
Enforced by: packages/coding-agent/test/session-prompt-authoring.test.ts, packages/coding-agent/test/session-prompt-intent.test.ts, packages/coding-agent/test/session-prompt-timing.test.ts, packages/coding-agent/test/routine-capability-policy.test.ts, packages/coding-agent/test/session-routine-tool-binding.test.ts

**A clock slot belongs to the open session.** An unrestricted interval runs around the clock.
A daily window starts at its local opening and excludes its close. A direct slot produces one
identifiable parent prompt and no worker. The away host and worker-result wake limits do not
participate. A session prompt alone cannot start the daemon. Busy sessions can coalesce missed slots. Never replay slots from a closed session.
The queued status records a due prompt and makes no claim about the outcome of the work.
Enforced by: packages/coding-agent/test/session-prompt-calendar.test.ts, packages/coding-agent/test/session-prompt-contract.test.ts, packages/coding-agent/test/session-prompt-claim.test.ts, packages/coding-agent/test/session-prompt-scheduler.test.ts, packages/coding-agent/test/session-prompt-daemon-status.test.ts

**A scheduled prompt can expire until its first request binds.** Check the saved incarnation,
revision, slot, window and session lifetime under the routine lock at that boundary. Retire stale
unbound inputs through the transcript ledger. Retry roster lock contention before entry only.
A bound check can finish after the window closes.
The wake marker carries no goal instruction or fresh owner authority. Normal foreground permissions
and costs apply. The session history displays a single line for the prompt.
Enforced by: packages/coding-agent/test/session-prompt-delivery.test.ts, packages/coding-agent/test/session-prompt-ledger.test.ts, packages/coding-agent/test/session-prompt-tui.test.ts

**Manual goal turns stay manual through settlement.** An owner interrupt or disabled automatic
continuation leaves the goal with the owner. With autoContinueGoal set to false, a detached delivery
can delay settlement but cannot restart the goal through the watchdog. Queued worker follow-ups retain
responsibility through host checks and admission of the next attempt. Recovery waits for that handoff.
Enforced by: packages/coding-agent/src/core/agent-session-work-state.ts; packages/coding-agent/test/session-work-state.test.ts

**Only a direct command can run on the host.** The editor decides before removing a follow-up
prefix or chat address. Kept messages retain their text, images, pasted ranges and queue mode
through compaction. Send the displayed queue together without expanding a second template.
A later registration cannot turn a held message into a command.
Extensions and RPC list the same callable names, including collision suffixes.
Enforced by: packages/coding-agent/test/editor-submit-router.test.ts; packages/coding-agent/test/chat-draft-preservation.test.ts; packages/coding-agent/test/queued-message-send-now.test.ts; packages/coding-agent/test/extension-event-context.test.ts

**Paste belongs to the input that initiated it.** Submission, follow-up, session replacement,
editor replacement, question cancellation and disposal invalidate pending clipboard reads and image resizes. A stale callback
cannot enqueue data, write an image, insert text or clear a successor's pending submission.
Extension widgets share a single spacer above the editor. Moving or resetting one disposes
its old component without changing the focus of the active editor.
Enforced by: packages/coding-agent/test/clipboard-paste-lifetime.test.ts; packages/coding-agent/test/extension-external-editor.test.ts

**An unresolved obligation marks the run that produced it and blocks completion; it never
errors a later answer.** The host preserves the answer of the run whose own check failed and
marks that run unsuccessful; obligations inherited from earlier runs stay listed with their
command and directory and block goal completion; goal continuation keeps going with a repair
directive (`verification_repair_required`: read the red output, find why it broke, fix, rerun), since a
failing compile or test mid-work is ordinary iteration and the runaway guards bound it. A user
message delivered mid-run opens a new subject, so that subject's answer is ordinary even while the
earlier subject's checks are red; a later root answer is an ordinary answer. The operator resolves an
obligation with `/verify dismiss`, a user-plane record the tracker honours and goal evidence never
counts as a pass. The host does not erase prose or spend extra provider turns demanding opaque-ID
grammar. Reflection cannot claim a cancelled submission or unsuccessful terminal turn, and it buys
no turn while goal work is open (an active goal or an in-progress task step): the cue stays due
until the work closes.
Enforced by: .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-2-orchestration.ts (asserts only that an open obligation refuses goal completion, also after the workers retire)

**A repair survives first failure and replay.** The adapter supplies the bounded correction;
the shared recovery path retains it independently of optional diagnostic text. Action-dependent
required fields reject before execution and report the missing field.
Enforced by: prose only

**Reordering unchanged results does not create progress.** A bounded history of matching
operations and result signatures detects stagnant batches even when their order or membership
changes. New operations and changed results reset the counter. Existing recovery admission and
call fuses remain authoritative.
Enforced by: prose only

**Protocols are mechanisms, prose points at them.** The readmission gate and the ledger resolution
enforce the failure protocol; the system prompt holds no copy of it and an active record
carries the one-sentence rule itself (the constrained tier keeps the full text).
Enforced by: prose only

**A degenerate output loop ends before the cap.** The stream guard ends a response whose trailing
window repeats the tier's number of times, classified as a runaway, never retried unchanged. The
comparison collapses ordered-list markers, so an enumerated loop whose only change is its number
is still a loop, while rows that differ only in their numbers are still output. The guard samples
raw argument deltas separately for each tool call even when partial JSON parsing stalls. A delta
containing only JSON padding leaves the idle deadline unchanged. Each block closes once.
Replayed endings and late deltas cannot renew a deadline. A change of phase applies the
new silence allowance immediately. A disarmed or expired timer stays stopped.
Enforced by: packages/coding-agent/src/kernel/reliability/watchdogs.ts (outputRepetition ends the stream as an output runaway before the cap); packages/coding-agent/src/kernel/reliability/classifier.ts (runaway_output is never retried); packages/coding-agent/test/provider-stream-watchdog.test.ts

**Caller cancellation owns outer-stream settlement.** Before provider setup completes, cancellation
settles immediately. After setup, the provider has a bounded grace period to publish its own abort
terminal; if it ignores abort and remains silent, the watchdog publishes an `aborted` terminal
itself. A cooperative provider terminal wins during that grace, and cancellation is never reported
as a retryable stream stall. Why: once setup had completed, caller abort disabled both the setup
fallback and the idle-stall fallback, so an abort-ignoring iterator could keep the harness pending
forever.
Enforced by: prose only

**A worker that stops before its report sends no provider request.** Cancellation closes a
started turn with one empty local abort record and zero usage. An exhausted turn budget
prevents the turn from starting and reports the limit. Neither path consumes the pending halt
or advances the provider turn count.
Enforced by: packages/coding-agent/test/provider-request-budget-work.test.ts

**The loop releases its abort forwarding listener on every exit.** Provider planning, stream events,
message transformation and event delivery share one cleanup boundary. A rejection cannot leave a
listener on the caller's signal; unrelated caller listeners remain owned by the caller.
Enforced by: packages/coding-agent/src/kernel/agent-loop.ts; packages/coding-agent/test/agent-loop-abort-listener.test.ts

**A tool-loop runaway is evidence.** A repeated tool call, a stagnant tool cycle, or the
provider-turn limit records a runaway stop, demotes the model to the strong tier for thirty days,
and the goal continues on a recovery path. An output runaway from the stream guard ends the
response and leaves the goal to change approach, but does not demote on its own: the guard is
measured against one real loop and a legitimately repetitive output must not cost a model a month.
Enforced by: prose only

**A stall budget belongs to a model class, never to every provider at once.** Local and
pi-managed models draw on `retry.stall.local` (the legacy top-level `connectMs` / `activeIdleMs` /
`quietIdleMs` keys are that budget, a `local` entry overrides them field by field) over the
generous `DEFAULT_STREAM_IDLE` bounds; every hosted provider draws on `retry.stall.cloud` over
`DEFAULT_CLOUD_STREAM_IDLE` (connect 120 s, active 120 s, quiet 300 s). An unset field keeps its
class default rather than falling through the HTTP clamp to the local default. While legacy keys
are set without a `cloud` entry the settings diagnostics say so once at startup. Why: a CPU-served
local model legitimately sits silent for minutes while it loads, a hosted stream silent that long
is dead, and one shared budget raised for the first left dead cloud streams running for fifteen
minutes.
Enforced by: prose only

**An expired credential is never reported as a missing one.** A stored OAuth credential that is
past its expiry and cannot be refreshed fails as `OAuthCredentialUnusableError`: the provider,
the expiry date, the redacted refresh failure and `Run pi login <provider>`; lower-priority key
sources never stand in for the credential the user chose, and only a provider with no stored
credential at all reads `No API key`. Why: a four-day-stale token surfaced as "No API key for
provider: xai", which points at the wrong fix.
Enforced by: prose only

## Workers

**A requested worktree must keep writable dependencies private.** A worker editing an installed
package could otherwise change a sibling's environment. Reject unsafe dependencies and keep an
incomplete checkout unavailable for binding or removal. Automatic cleanup may remove only copied
entries that still match their ownership records. Changes inside a completed snapshot count as
unlanded work and require explicit whole-lane discard. A replaced root still blocks removal.
Report missing workspace build outputs to the parent only after worker admission.
A single-chunk file can reuse its captured bytes for writing. Compare the finished copy against
those bytes and recheck file identity before treating it as safe to remove.
Enforced by: packages/coding-agent/test/worker-dependency-snapshot.test.ts

**A scoped lane commit includes only the reviewed files.** Require a clean index and literal
paths to modified tracked files in the bound lane. A missing, broad or invalid selection must
stop the operation when paths were supplied. Keep explicit staging available for new files.
Check for overlapping hub edits before advancing main. Use literal paths, retain both ends
of renames and refuse incomplete path evidence. Interrupted gates do not prove success even
when a command exits zero. Status and mutation checks must agree on the current tips. For
overlap policy, compare both sides since their merge base. The latest epoch alone cannot
authorize a mutation. Keep a missing lane visible without granting mutation or hiding healthy
lanes. Mark incomplete Git output. Preserve a review step before committing. A Code Mode
caller must be able to stop on a refusal, missing evidence or a changed result, including an in-place
change to the reported outcome while its visible text stays the same.
Enforced by: packages/coding-agent/test/worktree-sync-scoped-commit.test.ts, packages/coding-agent/test/codemode-heavy-lifting.test.ts

**Worker controls follow the inspected assignment.** A specialist may move to another task while
an operator reads its conversation. Recheck the session, task, agent and attempt before acting.
Mission Control messages carry the operator's words and keep the session parent responsible
for follow-up results, including blockers from a previously idle worker.
Only an open worker execution can show a wait phase. Keep prior work awaiting verification
separate from the specialist's current assignment. A start receipt confirms admission. Show
queued and held work without advancing an execution clock. Derive checkout information from
the exact attempt or its managed lane key, and report missing evidence as unknown. Reusing
a worker retains its checkout and grants.
For a managed terminal, verify the collaboration binding and pane occupant around focus. An
uncertain focus change must never trigger a replay or send terminal input.
Enforced by: packages/coding-agent/test/worker-dispatch-scheduler.test.ts, packages/coding-agent/test/session-prompt-tui.test.ts, packages/coding-agent/test/worker-operator.test.ts, packages/coding-agent/test/collaboration-navigation.test.ts, packages/coding-agent/test/mission-control.test.ts, packages/coding-agent/test/lane-tracker.test.ts, packages/coding-agent/test/workbench-status.test.ts

**A worker can report progress without exhausting the shared checkpoint store.** A rotation
records the new checkpoint and releases superseded summaries in one lease-checked ledger event.
Keep each attempt's latest progress and latest cumulative usage, active resume references and
every artifact or evidence checkpoint. Replay of older events preserves their original dependency
lists. Reserve space for active workers and refuse additional work when pinned records fill it.
A failed progress write cannot be a prerequisite for reporting failure. Even at the legacy
limit, a sibling can rotate its own progress after the failure settles. Replay must retain each
terminal notification and usage receipt exactly once. Keep observed changes,
uncertainty and late usage receipts. A stale lease cannot cancel another execution.
Recheck the source tree's attempt budget when starting work that was admitted earlier.
Enforced by: packages/coding-agent/test/worker-checkpoint-retention.test.ts, packages/coding-agent/test/worker-failure-settlement.test.ts, packages/coding-agent/test/worker-tree-attempt-admission.test.ts

**Review counts describe deliveries since the owner's last message.** Exclude only empty,
unambiguously abandoned preflight or capacity cancellations. Keep the original sheet for inspection.
Preserve results with evidence, unresolved edits or a review decision. Expanded handoffs use readable
agent labels while the model retains the underlying mailbox and turn references.
The notice and the status line use the owner's interface language. The model sees the same count in English.
Enforced by: packages/coding-agent/test/proof-sheet.test.ts, packages/coding-agent/test/session-prompt-tui.test.ts

**A new peer finding must cite the submitted artifact or evidence verbatim.** Every excerpt
must match independently. The objective alone cannot ground a finding. Disclose discarded
findings and keep an evidence gap when none survive. Resume interrupted older exchanges under
their recorded policy. Equivalent new requests reuse one decision regardless of property order.
Enforced by: packages/coding-agent/test/peer-review.test.ts

**Each paid peer attempt owns its report.** Join the same live attempt. A timeout without a
saved result leaves its outcome unresolved. Require an explicit disposition after inspection
before paying for a retry. Recover a retained result by its original binding. Reporting,
verification registration and resolution are separate decisions.
Enforced by: packages/coding-agent/test/peer-review.test.ts

**Foreground ownership follows the submission epoch.** Release exclusive history access as
cleanup starts. Keep the turn busy until cleanup finishes. A borrowed history reader or an
older callback cannot release a newer submission.
Enforced by: packages/coding-agent/test/session-work-state.test.ts

**A committed checkpoint survives cancellation.** Reject work that lost its branch or chat
before commit. Keep checkpoint identity independent of whether the turn should continue.
After commit, report the applied outcome once, including on shutdown or a failed notification.
Enforced by: packages/coding-agent/test/compaction-operation.test.ts

**Session replacement has one owner.** If pending input cannot transfer, discard the
candidate before retiring the current session. After retirement, either finish activation,
restore the previous session, or report failed
recovery. Shutdown prevents an unfinished activation from committing. Cleanup failures cannot
undo a completed activation or a successful restoration.
Enforced by: packages/coding-agent/test/agent-session-runtime.test.ts; packages/coding-agent/test/queued-message-send-now.test.ts

**A review belongs to its root session.** Persist pause and rejected file diffs with the
session. A failed read cannot clear a block. Clear it on owner acceptance or a proven change
from the rejected diff. A second bridge or a retention pass must leave an active endpoint alone.
A late pane callback cannot take ownership of a replacement session's window. A pause or an
unchanged rejection cannot sustain automatic prompts while the owner is reviewing the diff.
Enforced by: packages/coding-agent/test/cowork-session-binding.test.ts, packages/coding-agent/test/state-store-retention.test.ts, packages/coding-agent/test/policy-engine-cowork-gate.test.ts, packages/coding-agent/test/compaction-run-handoff.test.ts

**Inspection preserves the active prompt.** A dismissed overlay releases its subscriptions and
focus. A stale refresh cannot reopen it or mutate another account. Show partial provider readings
as partial, expire elapsed windows and keep account credits separate. A reset follows the confirmed
account and credit through settlement. After submission, dismissing the progress view leaves the
redemption in flight. Response cancellation remains effective after Command Code returns headers.
Enforced by: packages/coding-agent/test/interactive-selector-composition.test.ts, packages/coding-agent/test/usage-dashboard-account-switch.test.ts, packages/coding-agent/test/usage-reset-commands.test.ts, packages/coding-agent/test/usage-reset-credit-rotation.test.ts, packages/coding-agent/test/command-code-usage.test.ts, packages/ai/test/command-code.test.ts

**The live view is not the audit log.** The workbench counts open peer findings, missing evidence and
other checks separately. Use `/verification list` for those details and `/verify list` for retained
failed checks. Completing a goal does not clear a failed check. A reviewed worker mutation is not
verified work. It stops asking for that same review, not for a decision on a retry or another task.
Enforced by: packages/coding-agent/test/return-brief.test.ts; packages/coding-agent/test/workbench-panes.test.ts; packages/coding-agent/test/interactive-command-composition.test.ts; packages/coding-agent/test/peer-review.test.ts

**A repaint owns only the visible application rows.** Forced redraws, resizes, scrolling and
restarts must preserve terminal scrollback. On the alternate screen, clip oversized content to
the viewport. Inline, leave the shell and saved image placements intact even when width changes
make the old wrap positions uncertain.
Enforced by: packages/tui/test/terminal-render-diff.test.ts; packages/tui/test/prop-diff-render-editor-and-workbench.test.ts; packages/tui/test/terminal-rows.test.ts

**Reading and following are distinct states.** Keep the visible entry across new output,
resizing, live eviction and same-branch compaction. The action transcript has its own position.
Count displayed rows across saved pages, including ranges where tool records project to no
prose. Bind reads to the branch, direction and boundary. Cancel superseded reads.
Retry a failed automatic read only after an explicit gesture
or a change to the underlying view. Follow again on reaching the tail or choosing Latest.
Enforced by: packages/coding-agent/test/workbench-history-pager.test.ts; packages/coding-agent/test/session-history-page.test.ts; packages/coding-agent/test/transcript-pager.test.ts; packages/coding-agent/test/tui-transcript-retention.test.ts; packages/coding-agent/test/workbench-panes.test.ts

**Capture and dispatch must agree on the mouse owner.** Give each gesture to the terminal,
Workbench, focused transcript or worker tree. A worker row can change while the pointer is down.
Open only the assignment displayed at both press and release. Cancel a click on drag, ownership
transfer or replacement, even if the new worker has the same label.
Enforced by: packages/coding-agent/test/transcript-pager.test.ts, packages/coding-agent/test/workbench-panes.test.ts, packages/coding-agent/test/mission-control.test.ts

**The active control must stay visible and act on the displayed target.** Size pickers from
the available rows and keep the active choice with its search cursor when both fit. During
rename, the cursor must be on the row showing the name being edited. Suppress
hidden destructive confirmations. Page through selectable entries even when a resource group
or a message takes several rows. Preserve the editor and active work before optional widgets.
Use the active key bindings and copy from the selected chat. Discard a stale copy if its target changes.
Keep edits with the selected destination while history loads. Only the latest selection can
commit, restore the prior draft or hand an addressed message to Root. Keep a superseded
message recoverable on its original chat until that draft is visible again.
Enforced by: packages/coding-agent/test/workbench-dock.test.ts; packages/coding-agent/test/workbench-status-bar.test.ts; packages/coding-agent/test/interactive-selector-composition.test.ts; packages/coding-agent/test/session-selector-cache.test.ts; packages/coding-agent/test/tree-config-viewport.test.ts; packages/coding-agent/test/settings-router-selector.test.ts; packages/coding-agent/test/bot-chat-visibility-and-notices.test.ts; packages/coding-agent/test/interactive-command-composition.test.ts; packages/coding-agent/test/chat-draft-preservation.test.ts

**Status and actions must agree with the evidence.** A successful wrapper can contain failures
or refusals. Identify them even when output is clipped. Distinguish unknown execution from work
that never ran, and a pending review attempt from a saved report. A background handoff is
still in progress. A success mark or inferred write diff requires a successful operation receipt.
Show a question only if it reached the user and offer Send now only when the current queue
can be delivered that way. Undelivered input belongs to its original session and chat.
Send now waits for the original turn to drain. Honor the delivery ledger once. Never
resubmit uncertain or withdrawn input. Restore pasted ranges and images with their text
and transfer each undelivered entry to the retiring session only once.
When a turn ends with input still queued, preserve the failure or cancellation label and
the applicable queue action before showing cost details.
Enforced by: packages/coding-agent/test/workbench-tool-preview.test.ts; packages/coding-agent/test/tool-failure-text.test.ts; packages/coding-agent/test/question-conversation.test.ts; packages/coding-agent/test/workbench-conversation.test.ts; packages/coding-agent/test/peer-review.test.ts; packages/coding-agent/test/workbench-status.test.ts; packages/coding-agent/test/queued-message-send-now.test.ts

**A call owns its identity until it settles.** Direct and nested worker calls reserve the same IDs
before admission. Neither a duplicate nor a cancelled waiter can release a live reservation. Check
that the original request still owns the call before consuming approval or starting the body.
Revocation at start keeps the tool body from running. A direct call reports a policy denial.
An uncaught nested denial rejects the enclosing Code Mode call with `codemode_tool_refused`.
Enforced by: packages/coding-agent/test/lane-tool-admission.test.ts

**Worker dispatch preserves who initiated the work.** A typed owner request carries explicit owner
provenance. A peer request stays third-party through the worker's report. Missing provenance does not
earn an optional pass. A reported change without a matching host record requires correction, not initiative.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-1-pi-chat.ts; packages/coding-agent/test/worker-initiative.test.ts

**Competence is not permission.** Comparable, verified outcomes can earn one bounded review of an
agent's own work. Older evidence loses weight. Replays, unsupported claims and checks made before
the last change do not promote. A correction breaks the streak. An eligible agent can inspect,
prepare a proposed diff, or replace only text introduced by its own edits. The existing scope,
subscription, budget, tool and cancellation rules still apply. A missing track record never blocks
required work. Idle review prioritizes unfinished work and risks without overriding explicit preferences.
Enforced by: packages/coding-agent/src/core/models/initiative.ts; packages/coding-agent/src/core/ordinary-initiative.ts; packages/coding-agent/src/core/delegation/worker-report-follow-up.ts; packages/coding-agent/test/initiative-evidence.test.ts; packages/coding-agent/test/worker-initiative.test.ts; packages/coding-agent/test/proactivity-priority.test.ts

**A worker wait and an active reminder are separate states.** A foreground reminder needs a
permitted inspection tool available to the model. A follow-up to the same worker does not erase
a decline without new owner input. A stale single reminder may retire only before the first
provider request binds it. Retired reminders and manifests stay out of requests and compaction.
Only a running reminder owns the nudge label. Its instructions and exact no-finding reply stay
out of the conversation on both live delivery and replay.
Enforced by: packages/coding-agent/test/active-work-proactivity.test.ts; packages/coding-agent/test/session-work-state.test.ts; packages/coding-agent/test/workbench-status.test.ts; packages/coding-agent/test/workbench-conversation.test.ts; packages/coding-agent/test/session-prompt-tui.test.ts; packages/coding-agent/test/tree-config-viewport.test.ts; packages/coding-agent/test/session-prompt-delivery.test.ts; packages/coding-agent/test/session-prompt-ledger.test.ts; packages/coding-agent/test/interactive-streaming-work.test.ts

**The first tool-enabled turn owns the requested outcome.** A generated lead prompt covers
action, recovery and verification before a goal or plan exists. A status question keeps the task
open. A request for advice alone authorizes no edits. Persistent adds follow-through for pending
work without expanding authority. Workers receive the shared execution rules once, within their
assignment. Verifiers inherit the same local-test restriction and add read-only inspection.
Tool-free answers and independent judges receive no instruction to execute the task.
The sealed rule lets an authorized editor make necessary reversible refactors. A change to
agreed scope, product behavior or authority pauses only the affected step.
Enforced by: packages/coding-agent/src/kernel/sealed-directives.ts; scripts/check-sealed-directives.mjs; packages/coding-agent/src/kernel/provider-prompt-contracts.ts; packages/coding-agent/src/core/system-prompt.ts; packages/coding-agent/src/core/system-prompt-builder.ts; packages/coding-agent/test/agent-session-runtime.test.ts; packages/coding-agent/test/request-only-context.test.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-1-ordinary-stop.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-1-write-reservations.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-3-worktree-and-gates.ts

**Verification covers the behavior the evidence actually describes.** The sealed craft rule asks
each role to trace the shared decision, handoff and observable result. Admission budgets the
stable prefix once. A successful join or leader may report coverage from its members. Only a
single selected result retains its own assurance. An accepted independent review can establish
assurance for the complete group. Ordering a verifier after a writer gives no review coverage.
A review of a landed merge reads the combined checkout. The completion account carries the
cited check’s current authoritative observations in receipt order so the judge can assess a
workflow claim. Missing proof is visible to the director without creating a permission request.
Each lead gets one review instruction. The journal owns the round count and changed-file scope.
Delivery preserves a worker's assignment across retries and mailbox replay.
Enforced by: packages/coding-agent/src/kernel/sealed-directives.ts; packages/coding-agent/src/core/plan/joins.ts; packages/coding-agent/test/composition-contract.test.ts; packages/coding-agent/test/completion-account-composition.test.ts; packages/coding-agent/test/request-only-context.test.ts; packages/coding-agent/test/review-loop.test.ts; packages/coding-agent/test/worker-mailbox-long-content.test.ts

**Workers deny by default; the shell is the one host guarantee.** A worker's other tools come from
the parent's active tool set; root-only launchers and team tools (`delegate`, `assign`, `plan`,
`bot`, `routine`, `proactivity`, `knowledge`, `channel_reply`) and nested delegation are refused
with the rule named.
Read is read: a parent with `bash` lends the catalog read tools (`grep`, `find`, `ls`) and read-only
git (`repo_read`, capability `repo.read`) natively, and a parent with `read` or `bash` lends batch
`lookup` (which holds no authority of its own and runs each request under the worker's own gates).
Every worker also receives `bash` and
`process.exec`, including `readOnly: true`, named profiles, narrow tool lists, and a foreground
session without bash. A `readOnly` grant, persisted on the worker's profile, holds that shell to
commands that edit nothing that exists, create files only inside the worker's own scratch directory
(`$TMPDIR`, removed when the worker ends), reach no network without a `network.http` grant (which
`readOnly` never keeps) and read no private harness or credential path; every command the shared
read/write line calls mutating, including a listed reader whose options or program text run another
program or write a file, is refused with the reason. The rules hold through wrappers, chains,
line continuations, nested `bash -c`/`powershell -c`, loops, conditionals, `case`, groups and
subshells: one tokenizer walk judges every command in every body for every caller, and a refusal
names the command that breaks the rule. An assignment or loop variable must be on a short allowlist
(locale, time zone, terminal and colour; a loop variable may also be a lowercase name the shell
itself does not read), a loop's `$f` is judged as each value its words name, and a path
is judged where the shell would land, through symbolic links and `..`, including every link a
link-following search (`rg -L`, `grep -R`) meets below its roots. A worker may search its project
recursively without a file filter, through its shell or its grep tool, which skips credential files
itself; a search whose root holds harness storage or a credential store, or a descent that may read
dotenv files, is refused. A session's saved full `bash` or `python` output lands in that session's
private `outputs/tool-streams` run directory (and an in-process lane's process output in its own
scratch directory), masked as its result is, readable only by that session or lane. These rules judge the command text, a policy gate rather than OS isolation. Without a network grant, the shell's environment also turns off git's lazy fetch,
credential prompt, pager and filesystem monitor. The machine's credential stores (SSH, GPG, cloud,
cluster, registry and git credentials, keychains) are private paths for every worker, and a worker
of a routine run away reads only its session's working directory, its profile's workspace and
its scratch directory.
`readOnly` also drops write, interpreter, script, network and service
tools, holds in YOLO, and defaults the worker's role to `explorer`. A profile that grants process
execution without file writes keeps an unrestricted shell: only `readOnly` restricts commands. In guarded mode a worker's shell and code calls go through the same System One
operation review as the root's, except under the standing `operation.irreversible` grant, where the
verdict could only authorize; a held or refused operation is refused and reported to the parent,
because only the root reaches the owner.
A worker's report statements for routines (`ownerUpdate: "none"`, `conditionMet: true`) reach its
result only on a clean, host-accepted completion, and only the routine result path reads them; no
foreground, goal or delegation consumer interprets them. A routine acts on `conditionMet` only when
its brief named an end the owner stated: it runs no more, and once its results are delivered it is
removed with one host notice. The host does not check the end itself.
`repo_read` runs git with an argv allow-list: no shell, no hooks, pager or diff
drivers, only output-shaping options, pathspecs and object paths inside its directory, credential
files model-blind like `read`. A plain `log` request returns at most the requested number of concise
one-line commits; explicit log options retain their own formatting. `diff --check` is an admitted
observational check scoped to `diff`: clean changes pass, whitespace failures retain Git's nonzero
exit and error status, and neither changes source bytes. Bounded failure diagnostics retain both
stdout and stderr so a warning cannot hide the actual failed check. Prose cannot narrow a grant.
Persistent reuse retains its existing grant.
Named starts route their complete options, including `readOnly`, through host admission: equivalent
compiled options may select that specialist, while changed authority is refused before dispatch.
The tool must not preempt that decision or silently discard options. Compatible idle specialists
are reused automatically; independent parallel identities require an explicit justification.
Among equivalent native workers in the same session, prefer the most recent eligible worker and
break ties by ID. Do not silently choose between distinct worktrees or shared project contexts.
Keep three eligible plain workers warm. After physical release and delivery, retire surplus
workers with accepted results or safely abandoned work. Keep workers with unresolved findings,
changed files awaiting review or uncertain execution without a terminal claim. Explicit parent review
of an abandoned attempt releases its mutation uncertainty hold while keeping the failed result,
the finding and its blocker. Independent accounting and verification holds still apply. Recheck the current attempt, obligations, ownership and
mailbox before retiring. Retiring a worker does not discard its transcript or mark owner notices read.
The compact roster shows current work; the inspector retains routing and task details.
One tool-call replay key identifies the same admitted task across branch-leaf changes.
Status exposes only validated permission names bound to the selected
attempt, never permission guesses or raw resource grants. Inspection pages omit opaque provider
replay signatures before output sizing; raw replay remains exact and both input and output are
bounded. Unsupported status selectors refuse instead of expanding the selection.
Enforced by: packages/coding-agent/src/core/execution/worker-tool-ceiling.ts (only isWorkerProcessToolAllowed); packages/coding-agent/src/kernel/tool-contracts/read-only-shell-policy.ts (readOnlyShellViolation); packages/coding-agent/src/core/tools/repo-read.ts (only compileRepoReadOptions)

**A fresh worker captures the task directory without re-anchoring authority.** Native delegate and
goal dispatch inherit the caller's admitted task cwd before queueing. An explicit relative worker
path resolves from that cwd; a configured relative preset remains anchored to its configuration
scope. Default permission roots remain anchored to the granting session, including when task
selection moves to a UNC share. Queued and reused workers keep their admitted cwd, and unavailable
foreground directories cannot block status or cancellation. Why: resolving every fresh request from
the launch directory dispatched work into the wrong project; treating the execution directory as
the grant anchor could silently add a new share.
Enforced by: prose only

**Worktree relocation distinguishes the lane root from a nested execution directory.** Workspace
selection and additional write paths use the same root mapping. Reusing a lane preserves its
registered root, so a nested workspace is not appended twice; external paths remain external for
the existing containment checks to refuse.
Enforced by: packages/coding-agent/src/core/delegation/worker-lane-isolation.ts; packages/coding-agent/src/core/worktree-sync/worker-lane.ts; packages/coding-agent/test/worker-lane-isolation-relocation.test.ts

**A fresh, unpinned worker runs on another account than the foreground when one is authenticated,
and inherits the foreground effort one notch down. Authored choices stay fixed.**
Persistent has no effort rank. A fresh worker or bot uses the model's ordinary effort policy
unless its assignment requests Persistent or its worker policy explicitly says `inherit`.
Routing (`workerDelegation.account`, default `other`) takes the first candidate of
`routeProviders` (`provider` or `provider/modelId`), then every other authenticated provider in
catalog order, skipping the foreground's provider, models lacking background-lane capability (`backgroundLanesEnabled`), exhausted models and accounts with a live
machine-wide limit, and falls back to the foreground model when nothing else is authenticated (a simulated `faux` foreground provider never routes away to external accounts); a
`routeProvidersByRole` list replaces the order for one role. An authority model, a model pin and a profile
binding stay exactly as written. Why: measured 2026-09-11, a worker wave landed on the same
account as the owner's turn and competed with it for one subscription's budget. When neither the delegation authority nor the profile binding pins a thinking level, the
worker runs one step below the owner's live level (`xhigh` -> `high`), with `minimal` as the floor
and `off` staying off; `workerDelegation.thinking: "inherit"` restores the copy. An authority pin,
a profile binding and a model pin are authored choices and are applied exactly as written. Why:
measured on the owner's sessions of 2026-09-04..11, workers inherited `xhigh`, and a wave of five
to seven workers each spending the foreground's full reasoning budget at once was the largest
single source of shared-account load (277 of the 334 xAI requests that overlapped another were
workers), while the owner's own request waited behind them.
Enforced by: prose only

**A provider limit one process learns is a limit every process honours; the owner's foreground
request never waits for capacity or the stop; workers and background lanes yield at the provider's
machine-wide cap.** Every pi process on the machine registers each in-flight provider request under
`state/provider-admission/` (one file per request, released when its stream settles, pruned by any
reader once its owner's pid is gone or its heartbeat is stale). The first process to see a 429, an
overload, or a fully used subscription window records the reset time under
`state/provider-admission/limits/`; provider-stated quota resets (`billing_or_quota` with a provider
retry directive, `Retry-After`, or `retryAfterMs`, HTTP 429 quota responses included) classify as
`usage_window` before generic 429 congestion so subscription windows hold starts until `resetAt`
without halving the fleet's adaptive account window; the latest windows are kept per provider under
`state/provider-admission/usage/`, with the account's credits kept separate under `balance` when the
provider reports them (Codex's `x-codex-credits-*`, Command Code's purchased and free credits beside
its 5-hour, weekly, monthly and organization windows), so `/load` and `/usage` show what remains
beside what is used without letting extra credits mask an exhausted subscription window, and
account-usage fetches are bounded by 30-second timeouts; before sending, every lane waits out a recorded limit that fits
its budget and otherwise refuses the request unsent with a message the reliability classifier
reads as a rate limit carrying the remaining delay, so no retry ladder rediscovers a limit at the
account's expense; a worker's own retry ladder publishes its wait the same way. Bedrock's
`ThrottlingException` enters this rate-limit policy through the adapter's `Throttling error:`
message; admission records a shared limit only when that failure provides a reset or retry delay.
Counts and limits
are keyed by provider plus credential identity (`<provider>#<identity>`, resolving OAuth `accountId`,
then `userId`, before token hashes, never a secret), so two
accounts on one provider are two budgets. Admission captures that identity once and retains it
through result observation, even if the session's credentials change. A success clears a rate-limit
or overload record only when its request started strictly after that record was published; an older,
same-timestamp, or unknown-start success cannot establish recovery from a sibling's newer failure.
Cancellation cleanup is installed before transport creation is awaited, and completion, rejection,
or cancellation releases the hold and removes its listener. The emergency stop
(`<agentDir>/ESTOP`) holds new worker and background requests in every process and never the
foreground. A foreground request is otherwise registered and admitted at once. A worker or background request to a
provider at its configured limit (`providerAdmission.limits`; no provider is capped by default,
matching the Codex CLI, which applies no per-account cap) waits for a slot, deciding and registering under one lock so the last slot is taken exactly once, and is
admitted regardless after `maxWaitMs` so a wedged sibling can never starve it; every wait is a
`provider_admission` record in the owner session. The gate sits outside the idle watchdog and the
perf profiler, so waiting is neither a connect stall nor time to first token. Why: measured
2026-09-04..11 across several pi sessions, Codex CLI and Claude Code on one box, a second Codex
request in flight from any process cut generation from 97.7 to 62.2 tokens per second, and no
process knew what its siblings were sending; the census did not measure the count at which a cap
pays for itself, so the ledger records by default and a limit is the owner's choice.
Enforced by: packages/coding-agent/src/core/provider-admission/gate.ts (only: ESTOP holds non-foreground lanes); packages/coding-agent/src/core/provider-admission/limit-state.ts (maps provider-stated quota resets to usage_window); packages/coding-agent/src/core/provider-admission/request-outcome.ts (classifies usage_window before HTTP 429 congestion); packages/coding-agent/src/core/provider-admission/account-key.ts (resolves OAuth accountId and userId); .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-2-orchestration.ts (asserts only R25: a worker waits out a shared limit); packages/coding-agent/test/fixtures/harness/journeys/journey-8-command-code-allowance.ts (asserts exhausted subscription windows hold starts while extra credits stay in balance)

**Queue validation cannot substitute a directory or start an attempt twice.** Each lease requires
a prepared attempt with its own execution grant. Fresh worker and
verifier contracts capture native directory identity before durable dispatch. Queued and resumed
execution revalidates that identity with bounded cancellation before provider execution; capacity
and authority are checked again after asynchronous validation. Queue ownership and reload blockers
remain live during that wait, and canceled or replaced queue entries reject late probe results.
Mailbox recovery runs before queue ownership transfers, so it cannot rediscover and re-enqueue
the attempt being started. Historical contracts retain explicitly admitted path-only recovery with
a diagnostic: identity never recorded cannot be reconstructed, and that limitation cannot bypass
a saved binding. Synthetic foreground and worker response scripts are independent of scheduling
order.
Enforced by: prose only

**Agent notifications show outcomes, not mailbox IDs.** The model needs the full ID to track
the handoff. The TUI uses structured counts for live and replayed messages so a quoted report
cannot expose the ID. Failures, cancellations and results that need review remain distinct.
Background tool tasks keep their task IDs.
Enforced by: packages/coding-agent/test/session-prompt-tui.test.ts

**A session wait reports the match, not external instructions.** For one-shot command and HTTP
watches armed under the owner's authority, the session records the match without the excerpt.
The wake inherits the branch's current authority and grants. A stored wake that already carries
an excerpt keeps its exact body and third-party origin on replay.
Enforced by: packages/coding-agent/test/session-watch-transitions.test.ts

**A foreground call is handed off only on the model's request, a call that only waits on outside state, or the operator's clock.** A tool
declares which calls are foreground waits (never handed off) and which start as a background task
up front (`backgroundArguments`: the model's `background: true`, or a bash call that leaves
`background` unset and ends in a wait on outside state, such as `gh run watch`, with nothing run after it); every other call blocks up to its own timeout
unless the operator configured a clock (`backgroundTool.callAfterMs`, off by default) or moved the
call by hand. Where no task can start (no `tool_task`, a worker or lane, a nested call), such a call runs in its
foreground form, with the foreground's bound; where one can, its body starts only once the handoff is decided, and a
refused handoff runs it in its foreground form too. A moved bash call runs in the session shell's directory and exported
environment. The handoff stub says how long the task may run and how to cancel it, and names what moved the call (`started as session task
… (background requested)`, `started as session task …: moved to the background because it waits on outside state`,
`exceeded Ns; running as session task`, `moved to session task … by the operator`).
Enforced by: .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-1-owner-lifecycle.ts (only backgroundArguments, the external-wait handoff and the refused handoff); packages/coding-agent/test/fixtures/harness/journeys/journey-2-tool-handoff-ownership.ts (only clock and manual handoff)

**The completion wake-up carries the result.** When a background task ends, its wake-up lists each
finished record's status line followed by its bounded final output verbatim, in emission order,
under one 24 KiB message budget; a record whose output does not fit gets an `output omitted` line
naming the exact `tool_task wait` that collects it. The notifier builds the message from the
records still unread when it delivers and returns a receipt of the ids it inlined; the controller
marks exactly those observed (the wake-up is the model-facing read) and never re-derives the set
from an older snapshot; an omitted one stays unread until its own wait. `tool_task action=list` is
a status-only read and never observes: it prints only `taskId: status`, never a summary derived from
task output. Consuming delivery there would make the notifier (which delivers only still-unread
records) skip exactly the records whose output the listing never showed. Only the wake-up and
`wait` consume a record. Each record in the wake-up's `details` carries `outputBytes` (the output's
UTF-8 length) and
`inlined` (whether this message carried it in full), so the byte budget is priced from what was
delivered instead of assumed; persisted task records drop their output, so nothing else can answer
that afterwards. The handoff stub, the `tool_task` guideline and the `background` descriptions all say the
same thing: wait only for an omitted output, never poll. Shutdown cancels an active
terminal-notification backoff and resolves its waiter before draining. The terminal is already
durable, so a failed notifier can neither hold session disposal until its retry clock expires nor
erase the completion that the next owner must recover. Why: the completion wake-up already delivers
the result; replaying output-derived summaries from a later list wastes context and can reintroduce
stale failure diagnostics.
Enforced by: .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-2-tool-handoff-ownership.ts (asserts only that the completion wake-up carries the task output)

**Plans execute declared graphs through the fleet, verify independently, and escalate worktree
writers without losing work.** `plan` validates step graphs before dispatch: `question` is admitted
only on `reduce`, `verify`, and `vote` joins, `criteria` only on `vote`, `need` only on `collect`
within the member count, and unordered overlapping writes or unproved non-goal writes are refused.
Ready steps run on distinct workers ranked in the fleet queue (`verify` steps with mandatory
verifiers, then longest-path steps, then ordinary steps); `verify` steps run as read-only
independent verifiers with a typed verdict (inside a `merge` member's worktree lane before merge
without owning the lane), `verify_wrap` settles a node only after its host revision succeeds and
never settles a held node, `plan cancel` cancels prepared, queued and running lanes at plan scope
while retiring the plan's workers on close, and a goal's plan-wait timeout names the in-flight step
ids. On the worker outcome ladder, an uncommitted worktree-lane finding never masks unfinished work
before host checks, uncovered-requirement reruns, or model moves; unverified completions whose goal
has checkable requirements run those host checks first before asking the owner; failed host checks
and rejected independent verifications mark unproved requirements uncovered; a wall-clock stop
(`time_exhausted`) on the first rerun rung keeps the attempt's thinking level and runs only when the
stopped attempt covered at least one requirement; cumulative wall-clock room compares spent time
against task and objective `riskBudget.maxWallClockMs`; the model-move rung reads `modelPolicy` and
`modelRouteSource` from the chain's origin attempt so ordered-fallback profiles advance after a
pinned first-rung rerun; and worktree-writer reruns reuse the existing worktree lane in place when
continuing the same blocked task (`attemptOfTaskId`) or allocate a fresh worktree lane carrying the
origin dispatch's full requirement list when superseding or unlinked. Reruns rebuild the original
assignment once using the current coverage reasons. A stale preparation releases its reservation.
An automatic effort step must change the advertised provider effort in the requested direction.
A deep plan step raises the selected worker’s usual level after routing when the model has a
higher supported effort. Persistent has no rank and remains an explicit choice.
Enforced by: packages/coding-agent/src/core/delegation/worker-authority-resolver.ts, packages/coding-agent/src/core/delegation/worker-start-phases.ts, packages/coding-agent/src/core/plan/plan-revision.ts (refuses misplaced join question and vote criteria); packages/coding-agent/src/core/plan/plan-executor.ts (verify_wrap settles only after revision and cancel releases plan lanes); packages/coding-agent/src/core/delegation/worker-outcome.ts (defers lane findings behind uncovered work and failed checks); packages/coding-agent/src/core/delegation/worker-escalation.ts (reuses or allocates worktree lanes); packages/coding-agent/src/core/delegation/worker-escalation-policy.ts (host-check, time_exhausted and model-move ladder gates); packages/coding-agent/src/core/delegation/worker-escalation-facts.ts (reads origin model policy and cumulative wall-clock ceilings); .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-5-plan-in-memory.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-9-rerun-and-model-move.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-9-worktree-rerun.ts, packages/coding-agent/test/worker-lane-isolation-relocation.test.ts, packages/coding-agent/test/worker-adaptive-routing.test.ts, packages/ai/test/codex-account-models.test.ts, packages/coding-agent/test/cost-guard-settings.test.ts

**A conversation can create a bot without a command.** Save the requested name and standing
instructions once with the invocation receipt. Preserve existing and retired names. Default to
the current session model and read-only access. Require current owner evidence for persistent
write access or standing leadership, including write access for a named leader's helper. An owner-appointed leader outlives a single goal.
Creation starts no work. Dispatch a requested first task separately using the saved handle.
Enforced by: packages/coding-agent/test/bot-creation-owner-guard.test.ts, packages/coding-agent/test/bot-natural-create.test.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-7-root-bot.ts

**Creating a team and assigning work are separate operations.** Save a local roster once under its
invocation identity. An optional coordinator is an ordinary member fixed at creation. Unaddressed
assignments and scheduled jobs use that member, or the roster on teams created without a coordinator.
An unavailable contact never causes a broadcast. Direct owner chat still addresses the room.
Resolve the current membership and incarnation at assignment. A directed
message addresses one member in the shared room. An empty message wakes nobody. Successful owner
chat in the room wakes no root turn. A root assignment, routine or peer send cannot claim that
owner provenance. Member isolation and retirement checks apply to every group send. A group worker
receives a bounded, untrusted snapshot of the activity before the message. Replays reuse that
snapshot. Preserve each member delivery separately from a verified result. Report only member
outcomes in the assignment view. A request to a peer cannot displace a result. The first peer contact
and a live follow-up share a single mailbox identity and reply obligation. Advertise peer actions to
ordinary group members. Restrict `ask_root` to a leader’s own live goal turn. When a leader starts
a helper or delegates to or updates another leader, apply the same reachability rules as a peer send. Check
the intended recipient again after any delay and before a child starts.
Enforced by: packages/coding-agent/test/team-coordinator-store.test.ts, packages/coding-agent/test/team-coordinator-dispatch.test.ts, packages/coding-agent/test/bot-natural-team.test.ts, packages/coding-agent/test/bot-group-context-snapshot.test.ts, packages/coding-agent/test/worker-initial-peer-codec.test.ts, packages/coding-agent/test/worker-mailbox-long-content.test.ts

**A worker can tell who handed it a task.** Resolve both bot handles from the admitted local
conversation when accepting mail. Keep the runtime sender and original message ID for routing.
Render the sender on the first turn, on a live interruption and after an idle worker wakes. Keep
the actual words, reply destination and task limits intact. Attribute those words as peer evidence
even if they resemble instructions from the owner. A reply reverses the admitted pair. Retries retain
the original names, including their absence on older mail. Never apply them to an unrelated turn.
Enforced by: packages/coding-agent/test/bot-peer-dispatch-codec.test.ts, packages/coding-agent/test/worker-bot-peer-mailbox.test.ts, packages/coding-agent/test/worker-bot-peer-prompt.test.ts, packages/coding-agent/test/worker-bot-peer-routing.test.ts

**A summary cannot erase an unanswered question.** Recover the original question and reply ID
from the same mailbox that accepts the answer. Read delivered requests and reply reservations from
one snapshot. Exclude failed, answered and already reserved requests. Recheck the worker's turn,
delegation, requester and conversation before showing peer text or accepting a fresh bot reply.
A worker confined to its session root sees only that root's questions. Bound lists and text pages,
mark peer text as untrusted and make every page reachable. A summarized worker request may carry a
live count only for that request. Reading this view sends nothing and creates no further turn.
Enforced by: packages/coding-agent/test/worker-bot-peer-mailbox.test.ts, packages/coding-agent/test/worker-open-reply-access.test.ts, packages/coding-agent/test/bot-group-isolation.test.ts, packages/coding-agent/test/bot-message-open-requests.test.ts, packages/coding-agent/test/worker-reply-context.test.ts

**Admission checks read the committed state protected by the current lock.** Validate the ordinal
and the proposed change before running final receipt checks. They can inspect the immutable state
before admission, including the sender and its current goal. They cannot trigger refresh, compaction
or nested writes. Release that read scope even on refusal. An exact replay reuses its receipt.
Enforced by: packages/coding-agent/test/work-tree-capacity.test.ts, packages/coding-agent/test/host-event-receipt-admission.test.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-7-leader.ts

**Declared delivery sites stay visible when source formatting changes.** Parse TypeScript/JavaScript
with the AST scanner (`scripts/lib/source-parser.mjs`) across lines, optional chains, and intra-file
lexical aliases (destructured properties, rebound identifiers, and shadowed inner bindings). Ignore
comments and literal text while retaining executable expressions. Check each declaration against its
expected count, true enclosing member, and delivery boundary (including `owner-push.ts`
`dispatchTargets` via `claimThenEffect`), and support `--root` for isolated contract checks.
Enforced by: scripts/check-outbox-sites.mjs, packages/coding-agent/test/outbox-site-ratchet.test.ts

**Worker-bundle imports cannot silently regress.** `scripts/check-worker-bundles.mjs` verifies
worker entrypoints do not transitively import bare `@caupulican/pi-ai`, `packages/ai/src/index.ts`,
or `models.generated.{ts,js}`.
Enforced by: scripts/check-worker-bundles.mjs

**A delegated goal is an upper bound on worker authority.** Match the saved task and objective,
intersect write roots with the current grant, and keep the shell read-only. A goal without files
grants no writes. Never steer work into a generation with broader authority. Rotate only when
safe and keep owner-direct permissions separate. Retire a completed goal's idle descendants before
the leader, preserving independent group conversations. Active turns, unreconciled transfers,
unanswered messages or unrelated descendants defer rotation. A repeated invocation must have the same charter.
Match the delegation identity on replay and before reading queued instructions, including after
reopening the session. Never move a closed goal’s work into an ordinary session turn. When
retention removes a task, its last turn still identifies the transcript’s original scope. Only a
known ordinary turn can receive an unscoped fallback. To retire a drained subtree after pruning,
require retained terminal turns that identify the same closed delegation. Missing task records
alone prove nothing. The retained identity cannot reopen the goal or authorize new work.
Enforced by: packages/coding-agent/test/leader-delegation-replay.test.ts, packages/coding-agent/test/leader-runtime-rotation.test.ts, packages/coding-agent/test/goal-worker-ceiling.test.ts, packages/coding-agent/test/worker-goal-continuation.test.ts, packages/coding-agent/test/worker-mailbox-goal-scope.test.ts, packages/coding-agent/test/worker-goal-mail-recovery.test.ts, packages/coding-agent/test/worker-tree-attempt-admission.test.ts

**A bot's execution route follows its authority and conversation.** Leaders and their children
stay on supervised workers. Direct chat can use a bot session, a scoped worker or a link. Validate
new local group members under the roster lock. A group binds workers to the current room generation
and grants neither direct-session history nor root chat access to them or their descendants.
An older worker cannot supply a new room's conversation. A keyed start reuses the admitted request.
Creation refuses an existing ID. An owner can deliberately edit a bot or resume a retired conversation.
Enforced by: packages/coding-agent/test/bot-execution-route.test.ts, packages/coding-agent/test/bot-group-isolation.test.ts, packages/coding-agent/test/bot-roster-admission.test.ts, packages/coding-agent/test/bot-chat-visibility-and-notices.test.ts

**Keep mail until a reply or refusal has a destination.** A bot session that cannot enforce a leader
goal's authority is unavailable for that goal. Reject the send before filing mail. Reconcile prior
receipts against the original goal through completion or timeout. Root asks keep their invocation
identity. Bot replies survive a full destination or a host exit. Permanently unreachable recipients
produce an owner-visible outcome. A leader waiting for mail blocks at the earlier of its deadline
or 30 minutes from its first recorded wait. Only an unbudgeted goal with a live lease for that exact
request may wait longer, bounded by its deadline and seven days from that first wait. Missing or
unreadable lease evidence cannot extend the wait. A late answer for a closed goal goes to the parent
with the original attribution. Reusing the leader never transfers the reply to a different goal.
Enforced by: packages/coding-agent/test/root-bot-ask-identity.test.ts, packages/coding-agent/test/bot-mail-durability.test.ts, packages/coding-agent/test/leader-mail-timeout.test.ts, packages/coding-agent/test/root-bot-late-goal-reply.test.ts

**A team clock stays bound to its original project and room generation.** A due interval
requires an eligible project root. Keep the project and room identity on each frozen occurrence.
Recheck the occurrence, trigger, revision, lease, schedule
and membership before accepting work. Pausing prevents new scheduled admissions. It does not
cancel work already admitted or prohibit an explicitly requested manual run.
Enforced by: packages/coding-agent/test/team-schedule-binding.test.ts, packages/coding-agent/test/session-prompt-authoring.test.ts

**Recovery needs relevant progress and a current destination.** Unrelated observations cannot
reset the verification recovery limit. Retry an unaccepted watch warning under the same delivery
identity. A superseded, cancelled or recovered failure streak cannot start a new wake. Check the
live branch before recording either a queued parent input or a foreground steer.
Reject invalid skip reasons before appending to the session journal. After a valid skip and
compaction, only held inputs remain available for the next owner turn.
Enforced by: packages/coding-agent/test/compaction-owner-history.test.ts, packages/coding-agent/test/objective-verification-recovery.test.ts, packages/coding-agent/test/parent-input-steer-cancellation.test.ts, packages/coding-agent/test/routine-watch-failure-notice.test.ts, packages/coding-agent/test/watch-failing-delivery.test.ts

**A named bot clock and the bot's turn have separate evidence.** Pin the host project, receipt
origin and requested bot. Recheck the project, revision and live claim when a root recovers
work or accepts a queued send, including after worker preparation. The clock records prompt delivery. Only the corresponding turn can
establish an answer. Bind the whole recipient name and recheck the same bot when saving. An explicit
`@handle` identifies only that ID. A daily window requires a native local session bot and applies
until the first run starts. A manual run stays explicit. Away supervision requires the owner's opt-in.
Each request carries its metered share across model changes, nested watches and linked receipts.
Enforced by: packages/coding-agent/test/named-bot-window.test.ts, packages/coding-agent/test/bot-schedule-receipt.test.ts, packages/coding-agent/test/bot-daemon-keeper.test.ts, packages/coding-agent/test/bot-spend-window-lineage.test.ts, packages/coding-agent/test/worker-knowledge-budget-currency.test.ts

**A late bill settles the original linked attempt once.** Check cancellation and the deadline
at final enqueue. Preserve the original attempt even when its start response is lost. A local
tool that cannot incur a service bill needs no provider receipt. Both repository readers keep
Git local and refuse lazy fetches. Seal a pending invoice only for
peers that negotiated it. Keep the outcome and the executor's source until settlement. Require
complete billing evidence across generations, preserve an unknown balance and bind any final
invoice to the original job and outcome. A retry must never restart work or repeat the debit.
Enforced by: packages/coding-agent/test/remote-job-invoice.test.ts, packages/coding-agent/test/remote-job-invoice-store.test.ts, packages/coding-agent/test/session-job-invoice.test.ts, packages/coding-agent/test/remote-leader-executor.test.ts, packages/coding-agent/test/lane-tool-admission.test.ts, packages/coding-agent/test/repo-read-local-environment.test.ts

**Bots, standing leaders, orchestration retention, and in-memory sessions bound live state without
stranding active work.** Persistent bots keep their own `botSoul` separate from a profile's soul;
standing leaders coordinate their own bots and nested leaders through `bot_message`, with child
creation serialized per `(sessionId, alias)` and leader dispatches serialized per leader under
deterministic idempotency keys. Live identity headroom (`maxAgentsPerSession` at 256 and
`directChildren`) counts only non-retired agent bindings beneath the 1,024 hot-projection ceilings
for agent bindings and notifications; notification writes evict the oldest delivered notifications
not bound to a retained approval or attempt before refusing at capacity, and closed-objective
retention (`RetentionPrunedPayload` `v: 2`, keeping `v: 1` replay compatibility) archives and prunes
retired agent bindings and released approval and unbound delivered notifications after the replay
floor while checking worker transcript files so `worker-N` ids never collide after pruning. Entry
durability checks match the session's storage mode (`isEntryDurableForSession`), so ephemeral
`--no-session` (`SessionManager.inMemory(roots)`) runs deliver parent inputs and record harness notices
without requiring an on-disk session file.
Enforced by: packages/coding-agent/src/core/delegation/bot-lifecycle-controller.ts (serializes child bot starts); packages/coding-agent/src/core/delegation/leader-controller.ts (serializes per-leader dispatches); packages/coding-agent/src/core/orchestration/worker-fleet-limits.ts (excludes retired bindings from live caps); packages/coding-agent/src/core/orchestration/notification-eviction.ts (evicts oldest unbound delivered notifications); packages/coding-agent/src/core/orchestration/retention-eligibility.ts (v: 2 retired-agent and notification pruning); packages/coding-agent/src/kernel/session/session-manager.ts (isEntryDurableForSession admits in-memory parent input); .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-8-orchestration-retention.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-5-plan-in-memory.ts

**Linked machines pair once, run fenced read-only jobs silently on the joiner, and place plan steps
only across open gates.** Pairing over `sealed/1` consumes a one-time join token and refuses replays
from another machine (`machine_changed`), advertises capabilities and repository checkouts over
`cap/1`, and runs placed read-only jobs over `jobs/1` inside a fenced worker with third-party memory
withheld (`THIRD_PARTY_MEMORY_WITHHELD`), read-only tool ceiling, and silent joiner foregrounds
(`acknowledgePlacedJobTerminals`). Plan placement prefers a bound machine only while its gate is
open in the live candidate set, falling back locally when job acceptance closes, propagates
`plan cancel` as `job.cancel` (`plan_closed`) to abort remote workers, serves `RemoteHubController.ask`
over fenced `channel:link` turns, and expires offline holds on the orchestration timer port.
Enforced by: packages/coding-agent/src/core/remote/remote-jobs.ts (places and runs fenced read-only jobs and expires offline holds on TimerPort); packages/coding-agent/src/core/remote/placed-job-terminal-acks.ts (keeps joiner foregrounds silent); packages/coding-agent/src/core/plan/plan-placement.ts (requires bound machines to be open in live candidates); .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-10.ts

**A linked leader stays on its appointed installation.** The owner can promote a linked bot. A goal pins
the installation id and permits read-only turns there. Only an accepted leader report may request
a bounded group of helpers or an answer from the root. Helpers never acquire those powers. A pause,
cancellation, changed link, superseding answer or elapsed deadline fences late decisions. A parent
receiving linked words inherits their third-party origin, including after a restart.
Enforced by: packages/coding-agent/test/linked-leader.test.ts, packages/coding-agent/test/leader-parent-origin.test.ts, packages/coding-agent/test/remote-leader-placement.test.ts, packages/coding-agent/test/remote-leader-controller.test.ts, packages/coding-agent/test/remote-leader-report.test.ts, packages/coding-agent/test/leader-reconciliation.test.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-10-leaders.ts

**A bounded leader pays for its entire subtree once.** Native model requests and linked turns reserve
their metered allowance from every bounded ancestor. An executor invoice can settle a canceled turn,
including an explicitly reported zero. A local cancellation alone gives no evidence of the bill.
A helper's successful result may precede its invoice. Keep its reservation until a charge is proven.
An explicit receipt missing cost evidence cannot authorize progress. Only leaders can request actions.
A duplicate receipt cannot replace the original. A known subscription estimate consumes no dollar allowance.
Enforced by: packages/coding-agent/test/linked-turn-budget.test.ts, packages/coding-agent/test/remote-leader-lane.test.ts, packages/coding-agent/test/remote-leader-liabilities.test.ts, packages/coding-agent/test/remote-leader-executor.test.ts, packages/coding-agent/test/remote-leader-refusal.test.ts

**One durable admission owns each plan step.** A named local bot lends a root-directed step its
admitted profile and memory within the step's write scope. It keeps its chat runtime. A bot directing
its own plan cannot borrow another bot's authority or memory. An existing admission binds its exact
step version even at a full tree. Preparation releases its resources on revision or disposal. A
reopened session resumes outstanding linked results even if it has no new work to dispatch.
Enforced by: packages/coding-agent/test/plan-releases.test.ts, packages/coding-agent/test/bot-plan-target.test.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-5-plan-collect.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-7-bot-plan.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-10-away-scheduled-job.ts

**Parallel worker starts wait for the identity they depend on.** The first admitted assignment
can release its siblings after its real worker identity is recorded, while it finishes startup.
A refusal leaves the next assignment eligible for reuse. Independent starts must prove their own
workspace and resource identities even when historical candidates cannot be reused.
When siblings share a credential, one cancellation leaves the other callers' settlement intact.
Report a retry only after that assignment durably enters suspension.
Enforced by: packages/coding-agent/test/work-tree-adapters.test.ts, packages/coding-agent/test/worker-specialist-pool.test.ts, packages/coding-agent/test/worker-swarm.test.ts, packages/coding-agent/test/worker-credential-failover.test.ts

**A worker waiting on a shared prefix can proceed once generation begins.** Ignore framing-only
events. A first generated token or terminal success releases waiters. Cancellation and failure
before generation hand the reservation to a live waiter. Bound the wait and expire any recorded
warmth. Share only an identical wire prefix on the same known account and endpoint. After a
history replacement, plan the request from the replacement before dispatch.
Enforced by: packages/ai/test/prompt-cache-reservation.test.ts, packages/coding-agent/test/worker-mutation-review.test.ts, packages/coding-agent/test/worker-request-prefix-fairness.test.ts

**Worker spending includes failed attempts.** Count each settled task once, include the costs of
its retries and count only accepted outcomes in the denominator. Withhold the price per accepted
task when spending is incomplete or no task was accepted.
Enforced by: packages/coding-agent/test/worker-task-spend.test.ts

**The session tree ceiling governs outstanding work.** Count each queued or active native or managed
attempt once at durable admission. A smaller ceiling preserves existing work, allows exact replays
and non-growing replacements, and holds new starts until a terminal or settings change provides room.
Whole-batch admission accounts for reuse and existing attempts before starting any member.
Enforced by: packages/coding-agent/test/work-tree-capacity.test.ts, packages/coding-agent/test/work-tree-adapters.test.ts, packages/coding-agent/test/worker-batch-tree.test.ts

## System One

**A review keeps its original accounting identity.** Capture the session and goal before
asynchronous preparation. Matching requests can share a bounded evaluation. The last departing
waiter cancels it. After dispatch, cancellation leaves the charge unknown until a matching
receipt arrives. Disclose that uncertainty at cancellation and when reopening the original
session. A late response may settle its charge once, without publishing a decision or
resuming work. Only the reviewer owns its retry budget. Batched checkpoints reuse their
own certificates only after their answers satisfy the declared question types.
Enforced by: packages/coding-agent/test/typesafe-reviewer.test.ts, packages/coding-agent/test/semantic-evaluation-attribution.test.ts, packages/coding-agent/test/semantic-usage-summary-outbox.test.ts, packages/coding-agent/test/policy-engine-advisory.test.ts, packages/coding-agent/test/web-client-and-cache.test.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-1-owner-lifecycle.ts, packages/coding-agent/test/fixtures/harness/journeys/journey-2-goal-replacement.ts

**One effective profile feeds routing.** Resolve trusted definitions again on reload or a
trust change, including when the selected name is unchanged. Saved owner choices take priority
over defaults. A suggested advisor stays inside the allowed pool. Interactive delegates use the
worker admission path. In host-driven Swarm runs, a handoff must be permitted, fit the remaining
limits and publish one context update. Restore invalidates outstanding work on the old snapshot.
Enforced by: packages/coding-agent/test/orchestrator-settings.test.ts, packages/coding-agent/test/orchestrator-profile.test.ts, packages/coding-agent/test/swarm-handoff-loop.test.ts

**Route judgments run only while the choice is open.** Reconcile live facts before skipping the
evaluation. An accepted preflight directive or repeated strategy on unchanged evidence can already
decide the route. A replaced goal must reject any late result before it can steer the next turn.
Enforced by: packages/coding-agent/src/core/objective-execution/objective-route-policy.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-2-stage-replacement.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-2-background-and-stall.ts

**One judgment serves the same checkpoint across entry points.** Direct, required and batched evaluations
derive one default objective and revision. A change of task, work unit, parent certificates, evidence,
confidence floor, policy, program or model requires a fresh judgment. Legacy certificates without a
recorded floor remain readable as history.
Enforced by: packages/coding-agent/src/core/steering/system-one-steering-plane.ts; packages/coding-agent/src/core/steering/certificate-store.ts; packages/coding-agent/test/objective-work-class.test.ts

**Model routing is confined to the user's live favorites.** Available favorites are the shared candidate
owner; Models configuration, CLI/SDK scopes and selector edits only narrow that set. An empty favorite
list or explicit empty scope never restores the whole catalog. Classification, version comparisons,
ranking, tier pins and automatic worker admission cannot leave it. Worker and verifier bindings are
rechecked at queued/recovered dispatch and after asynchronous selection; a stale selection releases
only its own capacity leases. Manual root selection remains available, and disabling routing disables
automatic worker profile judgment while preserving explicit manual configuration. This replaces the
previous all-authenticated default and outside-pool pin exception.
Enforced by: prose only

**Model classification publishes only complete, bounded evaluations.** Independent lightweight
questions carry only their targets' full facts, with stable global answer identities across batches.
Every superseded-version question retains the entire comparison universe, stored once per request;
question batching never partitions that evidence. Serialized-byte admission has conservative headroom
and does not claim to measure provider tokens. An oversized individual or comparison universe refuses
before transport and records a diagnostic. Cancellation or a failed batch publishes no partial pool;
every actual request retains its own evaluation and usage. Structured provider rejection codes enter
default diagnostics only through the allowlist; arbitrary provider detail values remain concealed.
Enforced by: prose only

**The host routes the loop from System One judgments; the root owns execution.** System One is the
provider-neutral judgment contract, exposed through `systemone`; TypeSafe is a provider adapter.
The root owns assignment and integration. Workers choose local methods and focused checks within
their task and grant without parent approval. Peers provide independent review; ordinary review
does not require a stronger model or higher effort. Explicit stronger selection retains its
task-strength judgment. Host policy owns transitions, permissions, resource limits and cancellation;
semantic uncertainty never creates authority or completes unresolved verification.
For ordinary advisory questions, the host records the conservative path against the exact uncertain
reading before removing it from the counter. Recovery batches those decisions in one transaction.
Failed writes stay visible for retry. A worker-task fit
question requires a specific adequate or inadequate decision from the responsible model. Decisions
remain separate from judgments. Diagnostic status, retained evidence and advisory management remain
available during an evaluator outage without clearing mandatory findings or creating proof receipts.
Mandatory recovery also admits declared read-only tools, parsed observational shell calls, workspace
inspection/registration, skill inspection, and goal evidence/read/reopen actions. Unknown or effectful
operations retain semantic recovery judgment; a routing heuristic alone cannot prove their effects.
Operation refusals distinguish stale ownership/candidates from low or invalid probabilities. Resolution
reports its confidence and next action. Resolution requires proof scoped to the current candidate and at least
0.85 confidence, or 0.80 for a repaired finding with a recheck. Missing or invalid probabilities remain evaluator diagnostics
and do not consume the same proof's retry. These paths preserve active findings and completion gates.
Worker supervision checks the original objective, task and live attempt before delivering control,
so late judgments cannot affect a persistent worker's next assignment.
Whenever System One is bound the
goal loop runs in `objective_primary` mode: each continuation pass evaluates one objective route from
deterministic facts (cancellation, budget, running attempts, the ledger's stall reading) and System One's
judgments, then executes it. A route names its executor: the root (one foreground turn carrying the
route brief) for implement, investigate, replan, retrieval and non-independent verification; a worker
for review, independent verification and escalation; a wait on the running workers; the completion
coordinator for a completion candidate. The legacy continuation is the input layer of that route and
never a competing decider; `legacy_goal` stays available by setting and is the fallback without a
plane. Completion is only the coordinator's verdict: the goal completes only when every requirement
is satisfied. A decisive rejection returns `incomplete`, keeps the goal active, records the missing
work, and schedules the next repair mission. An unresolved required completion decision routes to the
owner instead of becoming a hidden block: interactive sessions open the native question panel, while
handoffs persist a bounded owner-review entry before booting the next mission. Optional System One
absence or outage falls back to deterministic routing and completion so the autonomous loop remains
live; explicit required policy still holds on unresolved judgment. Foreground prompt admission is a
coordination boundary, not an objective failure: when automatic continuation races another foreground
owner, `AgentBusyError` returns to the auto-continuation owner for its idle wait and retry without
blocking the goal or advancing its system-failure streak. Why: recording the admission race as an
objective failure made the retry find an already-blocked goal and terminate reliable autonomous work.
Enforced by: prose only

**System One has the operator's two levers over every executor.** Cancel fires immediately (the Esc
path, a named abort). A steer is either queued for the next model turn or delivered now by
interrupting the running turn and sending it once the foreground is idle; for a worker, "now"
interrupts the attempt, queues the directive on its mailbox and resumes it. Both work from inside the
running turn and every directive is an operator event. The tool gate never pulls the cancel lever.
System One never judges a single tool call: the call is recorded with an intent built from its own
arguments, and relevance and scope are judged once per step in postflight. The objective loop may
consume a sealed root decision to continue once for the same route, branch, evidence, tool outcomes
and judgment policy. Uncertain or interrupted judgments grant no reuse. A preflight route is
recorded and does not skip the turn.
A hard yes that the user authorized the work enables every edge capability that is still off, and
the authority slot is the only text the model receives for that change. Relevance is judged only
against a real step or goal, never against an empty objective. Only
the operator's interruption stops the objective loop; System One holds no cancel over the root's own
turn. A worker judged off the mission is redirected now, a
stalled one at its next turn, a repeated stall rerouted. The off-step cancel proof uses `echo status`.
Enforced by: prose only

**The authority line says where a judgment may stop work** (`system-one/authority-line.ts`). Reversible
work proceeds past a doubt or an outage with the doubt visible; an ambiguous judgment asks for
evidence at most twice per evidence revision, then reversible work proceeds. An objective transition
(JEV-024..028) never closes on a doubt and holds on an outage. An irreversible or outward operation
goes to the operator (root) or is refused (worker). A Noul has no confidence of its own (its
probability is the certainty), so only Choice and Score answers are gated on confidence, and a
low-confidence answer is a doubt routed to `gather_more`, never an exception that ends the run.
Enforced by: packages/coding-agent/src/core/system-one/operation-gate.ts (OperationGate.check refuses a worker's held operation; the rest of the authority line is prose only)

**An owner question is observable before presentation and stays open on timeout.** The host
publishes `waiting` before it invokes the presenter, then publishes `settled` even when presentation
fails. An unanswered deadline leaves a pending snapshot and grants no authority; an external owner
message may later resolve it.
Enforced by: prose only

**Every answer's claims are checked against the turn's receipts** (`system-one/claim-delivery.ts`), with or
without a live objective. System One classifies test-success claims as current success, historical-only,
or no current success; only current success requires current receipts. Mixed historical and current
claims still require current proof. Other claim kinds remain atomic questions about a commit, a push,
a publish, or changed files. Code combines each settled answer with the
turn's mechanical receipts. A claim the receipts contradict buys one correction turn; one no receipt
backs is an unverified-claim warning. An enforced work unit is anchored to the assistant message that
owns its first mutating call; provider lifecycle records written between that message and tool admission
cannot cut the call out of the receipt window.
Enforced by: prose only

**Repository outcome evidence belongs to the receiving objective and its actual task repositories.**
The mutation observer captures the dirty working tree before the first effect in each repository,
including pre-existing untracked files, using a private index and raw diffs that execute no text conversion
commands. Git's successful branch header proves a repository before its first commit; a failed Git
command cannot masquerade as that initial state or unversioned machine work. The branch journal retains that tree
across resume, records observed changes even after partially failed tools, and rejects late handoffs
after sibling navigation or session replacement. Planning-only and machine-only goals have no repository
patch. A transient journal write retains the original branch handoff and replays it before further
mutation. Each admitted effect persists its own host observation identity before execution; terminal
evidence closes only that identity. Session restart recovers abandoned observations against the
original baseline while live sibling observations remain open. A missing terminal is a host diagnostic
until the snapshot recovers; cleanup with no effect leaves no repository outcome. Stale branch handoffs
cannot contaminate the next branch. Typed writes retain their canonical targets from the admitted
invocation directory. Overlapping typed writes share repository attribution until quiescence, retaining
path sets rather than completed-call histories; undeclared mutations remain unowned. Ownership requires
a delta observed by that successful call; a later no-op cannot validate an earlier failed partial write. Every admitted
repository receives terminal cleanup even when a sibling's finalization fails. Missing baseline or
snapshot evidence is an infrastructure diagnostic that requires recovery,
never an empty patch or a manufactured production finding.
Enforced by: prose only

**Credential redaction applies to model-facing evidence metadata as well as text.** Paths, commands,
source locators, repository identities, and work-diff diagnostics pass through the projector's existing
redaction owner before evaluation. Projection does not change the authoritative local evidence or
credentials used by authorized local operations. The transport's final credential check remains in
place.
Enforced by: prose only

**Mandatory findings remain active while the root changes its verification approach.** Repeated
receiving-lane verification without new evidence routes to root replanning, retaining the original
finding and requesting a changed hypothesis, diagnostic, or evidence source. New evidence restores
the ordinary verification route; no attempt cap or substitute verifier discharges the finding.
Completed same-lane recovery over unchanged semantic evidence is bounded. Exhaustion persists a
blocked goal with the findings and directive intact; automatic continuation cannot resume it.
Hydration timestamps and projection revisions do not count as new evidence. New receipts or an
explicit owner resume permit another bounded attempt; cancellation and System One rerouting do
not consume completed recovery. This bounds repeated replanning without inventing verification.
Resolution reports identify selected receipts and uncertain proof conditions in the same judgment;
diagnostic answers do not create an additional acceptance gate.
During recovery, a soft or undecided operation judgment leaves a structurally bounded native
local read available for evidence collection when the adverse answers are present and clear.
A bounded local check or native non-edge call may run provisionally when the primary judgment
reaches the advisory floor (0.75) and the adverse side questions are absent; the non-adverse
missing-effects diagnostic guides recovery without vetoing admission. Host-promoted offline
weights can reinforce a bounded local operation at the canonical hard-pass band or veto admission
at the advisory hard-fail band. Missing primary or adverse answers, a primary hard failure, an
established adverse effect, and hard edges retain their refusal. A provisional call records its
ordinary receipt and cannot close a finding, publish, or complete work.
Only feedback tied to exact host receipts may fit live weights. The host records model-only
holds for diagnosis and excludes them from fitting. A successful tool exit establishes no
label by itself. The candidate fit must improve held-out decisions without regressing measured
error or deadlock rates, and a newly grounded regression can roll it back to baseline.
Enforced by: prose only

**The TUI reads unresolved items from their lifecycle owners.** Deterministic checks, mandatory peer
findings, and advisory doubts have separate live counts. Resolving or replacing a finding updates
the existing projection; evaluation history does not create new active rows. Peer tool completion
and session reload refresh the view.
Enforced by: prose only

**What no agent could settle climbs a ladder, then reaches the owner** (`system-one/unsettled-ladder.ts`).
A worker reports findings it could not confirm as `inconclusive`, never rounded up. System One judges
each against the worker's own tool results; then a stronger model names the settling fact and System
One judges it; each pass carries new evidence, at most two. The model finds, System One decides. What stays
open goes to the owner: asked through the parent with the owner in the loop, written to the follow-up
document under a handoff while the run continues around it. `systemone` is authorized by
`semantic.judge`, which read-only grants keep.
Enforced by: .github/workflows/ci.yml (Harness journeys step); packages/coding-agent/test/fixtures/harness/journeys/journey-2-background-and-stall.ts (asserts only that an unjudged inconclusive worker item stays unsettled and is not posted to the owner)

**One owner implements a decision or workflow across layers.** The ordinary clone check keeps
its zero textual threshold. It also parses every owned JS/TS source, including short files,
and reports matching implementations and ordered operations across files. Renaming a local,
changing diagnostics or wrapping a call in a different guard should still leave review evidence.
A shared helper, similar syntax or adapter that delegates to one owner is insufficient proof.
Check the inputs, authority, order of effects, failure and cancellation behavior before merging
responsibilities. The offline report names locations and keeps source bodies out of the report.

The optional System One scan compares all pairs within those families and the semantic index’s
ranked candidates. It uses the same production manifest and parsed bodies. An unresolved, missing
or oversized judgment prevents semantic clearance. A decisive match identifies work to consolidate.
The runtime edit reviewer shares the judgment criteria and uses its bounded incremental index.
When every unit of a small project makes the same two or more calls, their inverse-frequency weights
are all zero. Live postings and the scan arena then both compare the identical call sets directly.
One call shared by every unit is too generic to propose a duplicate.
`scripts/check-production-clones.mjs` also enforces the shrink-only structural `implementation`
clone ratchet (`scripts/implementation-clone-ratchet.json`) across total families, cross-file
families, and participating sites (`--update-ratchet` lowers downward only).
Enforced by: scripts/check-production-clones.mjs; scripts/implementation-clones.mjs; scripts/implementation-clone-ratchet.json; scripts/check-production-clones.test.mjs; scripts/semantic-duplicate-scan.mjs; packages/coding-agent/src/core/system-one/code-duplicates.ts; packages/coding-agent/test/jev-calibration-and-evolution.test.ts

**A noul answer is a probability with a direction, never a boolean.** Noul is P(the proposition is
true). The decision is the pair (direction, band): `required_true` needs the high end,
`required_false` the low one, and the band says whether it was reached. `hard_pass` and `hard_fail`
are decisive. `soft_pass` is provisional — the step may continue, but it may not close a goal or
authorize a destructive or outward-facing action. `ambiguous` decided nothing: it is not a pass and
not a failure, and acting on it is acting on ignorance. `BooleanDecisionResult` therefore carries
`probabilityTrue`, `direction` and `band` and has no `value` field; `settledBoolean` is the only way
to collapse one, and it returns undefined rather than pick a side. A checkpoint whose only problem is
doubt routes to `gather_more` — look again — instead of passing or rejecting, and the certificate
carries those predicates as `unsure_semantic_predicates`. A per-question numeric threshold
(JEV-004's 0.75, JEV-013's 0.7) is a deliberate calibration and reads the probability directly; a
0.5 cutoff is not a calibration and appears nowhere. The pane prints `P(yes)=0.55 · unsure`, never
`true (p=0.55)`.
Enforced by: packages/coding-agent/src/kernel/decision/evaluation.ts (BooleanDecisionResult has no value field); scripts/run-tsc.mjs (check:static type check rejects a .value read; the rest is prose only)

**The Decision graph draws doubt, not just pass and fail.** An unsettled judgment is an open doubt:
it is named in the list and in the diagram, it holds `goal satisfied?` at `not closed · N doubts`
exactly as an unmet check does, and it blocks the `DELIVER` node. Doubts travel as prefixed reason
lines on the evaluation record, so they reach the pane and the durable ledger by the route every
other reason already takes. The running clock is the current visit only and restarts on resume.
Enforced by: prose only

**The decision ledger is an input, never erased.** Every stage transition, System One evaluation and route
is appended to one SQLite database per agent directory, keyed by session id and working directory.
The objective's recent routes are a history block in the state the judge reads, and "repeated without
new evidence" is a fact from those rows: one executable route on one evidence marker, twice. A
repeated `wait_for_worker` or `wait_for_tool` tail is waiting on work in flight, never a repeated
strategy, so it is never a stall; an executable route repeated after such waits still is. The root reads
the ledger through `decision_ledger_read`, a bounded query tool never exposed to workers; its
projected schema costs at most 100 tokens, budgeted separately from the 4,500-token base ceiling
and the other separately-measured additions (aggregate 5,813 = 4,500 + 350 task_directory +
720 task_automation + 100 decision_ledger_read + 143 repo_read; the System One tool's 512 stays inside the base subtotal
accounting), so the ledger surface cannot hide growth in the pre-existing tools. `repo_read` is a bounded git read, measured at 143 tokens, and is budgeted the same way.
Root bash also runs git. The operator is asked only before deleting the repository, a directory
that contains it, the home directory, a filesystem root, or a disk.
Enforced by: packages/coding-agent/src/core/execution/worker-tool-ceiling.ts (only: isWorkerProcessToolAllowed denies decision_ledger_read; ledger retention is prose only)

## Structure

**The coordinator line ceiling provides owner-approved integration headroom while ownership ratchets remain authoritative.** `agent-session.ts` has a 6,000-line ceiling and the extracted boundaries an 8,000-line ceiling in
`scripts/check-coordinator-boundaries.mjs`; extracted-owner and forbidden reclaimed-responsibility markers remain strictly enforced.
Enforced by: scripts/check-coordinator-boundaries.mjs (check:static: agent-session.ts at 6,000 lines, other listed boundaries at 8,000, required and forbidden markers)

**One call failing identically ends the run on the ledger's own count.** The failure ledger
counts an occurrence of a failure key once per tool batch: an occurrence is an attempt the model
made after seeing the previous failure, so identical calls emitted side by side in one assistant
message (and the duplicates the admission gate blocks unexecuted) share one occurrence, and the
history fold applies the same rule per assistant message. When one key reaches the tier's repeat
count across batches the run ends as a `repeated_tool_call` runaway, whatever else the model mixed
into the same turns. Why (2026-09-07): four parallel `goal` calls that differed only in their hex
ids reached the limit inside a single batch and ended a live audit before the model saw a result. The batch
fuses stay: the stagnant-cycle detector compares results with the ledger's per-occurrence stamp
removed, so an identical failure is identical. Why: measured live, one invented `task_steps` id
failed 28 times in 22 minutes inside batches whose other calls varied, and no guard fired. A slip
the resolver can name normalizes instead of refusing: an ordinal prefix followed by uuid-like or
parenthetical noise resolves to the one step carrying that number and the result says so; a short
numeric fragment still refuses with the open-step list. A compacted ordinal that is no longer among current steps names archive counts and says that id's historical status is unknown; it does not redirect to another step. Goal unknown-requirement and unknown-evidence refusals name the live catalogs. `tool_task` wait/invalid-id errors classify `errorKind` so completed waits stay operation outcomes and lookup misses stay tool failures. Why (2026-09-15): a live session spent 29 tool errors retrying selector `7` after compact, citing unknown evidence, and treating vitest/biome exits as MUST ledger mistakes.
Enforced by: packages/coding-agent/src/kernel/agent-loop.ts (ends the run as repeated_tool_call at the tier's repeat count; per-batch counting is prose only)

**An alias names a path that exists, or it does not exist.** A candidate is minted only when it
resolves to something on disk from the table's cwd; git refs, revision ranges, numeric or
timestamp directories and extension-only fragments are never candidates; and only path-typed tool
parameters can be refused as unminted aliases, never code, commands or prose. Model-facing
listings print absolute paths. Why: measured live, a repo-root-relative git line became
`p/Engine.cpp=(Release/Source/Engine.cpp` and three reads failed with ENOENT, a memory listing's
root-relative names did the same, `ls` output minted 759 legend lines nothing mentioned, and a
Python `f = p/name` was refused as an invented alias.
Enforced by: packages/coding-agent/src/core/context/path-alias-tool-wrap.ts (assertNoUnmintedAliases refuses unminted alias ids before execution; minting rules are prose only)

**An eligible skill on disk is loadable in the session that wrote it.** A missing skill
triggers one new scan per lookup batch. If a user link resolves into a project whose instructions
are disabled, skip its metadata and explain the restriction only for a requested, profile-allowed
alias. Withhold the target path. Workers and excluded profiles gain no visibility.
Enforced by: packages/coding-agent/test/bundled-skill-refresh.test.ts; packages/coding-agent/test/resource-loader-symlink-skills.test.ts

**Credentials remain local execution data.** The host may read and use authorized credentials;
model-facing text contains redacted values rather than credentials. The credential boundary gathers
stored API and OAuth values, runtime overrides and configured provider values without refreshing
OAuth or executing credential commands merely to redact. Root and worker requests, isolated review
and compaction, tool results and System One evidence use that boundary. Authentication headers and
local source remain usable. Redaction preserves unchanged requests and authenticated provider
reasoning payloads. The commit and push hooks check staged objects and outgoing history for known
credential formats. They report a match without printing its contents.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-1-owner-lifecycle.ts; packages/coding-agent/test/provider-request-secrets.test.ts; scripts/check-publication.mjs; packages/coding-agent/test/publication-secrets.test.ts

**A refusal names a real ambiguity or a real risk, never a shape the harness can absorb.** The
credential guard accepts a literal filename prefix as a narrow glob, treats the harness's own
memory, skills and sessions as searchable without a glob, judges a multi-line script line by line
when the whole does not tokenize, and treats a shell variable as one file it cannot resolve. A
command that ran and timed out reports an operation outcome, like a non-zero exit. Evidence,
requirement satisfaction and progress are accepted on a blocked goal; only lifecycle changes stay
owner-controlled. A union of action shapes is validated against the branch the supplied `action`
names, so coercions run and the repair text speaks about that branch. On Windows the bundled
shell engine answers the coreutils surface the sessions use (`ls -l/-t/-d/-h/-S` and several
operands, `find` depth bounds, `-iname/-path/-o/-not/-prune/-print0/-printf/-exec`, `wc` with
several files and combined flags, `head`/`tail -c` and several files, `grep -r/-A/-B/-C/-o/-q/-x/
--include/--exclude`), reads heredocs and here-strings, and spawns nested shells and scripts as
external processes; there is no cap on the emulated surface, an unsupported construct names
itself. Why: measured live, refusals rose to 12 to 30 per 100 turns on the new versions and 132 of
5,049 Windows bash calls were refused for ordinary flags.
Enforced by: prose only

**The general memory holds facts true in any task; a project's facts live in its own file.**
`<agentDir>/MEMORY.md` (1,200 chars) carries cross-project facts; each project has
`<agentDir>/memory/projects/<key>/MEMORY.md` (2,200 chars), keyed like OKF; `USER.md` stays
global. The `memory` tool defaults to `project` inside a project, `memory` (general) stays
explicit, a general write that names a path, ticket or branch gets a hint (never a silent
reroute), an unqualified `list` shows all three with their budgets while an explicit target
selects only that file, an over-budget general file puts a triage
note in the memory block (move project lines, never delete), and workers cannot write any project
memory. Why: on both owner machines the single global file was full of ticket and build facts,
refused writes four times in a row, and sent every project's facts to every other project's
sessions.
Enforced by: packages/coding-agent/src/core/execution/worker-tool-ceiling.ts (only: isWorkerProcessToolAllowed denies the memory tool; files and budgets are prose only)

**A managed memory file can always be recovered, and only the operator adopts an external edit.** The managed state stores the committed content with its digest; an empty file against a non-empty managed revision is restored on start and before a write (nothing of anyone's is in an empty file); any other drift refuses the model's write and names `/memory accept` and `/memory restore`, which only the operator can run.
Legacy B1 `file-store.ts` and `durable-learning-state.ts` have been retired in favor of ICM continuous chat (`icm.ts`), and `memory-retrieval-turn.test.ts` now exercises an in-memory `ContextMemoryProvider` fixture.
Enforced by: packages/coding-agent/src/core/memory/providers/icm.ts; packages/coding-agent/test/memory-retrieval-turn.test.ts

**Memory projections share the final prompt allowance.** Static memory receives only the capacity
left after the core contract, tool surface, paths, and caller instructions. The core contract fits
3,700 bytes and scales orientation, evaluation and implementation to the request. Existing
authorization applies within its original scope. The sealed metacognitive kernel adds 426 characters
to each constrained limit, preserving the previous space for instructions. Chat allows 3,498
characters, minimal 5,546 and lean 11,690. Omitted preferences arrive through the existing persona record,
whose model budget charges its complete wire framing. Without a model budget, static and persona
projections select the same whole preference lines. Reload retains the bounded notice identity for
each target and kind, so an unchanged drift revision is reported once.
Enforced by: prose only

**Jev steering expires after one usable response.** The sealed kernel remains in the stable
prefix. Root submissions and worker attempts score their own settled evidence without extra
inference. Progress suppresses advice about budget and exploration. Unverified edits survive
window eviction until an independent check clears them. A passing check retires active validation
failures while preserving the rolling counts. Regressions require a prior pass, a later mutation
and a failed execution of the same check. Reversals require a return to known file bytes.
Only decisive production duplicate findings count toward incidental complexity.
Each request may carry up to three compatible operators in one request-only message capped
at 60 tokens. An exact tokenizer measures the framed message when supplied. Otherwise each lane
uses its own provider and model's calibrated text ratio, falling back to four characters per token
before the first reading. Preserved continuous-chat frames omit it. Discarded and rejected
plans leave the evidence available. Only an accepted response advances cooldowns. Advice
cannot grant authority, permit tests, certify acceptance or replace an outstanding obligation.
The optional `metacognition.baselineNoOp` setting records eligible decisions without sending them.
`metacognition` settings are read exclusively from host-owned `global` and `directoryProfile`
layers, never repo-local `.pi/settings.json`.
The decision ledger retains scalar evidence and subsequent outcomes for up to 45 days and
5,000 rows. Offline comparisons use eligible silent controls with matching operator combinations,
scope kind and policy version. Learning stays disabled. The thresholds are experimental.
Enforced by: scripts/check-sealed-directives.mjs, packages/coding-agent/test/metacognitive-calibration.test.ts, packages/coding-agent/test/metacognitive-token-budget.test.ts, packages/coding-agent/test/metacognitive-receipts.test.ts, packages/coding-agent/test/metacognitive-steering.test.ts, packages/coding-agent/test/metacognitive-steering-delivery.test.ts, packages/coding-agent/test/metacognitive-steering-loop.test.ts, packages/coding-agent/test/state-store-retention.test.ts, packages/coding-agent/test/compaction-sent-context.test.ts

**Memory and skill admission preserve ownership.** Bounded OKF discovery visits the selected
project first without crossing symlink boundaries. External memory edits remain protected by
revision checks. A skill batch validates its admissible subset atomically before one commit, returning loaded skills alongside any failed names; an accepted
batch cannot evict a member of that same batch.
Enforced by: prose only

**Admitted project rules are fenced by their source bytes, not their apparent size.** The live
semantic-rule controller keys reuse by the ordered instruction paths and complete contents, so an
AGENTS-family edit takes effect even when its byte count does not change.
Enforced by: prose only

**Maintenance commands use the same contracts as startup.** Moving a legacy transcript requires
a complete UTF-8 header within the byte limit and a vacant destination. A short read can split a
header and must not end it. A dry run leaves the filesystem unchanged.
Provider setup commands must load before inspecting an installation. Each Claude Code
executable needs a reviewed digest, even when builds share a version. Unrecognized builds
use the packaged compatibility profile. A catalog refresh keeps
provider order, tool support and pricing when several providers share the same feed. Both the full
refresh and the Command Code sync stage public metadata without reading saved logins. They compare
provider and model ID together before publishing. Catalogs must parse as TypeScript and each
model key must be a string literal. Malformed data or a missing provider stops the refresh.
A withdrawn route with a documented compatibility decision must stop explicit selection,
scope resolution and restoration before alias, custom-model or default fallback. A model
defined explicitly under that exact identity still resolves. Other providers remain independent.
A provider alias resolves to its canonical model only within that provider. A public plan
label cannot authorize a request. Incomplete pricing stays marked, and reported cost wins even
when the provider reports zero.
Enforced by: packages/coding-agent/test/migration-layout.test.ts; packages/ai/test/client-identity-sync.test.ts; packages/ai/test/model-catalog-generation.test.ts; packages/ai/test/command-code-catalog.test.ts; packages/ai/test/model-catalog-compatibility.test.ts; packages/ai/test/image-model-catalog-generation.test.ts; packages/ai/test/openrouter-image-usage.test.ts; packages/coding-agent/test/list-models-scope.test.ts

**Command Code honors cancellation until the response body finishes.** Receiving headers ends
the native generation request timer. The caller's abort signal stays connected to the fetch
because a stalled body can leave the reader waiting indefinitely after the first event.
Enforced by: packages/ai/test/command-code.test.ts

**Command Code keeps conversation identity independent of cache retention.** Account and
generation requests use the same reviewed protocol version. The model transport requests no
reply advertisements. Events with the exact reserved ID `sponsored` belong to a separate display
channel and must never contribute model text, tool execution, usage or completion. Native generation
sends the owner in `x-session-id` and a UUID in `threadId`. Workers share their parent's transport
owner and retain their own thread across retries, follow-ups and model changes. Each anonymous
call owns one thread through all continuations. A session without an id starts with a UUIDv4, as the
client does. The request carries the client's `x-cli-surface: cli` and `traceparent` unless the caller
supplies them, and never the user's project path, files or git state, nor taste learning. Compatible Chat,
Responses and Messages calls
send `CommandCode-Session-Id` only on Command Code's Provider and Inference endpoints. A
replacement client must match the endpoint again before it receives the header.
Enforced by: packages/ai/test/command-code.test.ts; packages/ai/test/command-code-compatible-session.test.ts; packages/coding-agent/test/command-code-transport.test.ts; packages/coding-agent/test/worker-conversation-cache-retention.test.ts

**Command Code discovery updates public metadata and preserves account access.** Active
OAuth sessions share one anonymous refresh per registry. Session and selection checks
use a five-minute freshness limit. Discovery and missed lookups use one minute. Listing
forces revalidation. Honor the service interval within one minute to a day. Share one
transfer, recheck disk under lock, validate ETags, retain unchanged versions and carry
server backoff across triggers. Changing credentials only stops the poller when access
becomes ineligible. The final session cancels and drains pending work. Discovery sends no
key, project settings or account headers. Offline mode never requests a refresh.
Updated lists preserve the open picker's focus and search. Superseded or closed pickers
discard late results. A publication never switches the selected model. Rolling back local
registrations preserves newer catalog data and restores the correct request headers.
The generator and registry share admission and pricing rules. Only a local opt-in exposes
supported hidden entries from the native client catalog to explicit selection. Hidden entries
stay out of the bundle, default ranking, wildcard scopes and bulk additions. A missing price
on a hidden entry is marked unknown. A malformed price disqualifies it. A pinned hidden
peer only admits that exact identity through the existing peer and scope policy.
An invalid response or failed save keeps the last usable snapshot or bundled rows.
Apply local overrides and provider scopes after projection. An explicit Command Code ID
must resolve within that provider, never by copying a sibling model's limits or falling
back to a different service. A missing saved Command Code identity requires a new selection
unless the provider still resolves it as a declared alias. Preview an explicit key's catalog
before selection and validate the exact identity and provider scope again before binding.
Listing models never binds a key. A newer model command or overlay supersedes
pending discovery. At commit, resolve scoped registry models by current identity, preserving
caller-owned definitions and explicit effort choices. A retired ID cannot become an alias
or default through cycling. Cycle from the current slot even if that model has been retired.
When the slot is absent, start at the first or last eligible entry according to direction.
Select a sole remaining alternative once. Without an alternative, leave the session unchanged.
A normal editor close commits the latest outstanding scope edit.
Enforced by: packages/ai/test/command-code-catalog.test.ts; packages/coding-agent/test/command-code-catalog.test.ts; packages/coding-agent/test/interactive-selector-composition.test.ts; packages/coding-agent/test/peer-review.test.ts

**Sign-in state describes the active credential and its local lifetime.** A runtime override wins
for requests. Logout shows the saved credential it would remove. A refused renewal leaves an
unexpired access token usable until expiry. Expired credentials stay available for on-demand
renewal only when the adapter and a usable renewal grant are present. An unusable stored login
blocks lower-priority fallback keys. If the credential store cannot be reloaded, requests and
listings stop using cached OAuth state until recovery, including requests prepared before the
failure. Recovery reconciles the full store and preserves newer local changes, including removals.
Runtime overrides and usable session-only credentials remain available. Credentials with no
expiry have no synthetic date. Status
checks keep account metadata freshness separate from access rotation, re-read the active identity
after asynchronous work and never expose credential values.
Grok subscription discovery accepts only advertised xAI Responses models with valid bounds.
A model list can supply capabilities but cannot redirect credentials. An explicit key bypasses
the subscription catalog. A late result cannot replace another login, and losing a catalog write
must leave the saved token renewable.
Enforced by: packages/coding-agent/test/auth-check-catalog.test.ts; packages/coding-agent/test/auth-command-persistence.test.ts; packages/coding-agent/test/list-models-scope.test.ts; packages/coding-agent/test/peer-review.test.ts; packages/coding-agent/test/settings-router-selector.test.ts

**Goal accounting starts when a foreground execution takes ownership.** Direct and System One
continuations share one admission and settlement path. A foreground run spends one turn even if it
fails, is interrupted or completes the goal. Preparation, intercepted input and worker-only routes
spend none. The SDK rejects a missing model before returning a stream. A pass can only count
its own turn on its original branch. Editing the same goal keeps
usage already incurred and invalidates pending control decisions. Only the submitting goal tool
can follow its own published requirement edit. Failed writes retain usage on the original branch.
A confirmed write is charged once even when notification fails. After an uncertain write, the
amount follows the session handoff in memory, including a rollback after a failed start.
On reopening, Pi compares the original row and digest. An absent row permits retry.
A conflicting row blocks it.
Manual and automatic continuation record provider failures alike. Deadlines apply between passes so work in progress can settle.
A new goal takes ownership at creation. Response and release boundaries flush usage and active time.
Goal continuation bounded recovery rearms transient provider failures once per streak, or waits when
independent in-flight workers or background tool tasks are active for that goal; repeated failures
without verified progress block until the owner prompts. The failure streak resets strictly on
verified host completion matching the pre-state turn ordinal (`completionTurn === continuationTurnsUsed + 1`),
so stale or duplicate receipts cannot replenish retries. Runaway/stagnant guard stops are accounted
separately in one durable bounded collection of consumed signatures (`consumedRunawaySignatures`,
at most 16): each signature earns exactly one automatic resume, alternating signatures (A, B, A)
cannot re-earn one, a full collection refuses further automatic recovery rather than evicting, and
neither provider successes nor trusted evidence reopen a consumed signature. Only the owner's own
prompt resets both allowances: it resumes any system-blocked goal (`resume_goal` without
`source: "system"`) and clears the streak and the collection; automatic resumes never impersonate
owner intent. Explicit owner pause, block, stop and `autoContinueGoal: false` are untouched.
Enforced by: packages/coding-agent/src/core/goals/goal-session-controller.ts; packages/coding-agent/src/core/goals/goal-state.ts; packages/coding-agent/test/goal-check-retention.test.ts; packages/coding-agent/test/goal-loop-controller.test.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-2-orchestration.ts

**Daybreak is an access program, not a model.** Availability varies by account and model, so
Pi saves only the owner's choice on the conversation branch. For each foreground Codex request,
Pi checks that choice against the active account's listing. If the owner enabled Daybreak and
Pi cannot confirm access, it stops the request. Retired Daybreak names cannot select another
model or imply consent. The selected model still determines tool search support.
Enforced by: packages/ai/test/codex-account-models.test.ts; packages/coding-agent/test/list-models-scope.test.ts; packages/coding-agent/test/request-snapshot-fingerprints.test.ts; packages/coding-agent/test/account-model-rotation.test.ts

**Model searches show newer versions first.** One display policy compares numeric versions
across providers for browsing and search. Favorites and active selections keep their identity.
Within a generation the rolling name precedes dated snapshots, newest snapshot first.
Display order leaves saved cycling order, routing eligibility and calibration execution intact.
The editor shows the configured cycle positions, including offline entries. It preserves each
entry's explicit thinking level. An orchestration profile pins cycling independently of the
router. A CLI or SDK selection supersedes saved settings. Retrying unresolved patterns after
sign-in never rematches an exact identity by similarity. Only automatic selection tracks future
catalog additions. An empty explicit selection stays empty, including when all entries are
unavailable. When routing is enabled, workers may always use the running session model. Only an
unconfigured empty favorites pool allows arbitrary alternatives.
Enforced by: packages/coding-agent/src/presentation/model-catalog.ts; packages/coding-agent/test/editor-submit-router.test.ts; packages/coding-agent/test/settings-router-selector.test.ts; packages/coding-agent/test/interactive-selector-composition.test.ts; packages/coding-agent/test/list-models-scope.test.ts; packages/coding-agent/test/antigravity-effort-cycle.test.ts; packages/coding-agent/test/auth-check-catalog.test.ts; packages/coding-agent/test/resource-profile-persistence.test.ts

**The chat header counts the choices the switcher can open.** A retired bot remains selectable
only in its open conversation. Only a current worker in the same conversation and team generation
can supply a bot's live state. A branch change invalidates both worker ownership and the roster.
The terminal may combine partial updates for a frame. Completion flushes the last update, and
shutdown discards pending paints.
Enforced by: packages/coding-agent/src/core/bots/bot-roster.ts; packages/coding-agent/src/core/bots/bot-runtime-bindings.ts; packages/coding-agent/test/bot-awaiting-parent.test.ts; packages/coding-agent/test/chat-draft-preservation.test.ts; packages/coding-agent/test/interactive-streaming-work.test.ts

**Settings follow the selected scope.** Changing the destination of an edit leaves every saved
value intact. The next edit writes only the chosen field to that destination. Reopening the menu
reads it back from the same place.
Enforced by: packages/coding-agent/test/settings-router-selector.test.ts; packages/coding-agent/test/fixtures/harness/journeys/journey-1-owner-lifecycle.ts

**Dropping tool output under the prompt policy requires every referenced artifact to be retrievable.** A writable
store alone permits archiving. Older session indexes keep their existing data. New indexes create
only the tables used to track aliases and scan progress.
Enforced by: packages/coding-agent/test/context-audit-history.test.ts; packages/coding-agent/src/core/context/sqlite-runtime-index.ts

**A feature earns its tokens or is gated by tier, never removed.** `scripts/feature-ledger.mjs`
measures each subsystem's cost and benefit from session files; a subsystem without a benefit
measurement gains no new surface.
Enforced by: prose only

## Host Policy & Reliability Contracts

**Two-tier repository boundaries stay hard-gated in every execution mode.** Repository tier (`personal`, `shared`, `client`) resolves exclusively from host-owned configuration (`~/.pi/agent/repo-tiers.json` and global/directory profile `edge.repoTier`), never from repo-local settings. Force pushes, tags/releases/publishes, credential writes, non-git deletions, authority changes, and shared/client writes that require owner approval never bypass gating even under `yolo`.
A Tier 1 or edge refusal states the `goal grant_edge` call before the refused operation. Why: failure records shorten a refusal from its end, so a call named last was lost and an approval already given in chat went unrecorded.
Startup preserves the active `repo-tiers.json` in the agent root. Archived copies stay inactive because the owner may have revoked those permissions.
Enforced by: packages/coding-agent/src/core/autonomy/repo-tier-policy.ts; packages/coding-agent/src/core/orchestration/agent-session-edge.ts; packages/coding-agent/test/repo-tier-and-test-guard.test.ts; packages/coding-agent/test/migration-layout.test.ts

**Local test execution requires an explicit owner request for the current task.** Only delivered
owner instructions can grant permission. Same-task steering preserves the requested scope.
A restriction can refer to the earlier request in a separate sentence or follow-up. A CI-only
instruction or a requirement to wait for approval suspends local execution as soon as it is
queued and revokes the grant on delivery. Branch lineage, working directory, task identity
and worker origin constrain reuse. Replayed history cannot grant permission after a restart.
Check final commands before launch, including Windows test executables and compound shell commands.
Check declared package scripts and their active npm hooks even when the script is named `test`.
Permission for `npm test` covers the ordinary tests in that invocation. A separate command
or a benchmark still needs its own authorization.
Cargo test compilation with `--no-run` before the argument separator remains a build.
Enforced by: packages/coding-agent/src/core/autonomy/local-test-permission.ts, packages/coding-agent/src/core/autonomy/test-execution-guard.ts, packages/coding-agent/test/repo-tier-and-test-guard.test.ts, packages/coding-agent/test/lane-tool-admission.test.ts, packages/coding-agent/test/worker-execution-boundary.test.ts

**The first input can arrive while tool checks are pending.** Completion starts with installed tools.
Closing the terminal cancels its probes and prevents a late result from changing the editor.
Enforced by: packages/coding-agent/test/interactive-startup.test.ts

**Interactive disposal is bounded and session writes serialize centrally.** The interrupt deadline
is 20 seconds. Independent teardown starts immediately, and non-critical session resource stops
run concurrently within five seconds. The input and mutation wait has its own five-second budget.
All closing producers draw from the same five seconds. The journeys advance this clock to one
millisecond before expiry, then to expiry, and check the warnings and final writes.
An admitted runtime mutation retains its extension runner and resource loader until it settles.
Worker shutdown reports the result of its own bounded settlement directly to the session.
Cleanup started after an in-time producer join keeps its own completion barriers. Context storage
waits for its users independently of runtime teardown. A slow memory close keeps its usage consumer,
and the session bundle is released asynchronously after physical settlement
even if late cleanup reported a failure (callers or fixtures removing the orchestration home
after `disposeAndWait()` must wait for the session's bundle lease to clear first). Concurrent
session mutations serialize through
`runOrQueue` and `awaitSessionMutation`.
Enforced by: packages/coding-agent/src/modes/interactive/signal-lifecycle.ts; packages/coding-agent/src/core/session-shutdown.ts; packages/coding-agent/src/kernel/session-mutation-queue.ts; packages/coding-agent/test/session-shutdown.test.ts; packages/coding-agent/test/session-background-append.test.ts

**Automatic turn-start skill header discovery never mutates mid-turn.** `ProviderRequestContextController` discovers up to `DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS` (3) non-duplicate headers (Jaccard overlap `< 0.7`) once per new user turn within the `MAX_DISCOVERED_SKILL_HEADERS` (8) session LRU capacity and sanctions changed headers on `cache.custody`, skipping mid-turn tool-result loops.
Keep at most one workflow header with declared triggers, including when restoring a session.
When the owner disables skill discovery, only explicitly supplied skill paths remain available
to the model, the profile editor and worker resource catalogs. Loading an extension package
does not grant its accompanying skills. Ordinary profile filters still allow editing withheld paths.
Clear that suggestion on a turn with no match. Keep explicitly loaded bodies under their separate
retention rules. A body-only edit can refresh at dispatch, a policy edit requires current metadata. Use positive
intent instead of ranking a workflow on its exclusion prose. Exact lookup and explicit search
retain their normal eligibility checks. Unconfigured resources share the remaining turn slots.
Pi-chat only suggests its local peer guide for mesh requests. Mere references to a team or
worker mailbox do not select it. Keep effectful guides out of workers.
Skip automatic matching and rescans for bare conversation. Keep exact skill names discoverable.
Reconcile queued model selections once at the next turn boundary. Owner choices supersede
pending changes. An idle notification alone cannot flush a warm prompt or advance its date.
Cache turn discovery only after it succeeds. A failed lookup can retry and a superseded lookup
cannot replace a newer selection. An accepted workflow load replaces unpinned model-selected
workflows outside the current batch, including when it narrows a previous batch. Keep owner
choices and pins subject to the ordinary budget. Evict unpinned model choices before owner selections. Read bodies only under the same identity and policy as the catalog. A missing file stops contributing
immediately, including when an inventory refresh is deferred. Refresh the bundled inventory
without changing profile exclusions or precedence.
Bundled skill evaluations preserve literal prompts on Windows by resolving a native executable
or the npm CLI entry point. A standalone batch wrapper cannot guarantee literal arguments.
Enforced by: packages/coding-agent/src/core/skill-header-discovery.ts; packages/coding-agent/src/core/skill-vault.ts; packages/coding-agent/src/core/provider-request-context-controller.ts; packages/coding-agent/test/skill-header-discovery.test.ts, packages/coding-agent/test/skill-vault-sticky-load.test.ts, packages/coding-agent/test/provider-turn-skill-discovery.test.ts, packages/coding-agent/test/bundled-skill-refresh.test.ts, packages/coding-agent/test/bundled-skills-superiority.test.ts

**Durable stores enforce bounded age, count, and byte retention.** `decision-ledger.sqlite` prunes
expired or excess rows and reclaims free pages outside the write transaction with vacuum and WAL
truncation. `tool-performance.json` bounds host state via `HostStateStore.pruneHosts`. Startup
may remove up to 24 eligible session bundles, with a 365-day floor for a bundle and its remaining
transcript. Work-run retention preserves active leases and caps inactive runtime generations.
Continuous-chat image deletion requires a complete reference scan under the reconciled project writer
lease. A missing transform cache leaves the next retention sweep eligible.
Enforced by: packages/coding-agent/src/core/operator-projection/decision-ledger-retention.ts; packages/coding-agent/src/core/tool-selection/tool-performance-store.ts; packages/coding-agent/src/core/session-bundle-retention.ts; packages/coding-agent/src/core/memory/continuous-chat-image-retention.ts; packages/coding-agent/test/state-store-retention.test.ts

**ICM self-compaction records outcomes and plan nodes declare valid transitions.** Turn-end ICM release records `compaction_outcomes` alongside custody sanctioning, and `PLAN_NODE_MACHINE` explicitly declares `admitted -> ready`.
Enforced by: packages/coding-agent/src/core/compaction/self-compaction-controller.ts; packages/coding-agent/src/core/plan/plan-node-machine.ts; packages/coding-agent/test/harness-long-run-stalls.test.ts

**User-agnostic `AGENTS.md` stewardship stays proposal-only and symlink-safe.** AutoLearn `agents_md` suggestions route recurring lessons through the 4-way layer hierarchy (code guard, skill, project `AGENTS.md`, global `AGENTS.md`), enforce `learningPolicy` line/byte budgets via 1-in/1-out trims, track code-superseded and override-decay prunes with rejection cooldowns, never auto-apply edits without explicit owner confirmation, and resolve symlinks before atomic writes on standard `<agentDir>`/`<cwd>` paths.
Enforced by: packages/coding-agent/src/core/learning/agents-md-stewardship.ts; packages/coding-agent/src/core/learning/auto-learn-proposals.ts; packages/coding-agent/test/agents-md-stewardship.test.ts

**Alternative skill edits share a baseline.** Auto Learn holds all alternatives, shorter edits and
revisions informed by measured examples for owner review. Combining edits requires independent
evidence for the resulting body. Each candidate must pass every case without additional corrections
and save tokens on both work and the whole sample. The host checks the scope and any conflicting
regressions again after semantic review, before writing the selected skill. A draft resubmitted
alone remains held on the same baseline. An exact study still counts outside the prompt sample.
Enforced by: packages/coding-agent/src/core/learning/skill-comparison.ts, packages/coding-agent/src/core/learning/auto-learn-skill-evidence.ts, packages/coding-agent/src/core/learning/auto-learn-proposals.ts, packages/coding-agent/test/skill-comparison.test.ts

**Skill repair hard-rejects ephemeral session/temp leaks and surfaces sizing advisories.** `repairSkillFile` rejects embedded session UUIDs/identifiers (except explicit placeholder UUIDs) and OS temp-directory paths, returns front-loaded trigger-cue (>240 chars) and conciseness (>150 lines) warnings, and propagates them through `skill` tool results and AutoLearn reports.
Enforced by: packages/coding-agent/src/core/context/skill-repair.ts; packages/coding-agent/src/core/tools/skill.ts; packages/coding-agent/src/core/learning/auto-learn-proposals.ts; packages/coding-agent/test/skill-discovery-hygiene-and-reliability.test.ts

**Consecutive empty/reasoning-only replies halt runaways without worker-to-root goal hijacking.** `EmptyTurnTracker` stops the agent loop after two consecutive non-error turns with neither visible non-commentary text nor tool calls (resetting on intermediate `error`/`aborted` turns), and isolated child completions never invoke foreground goal recovery. The shared continuation loop allows one recovery strike and records a failure if the handler is absent or a second strike still leaves the goal active.
Enforced by: packages/coding-agent/src/kernel/reliability/empty-turn-guard.ts; packages/coding-agent/src/kernel/agent-loop.ts; packages/coding-agent/src/core/reflection-controller.ts; packages/coding-agent/src/core/goal-loop-controller.ts; packages/coding-agent/test/goal-loop-controller.test.ts; packages/coding-agent/test/skill-discovery-hygiene-and-reliability.test.ts

**A bot follows its host's capacity and System One settings.** When the answering root changes,
the next capacity check reads that root. Without an injected reading the fleet uses the host machine.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-7-bot-delegate.ts

**Cancelling a search releases the caller.** The search still owns the physical read until the worker acknowledges it.
Legacy B3 `TranscriptRecallProvider` (`journey-1-proactivity-memory.ts`) has been retired while search read-flight cancellation remains enforced.
Enforced by: packages/coding-agent/src/core/memory/memory-read-flight.ts

**A queued worker owns its worktree before it starts.** Refusing a fresh request removes its unused worktree.
Recovery keeps a persisted attempt on its original worktree.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-9-worktree-rerun.ts

**Read-only SQLite handles stay read-only.** Changing `query_only` affects only that connection and cannot grant write access to a handle opened read-only.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-1-owner-lifecycle.ts

**Deliveries to the same destination share one clock.** Polling and request timeouts cannot advance the send interval.
Enforced by: packages/coding-agent/test/fixtures/harness/journeys/journey-4-telegram.ts

**Tool guidance uses a required field to distinguish alternatives.** A branch can narrow the declared choices. It cannot expand them.
Enforced by: packages/coding-agent/test/request-only-context.test.ts

**A passing test summary cannot hide a failed shutdown.** Pi and CI reject Vitest worker timeouts even on exit zero. CI also checks the number of passing files against the registered list.
Enforced by: packages/coding-agent/test/verification-obligations.test.ts

**Opening a prepared CLI session keeps the extensions that received its flags.** New SDK profile inputs still reload resources before the session opens.
Enforced by: packages/coding-agent/test/agent-session-runtime.test.ts

**Only the current theme subscriber can detach itself.** Closing an older terminal leaves the current subscription intact.
Enforced by: packages/coding-agent/test/theme-lifecycle.test.ts

**Callers own the models they receive.** Edits to a model returned by `find` or `getAll` cannot
change the catalog used to build another provider configuration.
Enforced by: packages/coding-agent/test/auth-check-catalog.test.ts

**A prefix has one writer.** A failed writer hands the reservation to a live waiter. Cancelling a
wait leaves the other callers in line.
Enforced by: packages/ai/test/prompt-cache-reservation.test.ts

**A runtime snapshot survives edits to its source.** Concurrent captures may share a verified
read-only copy. A bounded read checks the size and identity of the opened file.
Enforced by: packages/coding-agent/test/runtime-artifact-store.test.ts; packages/coding-agent/test/file-range-digest.test.ts

**Every crash and loss budget keeps its own path.** Two paths to the same state may share the
calculation of a move. The search records both paths when their remaining budgets differ, every
ordered edge and the first path to each node. A search that runs out of space proves no success.
Enforced by: packages/coding-agent/test/machine-model-explore.test.ts

**Worker wall-clock timeouts distinguish `infra_degraded` from task exhaustion.** `RunInfraDegradationTracker` records retry backoff waits and stream stalls (`worker-provider-backoff.ts`, `retry-controller.ts`, `watchdogs.ts`), reclassifies timeouts meeting the lost-time floor/ratio to `infra_degraded` (`provider_transient` -> E5b escalation), emits `autonomy.infra_degraded` telemetry, and aligns bounded `read` continuation `offset=<N>` hints strictly with retained newlines inside the 8 KB byte cap.
Enforced by: packages/coding-agent/src/kernel/reliability/infra-degradation.ts; packages/coding-agent/src/core/delegation/worker-provider-backoff.ts; packages/coding-agent/src/core/delegation/worker-runner.ts; packages/coding-agent/src/core/util/read-operation-context.ts; packages/coding-agent/test/skill-discovery-hygiene-and-reliability.test.ts

## Changes to this file

| Date | Change |
|---|---|
| 2026-12-20 | Bound prompt acceptance to a dispatch, restored profile and review constraints across retries, and tied daily usage and advisory charges to the original account and session. Added controls for floating views, chart output and skill selection. |
| 2026-12-16 | Bound worker progress, protect failure evidence, scope test permission to delivered tasks and clarify review, compaction and history recovery. |
| 2026-12-15 | Pin earned initiative, worker reuse and retirement, focused rosters, idle review priorities and durable advisory settlement. |
| 2026-12-15 | Made goal instructions turn-scoped, reconciled timeout recovery with live work, and pinned delivery retry and interrupted queue ownership. Defined owner-authorized clocks, local daily windows and the last point a queued check can expire. |
| 2026-12-05 | Kept already-accepted frozen packed bytes compacted across context-store retention epoch bumps while refreshing `retrievalAvailable` from current store availability. |
| 2026-12-03 | Consolidated live reload around cache custody, kept untrusted web output fenced through evidence storage and retrieval, and made the Brazilian Portuguese catalogue load on demand. |
| 2026-12-03 | Added public web search and shared safe retrieval, scoped dependency linking to verified read-only mounts, and accounted for the expanded public web and worker schemas. |
| 2026-12-03 | Added bounded parallel worker dispatch, 66 estimated schema tokens for slice scopes and dependencies, live queue and batch status, and bounded warm-up for shared provider prefixes. |
| 2026-12-03 | Scoped the five-second shutdown wait to producers, tracked context teardown separately, and added transform-cache retention coverage for directories created after startup. |
| 2026-12-03 | Separated independent shutdown from input-dependent release, set a 20-second signal deadline, and added retention fixtures for on-disk SQLite reclamation, continuous-chat image references, and work-run lease protection. |
| 2026-11-29 | Added near-duplicate (`>= 0.7`) skill header suppression and top-3 default turn discovery (`DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS = 3` within `8` LRU slots), skill repair hygiene auditing, consecutive empty-turn runaway stop guard (`consecutive_empty_replies`), `infra_degraded` retry/stall timeout attribution, and read continuation `nextOffset` hints. |
| 2026-11-29 | Added proposal-only, user-agnostic `AGENTS.md` stewardship (`agents-md-stewardship.test.ts` registered in `contracts.json`), sanitized repo-tier test fixtures, and documented the 4-way stewardship layer contract. |
| 2026-11-29 | Rebuilt `contracts.json` (9 contract test suites), lowered `proseOnly` baseline from 58 to 53, and codified contracts for host-owned two-tier repo policy, local-test-on-demand gating, bounded session shutdown & centralized write serialization, turn-start skill discovery, state-store retention, ICM `self_compact` outcomes, and `PLAN_NODE_MACHINE` `admitted -> ready`. |
| 2026-09-30 | Goal work evidence uses branch-owned dirty-tree baselines in the actual task repositories; repeated same-lane verification without new proof replans autonomously while preserving findings. Claim tests distinguish historical reports from current success, resolution diagnostics name receipt-specific missing proof, and the TUI reads live mandatory peer counts separately from advisory doubts. |
| 2026-09-30 | Recovery admits observational effects and canonical evidence inspection without clearing mandatory findings; unknown effects retain semantic judgment and invalid probabilities preserve retry. The `repo_read` contract now executes `diff --check` with passing/failing unchanged-file controls and retains both diagnostic streams so a stderr warning cannot conceal stdout failure evidence. |
| 2026-09-30 | Provider-neutral `systemone` replaces the native tool and skill names; root assignment/integration and worker local autonomy remain explicit. Ordinary peer review admits supported effort without strength judgment; explicit stronger review retains its checks. Standing operation authority avoids redundant evaluator calls, scoped grants remain exact, advisory management remains available during outages, and supervision rejects obsolete or aborted attempt judgments. Existing prompt and schema ceilings remain unchanged. |
| 2026-09-30 | The root may list and disposition advisory uncertainties in its own journal through `typesafe_review`; this does not prove verification, settle mandatory obligations, or grant permission. The measured canonical schema addition is 104 tokens, raising only the canonical allowance to 574 and the aggregate ceiling to 7,039; the 4,500-token base remains unchanged. |
| 2026-09-29 | Durable peer obligation inspection and proof resolution increase the peer allowance from 210 to 350 tokens (333 measured), making the aggregate ceiling 6,935. Actual peer cost remains excluded from the unchanged 4,500-token base, so verification actions cannot hide unrelated schema growth. |
| 2026-09-29 | Canonical System One tool schema replaces the permissive projection: live prior 358 tokens, canonical 828, separate delta 470; aggregate 6,795, measured 6,742. The old 4,500 base and all prior individual ceilings remain unchanged. Completion refusal status preserves bounded judgment identities and next checks; oversized originals use the existing evidence archive, with explicit truncation and retention-failure disclosure. |
| 2026-09-29 | Explicit `peer` review adds a separate 210-token schema allowance, measured at 197 tokens, bringing the default aggregate ceiling to 6,325 (4,500 + 350 + 720 + 100 + 143 + 140 + 162 + 210). The unchanged 4,500 base excludes actual peer cost alongside existing feature costs and measured goal growth; all pre-existing ceilings remain unchanged. |
| 2026-09-28 | Background task lists expose task identity and status only; summaries are output-derived and remain owned by the completion wake-up or an explicit wait. |
| 2026-09-28 | Foreground admission races during objective-primary continuation remain transient coordination: the auto-continuation owner waits and retries while the goal stays active and its failure streak stays unchanged. |
| 2026-09-28 | Completion rejection now means active repair rather than a blocked goal; unresolved required decisions surface through the native question panel or a durable handoff ledger before the next mission. Optional System One failure falls back to deterministic proof so autonomy survives model absence and outages. |
| 2026-09-27 | Live project-rule compilation fingerprints complete ordered instruction sources, so same-length edits cannot retain stale semantic gates. |
| 2026-09-27 | Supported Claude surfaces may defer schemas behind bounded tool search; unsupported, small, routed, or fallback surfaces keep all real schemas eager, and `/context` reports accepted disclosure evidence without changing its current estimate. |
| 2026-09-27 | Query-time visibility is query/evidence-versioned, preserves already-sent bytes, restores GC-packed evidence through request-only tails, advertises only readable retrieval handles, fails open on uncertainty, and reports additions versus savings with the correct sign. Large-output profiles prove exact append-prefix retention and classify every intentional rewrite instead of treating new output bytes as invalidation. |
| 2026-09-26 | Caller cancellation owns outer-stream settlement: cooperative provider abort terminals retain a bounded grace period, then a silent abort-ignoring stream settles as aborted rather than deadlocking or becoming a retryable stall. |
| 2026-09-26 | Integrity hooks receive per-extension copies of one detached context snapshot, fencing late and sibling mutations without weakening high-impact timeout policy. |
| 2026-09-26 | Process-matrix maintenance starts and settles every admitted reconciliation mutation before idle or shutdown can be reported. |
| 2026-09-26 | Independent shell-lane, task-shell, and runtime-resource terminals all settle before shutdown reports sibling failures. |
| 2026-09-26 | Enforced work units anchor to the mutating assistant message, so interposed provider lifecycle terminals cannot remove the delivery command from claim receipts. |
| 2026-09-26 | Background terminal delivery remains durable across notifier failure, while shutdown cancels notification backoff immediately so a retry clock cannot delay session disposal. |
| 2026-09-24 | Self-monitoring compaction: the agent sees its gauge and lines, hands itself off with `self_compact` at a clean checkpoint through the host compaction owner, and continues from its exact note; `self_compact` gets its own 140-token schema allowance, aggregate ceiling 5,953, base subtotal unchanged at 4,500. |
| 2026-09-24 | The provider-limit contract now pins Bedrock throttling classification and requires a known reset before sharing its limit, so sibling requests do not invent a cooldown. |
| 2026-09-21 | The tool gate's replan verdict refuses one call and never cancels the turn; relevance is judged only against a real step or goal; a System One cancel of the root turn inside the objective loop is a re-route, the operator's interruption a stop. |
| 2026-09-21 | `decision_ledger_read` joins the default root tool surface with its own 100-token schema allowance; aggregate ceiling 5,670, base subtotal unchanged at 4,500. |
| 2026-09-21 | System One integration: `objective_primary` drives the goal loop (root and workers as routed executors, completion only through the coordinator, goal follows the objective's terminal), cancel/steer levers for the root and for workers, and the decision ledger as a route input. New section "System One". |
| 2026-09-17 | Provider completion retains its admitted account identity. Successful recovery requires a request start strictly newer than the stored cooldown, so late or unowned successes cannot erase sibling limits. Cancellation during transport creation releases admission immediately. |
| 2026-09-16 | Specialist reuse admission compares compiled options at the host, including named read-only requests; replay identity survives branch-leaf changes. The new explicit parallel-work field receives a separate 75-token allowance while the old 875-token delegate surface and aggregate base-tool ceiling remain fixed. |
| 2026-09-15 | Read miss locates via `filesystem.file.exists`; write-create is a separate kind and is not loaded from that observation. Phone filesystem workflow asserts locate evidence, not create teaching. |
| 2026-09-13 | CI follow-up: memory shares final prompt capacity; persona framing cannot consume the unbudgeted preference allowance; reload deduplicates unchanged drift notices. Transcript fixtures explicitly select empty grants while default-authority tests exercise YOLO. The closed goal edge vocabulary adds 28 schema tokens; the aggregate ceiling stays fixed. |
| 2026-09-13 | Omitted edge policy grants YOLO execution across registered classes; explicit restricted policies retain their meaning. The edge contract fixtures select restricted mode explicitly, and dedicated regressions prove default grants, worker intersections, reload/compaction, and diagnostic recovery from unreadable policies. |
| 2026-09-07 | Whole-row task-directory status pagination replaces megabyte-scale responses, preserves complete escaped paths, and rejects stale cursors. Its measured 340-token schema receives a 350-token ceiling; the pre-existing 4,500-token aggregate remains unchanged. |
| 2026-09-07 | Worker and verifier identity survives queued dispatch and resume; asynchronous probes retain queue ownership, recheck policy, and reject stale completions. Mailbox recovery precedes the start transition. Historical path-only recovery remains explicit and cannot bypass a saved identity. |
| 2026-09-07 | Fresh workers capture admitted task cwd; explicit relative intent uses that directory while configured presets and default permission roots retain their original anchors. Queueing and foreground selection cannot retarget admitted work. |
| 2026-09-07 | A failure key's occurrence advances once per tool batch (executed failures and gate-blocked duplicates alike); the repeated-failure stop counts attempts the model made after seeing a failure, never parallel siblings. |
| 2026-09-07 | Persistent directory control earns a separate 330-token schema allowance; all pre-existing tools retain their combined 4,500-token ceiling. Explicit task pins address reproduced wrong-directory execution without widening grants or introducing per-turn schema churn. |
| 2026-09-06 | Session-audit repairs strengthen receipt provenance, setup supersession, useful unsuccessful handoffs, goal attribution, structured repair, action validation, bounded progress detection, worker grants/inspection, scoped memory, atomic skill batches, and proportional instructions without raising prompt or scanner limits. |
| 2026-09-02 | First edition: the invariants proven live on v0.97.24 and the ratchet model's gates. |
| 2026-09-02 | The output-repetition guard also watches the string values of a streaming tool call's arguments (a live probe looped inside a step selector). |
| 2026-09-02 | Demotion is evidence from tool-loop guards only; an output runaway ends the response without demoting. |
| 2026-09-03 | A host record carries only what changed (legend delta, goal bucket, ledger pointer); the sent prefix survives a new prompt; compaction summarizes the packed projection and names a deterministic checkpoint `fallback`. |
| 2026-09-03 | A call failing identically the tier's repeat count ends the run on the ledger's own occurrence; stagnant signatures ignore the occurrence stamp; ordinal-prefix selectors normalize. |
| 2026-09-03 | Aliases are minted only for existing paths; refs, listings and fragments never mint; only path parameters can be refused as unminted; listings print absolute paths. |
| 2026-09-03 | A skill lookup miss re-scans the roots once before refusing; search lists skills the loader could not index. |
| 2026-09-03 | Refusal false positives: prefix globs, harness roots, variable targets and line-wise scripts pass the credential guard; timeouts are operation outcomes; evidence lands on blocked goals; unions validate on the named branch; the Windows shell engine covers the full coreutils surface, heredocs and nested shells. |
| 2026-09-03 | Memory is scoped: the general MEMORY.md holds facts true in any task, each project has its own hot MEMORY.md under the agent home, the memory tool defaults to the project file, and workers cannot write project memory. |
| 2026-09-04 | Tool-surface stability permits explicit reload/provider transitions without cache-hit promises; root defaults add runtime_update and webfetch without raising schema ceilings. Long-session profiles require exact successful work, isolate summary responses, and verify accepted worker completions without relaxing performance thresholds. |
| 2026-09-06 | Worker `grep`/`find`/`ls` on a bash-only parent surface normalize onto `bash`; real uninherited siblings still refuse. |
| 2026-09-06 | Invented `sN-<slug>` task-step selectors normalize onto `step-N` when that id exists; trailing numeric fragments still refuse. |
| 2026-09-06 | A worker turn is capped by the model's own output limit, never the 2048-token lane summary cap; a length stop before the claim envelope closes is `output_truncated`, not invalid JSON. |
| 2026-09-06 | The output-repetition guard collapses ordered-list markers before comparing windows; an enumerated loop is a loop. |
| 2026-09-06 | `task_steps update` with no field to change refuses and names the accepted fields; a no-op is never "recorded". |
| 2026-09-08 | A `readOnly` worker grant keeps the capabilities that survive the read-only rule owned by the tool capability policy (local reads, skill reads, memory query, settings read, process execution). A `readOnly` start that names an excluded direct write tool is refused before a lane exists and says which tools to drop; `profile_inspect` prints what `readOnly` keeps and drops; a capability-missing skip explains itself. The `read` tool returns a bounded, directories-first listing for a directory path instead of `EISDIR`, so a read-only worker can enumerate a tree. |
| 2026-09-08 | A validation bounce on a well-typed value names the violated constraint and the received measure (`task: maxLength must not have more than 3500 characters (received 3610 characters)`), never "expected string, received string". A delegate start whose brief arrives in the shared-schema `task` field is folded onto `instructions` before schema validation, so the 16k start cap applies; `profile_create` keeps its own cap and a start carrying both fields is still a runtime conflict. |
| 2026-09-08 | The summary output budget grows with the conversation it must cover (one output token per forty input tokens, never below the gate demand, never above 80% of the reserve); a length-stopped checkpoint retries chunked with a halved recent window and a doubled budget instead of repeating the same request; a deterministic checkpoint tells the model the narrative was lost and the host emits a warning naming the cause; a metered model with a price tier below the default trigger compacts before crossing it, while an explicit owner trigger and the xAI subscription policy keep their own values. |
| 2026-09-08 | A goal continuation turn that ends in a provider error (after the session's own retries) blocks the goal with the classified reason and stops the loop with `turn_errored`; the blocked decision names that reason. An owner abort still leaves the goal active and untouched. A silently active goal after an outage was the failure this replaces. |
| 2026-09-08 | A bounded harness guard (stagnant cycle, runaway loop) resumes the goal automatically once per signature; the same signature stopping the run again leaves the goal blocked with that reason until the owner prompts, and the warning says so. The Windows shell engine's `sed` supports addresses, `-n`, `-e`, `-E`, `p`, `d`, and `s///`; Git-Bash `/c/…` and WSL `/mnt/c/…` drive roots are rewritten to `C:/…` in the router and the engine; a worker timeout names its wall-clock cap and the setting behind it; binding a task directory with the workspace's own absolute path is accepted. |
| 2026-09-08 | Windows shell parity: with the engine on, every bash call runs on the shell engine (the PowerShell floor serves only `windowsShell.pythonEngine: false` and a runtime outage); coreutils names dispatch to Git for Windows' real GNU binaries before any engine reimplementation, with the GNU directory first on those tools' own PATH; the engine grammar covers functions, `case`, `[[ ]]`, brace expansion, the bash parameter operators, `set -e/-u/-x/-o pipefail` and `command -v`, and names arrays, indirection, `select` and process substitution as refusals. The regression wall `test/windows-shell-corpus.test.ts` replays every sanitized command shape of the measured Windows sessions (`test/fixtures/windows-shell-corpus/commands.json`) through the router, the grammar and the executor with real GNU tools on Linux and Windows; its refusal budget for supported families is zero, a live Windows shell failure is added there as its failing shape before its fix lands, and the replay leg carries a timeout matching its own single-process spawn bound (vitest's 30 s default cut a defect-free 25 s replay off under a parallel suite run). The corpus is produced and replayed by one harness-owned tool (`pi-shell-engine/corpus.py`, driven by `scripts/windows-shell-corpus.mjs`): harvest sanitizes every `bash` call of any session transcript with a hard leak guard and records the real command's grammar verdict, replay classifies defects, and the wall test consumes the same replay, so the fixture is reproducible from transcripts on any machine and never carries a private command. |
| 2026-09-12 | Toolkit script authority is a host-owned edge class (`toolkit.script`) with cryptographic scope keys derived from `(cwd, scriptPath, runner, scriptName, argv)`; grants persist across compaction and reload, mutating script registration invalidates the grant, and owner authorization is reused without model confirmation prompts. Goal continuation bounded recovery rearms transient provider failures once per streak or waits on in-flight work, resetting failure streaks only on verified host completion with matching pre-state turn ordinals. Runaway signatures live in one bounded durable collection (once per signature, A,B,A stays blocked, full collection refuses, owner prompt resets) — this restates the 2026-09-08 row, it does not weaken it. The keyword `risk_assessment` gate is removed in favour of the structural envelope and the literal edge classes; `run_toolkit_script` drops its model `confirm` flag for the host authorizer; the core prompt renders standing owner authorization exactly once per capability class and keeps deterministic long-checkout headroom under the unchanged 3,300-byte and 4,096-character budgets. The runaway/stagnant guard identity stored by the consumed-signature collection names the guard and the signature only; the repeat count stays in the `runaway_stop` record and the warning, so a loop that trips at a different threshold is still the same loop. |
| 2026-09-12 | Tool surfaces aggregate ceiling recalibrates from 4,850 to 5,570 tokens (4,500 base + 350 task_directory + 720 task_automation) for deterministic task automation (681 measured, 720 ceiling), with feature deltas for versioned skill inspection/repair/exclusion (150 measured, 160 ceiling) and narrow toolkit grant selectors (295 measured, 305 ceiling). Core tools measure 4,218 tokens under the unchanged 4,500 base. |
| 2026-09-22 | Noul answers carry `(probabilityTrue, direction, band)` and no derived boolean; `settledBoolean` refuses to answer an ambiguous band, a checkpoint whose only problem is doubt routes to `gather_more`, and the 0.5 cutoff is removed from every gate (tool gate, worker supervision, project rules, acquisition, dedup, clarification, capability resolution). The Decision graph names open doubts and holds the goal open on them. The empty-turn placeholder appears only when the turn produced nothing readable. Worktree-discarding git (`reset --hard`, `clean -f`, `checkout --`, `restore`, `stash`) is a conditional `destructive.fs` operation, resolved per call against the live tree and the session's mutation ledger, and stays ordinary work when the session owns everything dirty. Typed delivery certifies per path instead of vetoing a tree that was already dirty at admission. The user-request classification asks only the questions that can still change something, reports an unavailable System One as `unavailable` rather than as silence, and shares its rule-text budget across every rule instead of truncating the tail. |
| 2026-09-23 | The legend delta is read from the legend records in the history a request plans from, not from a process-local memory of commits: a restarted process no longer re-sends the whole legend, and a history whose record was compacted away gets its lines again. |
| 2026-09-23 | Context GC rewrites the already-sent prefix only as a priced cache break: a crossing's below-mark batch (deep supersessions included) packs when its saving over the learned remaining requests pays for the re-prefill, and stays as sent otherwise. `contextGc.deepPackMinTokens` is removed; the price replaces its fixed floor. |
| 2026-09-23 | A cache break passes the custody gate or is recorded as a defect: every foreground and worker request is classified (append, first, sanctioned, unsanctioned) into the decision ledger; an extension system prompt and the prompt's date wait for a cold moment; a lane keeps its sent reasoning level against host adjustments while warm. |
| 2026-09-24 | Every agent runs the conversation mechanics within its boundaries; only the head orchestrates. Workers plan requests with root's request-context controller, price early compaction and GC on their own lane's facts, summarize on their own warm lane, and share root's tool mechanics and learning stores; a quota-exhausted routed worker moves to its next account. |
| 2026-09-24 | A conversation keeps one talker and every other model reads a brief; a side trip's brief says the earlier conversation is not shown and the side trip can hand its message back to the talker. |
| 2026-09-24 | No invariant moved: the path-alias contract test closes the runtimes it opens before removing their directories, since Windows cannot delete an open database. |
| 2026-09-24 | A side trip searches the conversation its brief omits (`conversation_history`) instead of handing its message back: the free side-trip model looked the conversation up 10 of 10 times and handed back 0 of 28. It keeps the whole tool surface, since reaching for a mutating tool is how work it cannot do reaches the talker. |
| 2026-09-24 | Path aliasing's scan cursor is the set of scanned message fingerprints, not the `last_scanned_timestamp` mark, so same-millisecond, replaced, branch-switched and pause-time messages are scanned once and scanned history is not rescanned; the contract test's persistence case counts fingerprints instead of reading the mark. |
| 2026-09-25 | A `readOnly` worker keeps `bash` but runs only commands that edit nothing that exists (new-file redirects allowed), loses interpreters and scripts, keeps this in YOLO, and defaults to the `explorer` role; worker supervision judges progress against the worker's role; a guarded worker's operation without the standing grant is judged and refused to the parent instead of skipped. |
| 2026-09-25 | Goal completion judges the outcome the goal promised: per-criterion outcome evidence, a requirement's check rerun by the harness, the repository diff and code-only questions only when the goal changed the repository. Completion bounds are measured on the real System One (`npm run eval:completion`, calibration and held-out sets): a defect fails above 0.50, an outcome holds at 0.70, the verdict must be `complete` at confidence 0.70. JEV-025/JEV-026 judge the same view through the same policy function. |
| 2026-09-25 | Tool surfaces aggregate ceiling grows by a named 162-token goal-checks allowance for requirement checks and owner amendments (the check object on `goal` and in `create_goal` requirements, `amend_goal`, `set_requirement_check`); `goal` (399) and `create_goal` (177) carry exact ceilings, and the base 4,500 subtotal removes only their measured growth over 330 and 84. |
| 2026-09-25 | The read-only shell line judges `env` by the command it wraps and admits `node` only for `--version` and `--check`; a requirement check additionally admits a run of the project's tests (named runners, no snapshot-update, fix or watch option), while read-only lanes do not. `satisfy_requirement` with `requirementIds` is all or nothing. The tool-surface budget test declares the sources it measures (`@guards`), so the commit gate runs it whenever a tool definition is staged. |
| 2026-10-01 | A policy-phase failure record (a block, a denial; never `owner_authorization_required`) names a restriction the model cannot repair, so it resolves after two later executed calls of any tool, not only of the blocked tool; a blocked tool the model rightly never retries no longer rides every later request in the failure ledger. |
| 2026-10-01 | A `worker_specialist_busy` delegate skip tells the orchestrator how to proceed (wait for the running worker, or `parallelWork { independentOf, justification }` for independent work) instead of a bare reason code; no routing invariant moved. |
| 2026-10-01 | `delegate interrupt` is a halt, not a silent stop: the worker is told the parent stopped it, spends one tool-free request on its own report, and ends as a `blocked` `worker_interrupted` result that requires parent review (never completion) whose terminal handoff wakes the parent; a worker that reaches no request boundary in 120 s is cancelled and that is reported. Superseded: `interrupt` pausing the worker with its `message` queued for `resume`; the suspend-and-abort survives only as the internal `force` for System One steering. |
| 2026-10-01 | A worker the host stops (parent `cancel`, or a halt that misses `workerDelegation.haltReportDeadlineMs`) ends with a host-authored cancelled claim carrying the files it changed and its spend, never a bare `canceled` with no evidence; the settings fixtures in `worker-authority-resolver.test.ts` only gained the new resolved field, so no authority invariant moved. |
| 2026-10-02 | The completion account (what the model that changed the repository says about scope, assumptions, regression paths and cause, with cited evidence) replaces System One's open-ended completion veto; the goal and update_goal tools advertise it as one bare optional object. Measured schema growth: 18 tokens on `goal` (399 to 417), budgeted as a named allowance that is added to the goal ceiling and removed from the unchanged 4,500 base by its actual cost, so no unrelated growth is hidden. Its shape lives in the goal guidelines and is checked when used. |
| 2026-10-03 | A repeated `wait_for_worker` / `wait_for_tool` route on unchanged evidence is waiting on work in flight, not a stall; the ledger's stall reading counts only repeated executable routes. Why: objective waits are now checkpointed decided routes, so every wait cycle lands in the ledger and would otherwise read as strategy repetition. |
| 2026-10-04 | A root `delegate wait`/`wait_many` returns early with the parked-lane state instead of blocking when the foreground turn that holds a same-local-model worker is the caller, because that wait would deadlock the turn the worker waits for; worker callers and non-held waits keep the blocking contract. An attempt admitted while the foreground was idle keeps its clearance when a later foreground turn begins during preflight. |
| 2026-10-04 | A worker's write scope defaults to its own working directory; reads stay machine-wide, and writing elsewhere is an explicit `writePaths` grant the root names (guarded mode; YOLO and `readOnly` keep their own rules). This replaces the earlier machine-wide write inheritance; `native-worker-autonomy.test.ts` now expects the refused out-of-cwd write and the granted one. A worker process also runs with secret-bearing environment names removed, a run marker, and its own temp scratch, and its tree is reaped through the owned handle. |
| 2026-10-04 | The long-session profile gate's growth contract is unchanged (the last-decile median of per-request host work may not exceed twice the first decile's); only its noise floor moved from one to four milliseconds, because gaps are whole-millisecond timestamp differences and a shared CI runner's scheduler jitter failed 3 ms vs 1 ms on unchanged source. |
| 2026-10-04 | No invariant moved: contract tests create their scratch directories through `tempDir` (removed when the test ends) instead of raw `mkdtempSync`, so a failed or crashed test no longer leaves directories in the OS temp root. |
| 2026-10-04 | No invariant moved (second batch of the same change): the remaining contract tests also take their scratch directories from `tempDir`; their assertions are untouched. |
| 2026-10-04 | No invariant moved (third batch of the same change): the last contract tests also take their scratch directories from `tempDir`; their assertions are untouched. |
| 2026-10-04 | The test suite (1,741 product test files and the destructive suite) is removed so it can be rebuilt by area from git history; the contract list in `contracts.json` is empty, CI is one build-and-check job per OS, and `release-ci-proof.mjs` requires those jobs by name. This supersedes every earlier row that pins a deleted test file. |
| 2026-11-05 | A `readOnly` worker's shell creates files only inside its own scratch directory (no new file elsewhere), reaches no network without `network.http`, and reads no private harness or credential path through operands, `cd`, globs or recursive searches; listed readers whose options or program text run programs or write files (`sort -o`, `rg --pre`, awk `system()`, sed `w`) are refused for every caller of the read/write line. |
| 2026-11-05 | The read-only shell line is one walk over one tokenizer for the router, System One's observational line, requirement checks and worker lanes: line continuations, comments, expansions and PowerShell blocks are structural, assignments follow an allowlist, paths are judged lexically and physically, `tsc` leaves the read-only list, and a worker's project search runs without a glob while storage roots and dotenv descents are refused. |
| 2026-11-05 | The worker report gains `conditionMet` (`WorkerSubmittedReport`, `WorkerResultContract`), stamped under the same clean host-accepted completion rule as `ownerUpdate` and read only by the routine result path: a routine with a stated end that a run reports met runs no more and is removed with one host notice once its results are delivered; any other routine ignores it with a diagnostic. |
| 2026-11-08 | Tool schema deferral covers every provider: tools that declare `neverDefer` stay resident, the rest fill a resident schema-token budget instead of a fixed count, native surfaces disclose through the provider, and other providers get harness disclosure (catalog in the search tool, schemas in the search result, activated tools appended after the residents). |
| 2026-11-11 | Per-session `outputs/tool-streams` run directories isolate spilled `bash` and `python` outputs per session and exempt observational self-reads across the credential path policy, capability gates and worker private-path scope while keeping writes, sibling runs and dotenv/credential filenames refused; Command Code clamps `max_tokens` to `model.maxTokens`. Provider-stated quota resets classify as `usage_window` before HTTP 429 congestion, Command Code subscription windows hold fleet starts while keeping extra credits in `balance`, and OAuth `userId` disambiguates multi-account keys. Plans, worktree-lane escalation reruns, bots and standing leaders, `v: 2` orchestration retention and notification eviction, `--no-session` parent-input and notice delivery, and linked-machine `sealed/1`/`cap/1`/`jobs/1` placement are pinned by named mechanisms and Journeys 1, 5, 8, 9 and 10 (`proseOnly` lowered from 60 to 58). |
| 2026-12-06 | Path-alias legends emitted on v0.105.20+ stamp `excludesLocalShell: true` so excluded `!!` local shell rows (`excludeFromContext: true`) never mint or leak alias entries, and retained pre-stamp legends are sanitized unless backed by boundary-delimited visible literal path evidence; `continuous-chat-provider-history.test.ts` updates its `aliasLegend` fixture to include `excludesLocalShell: true`. |
| 2026-12-11 | Tier 1 repo gating takes the owner's grant as the explicit confirmation for its class: a class granted by settings or by the owner clears the boundary without a second prompt, and a `/**` repo rule matches its base directory as well as everything beneath it. An ungranted Tier 1 operation still blocks when no handler can ask; workers and third-party runs carry no owner grant. |
| 2026-12-19 | No core boundary invariant weakened: Command Code requests honor configured timeouts, 401 auth recovery, and zero-output mid-stream retry without duplicate start events; xAI aligns `x-grok-conv-id` and `prompt_cache_key` with caller-override precedence; background lane abort awaits remote hub shutdown; isolated completions route through the session boundary; contract tests update relocated module mock paths (`kernel/boundary-ports.ts`, `core/util/exec.ts`, `core/util/runtime-generation-admission.ts`), packed-record and raw transient assertions in `continuous-chat-provider-history.test.ts`, and hoisted fake-engine setup in `skill-header-discovery.test.ts`. |
| 2026-12-19 | Resident tool schema budgets include `visualize` and `cowork_window` (`tool-schema-budget.test.ts`); non-blocking live slash commands allow multi-token read-only arguments and unified `/goal` concurrency (`editor-submit-router.test.ts`); pure greetings skip owner-policy screening while non-greeting replies including consent/refusal words stay judged, and pure read-only shell commands skip `OperationGate`/`DelegationGate` (`harness-interactions.test.ts`, `harness-interactions-orchestration.test.ts`, `harness-interactions-plans-fleet.test.ts`, `system-one-operation-cache.test.ts`); `/models list` emits one multi-line status update (`local-model-removal.test.ts`); ordinary-work stop keeps `isDecisivelyTrue` and removes unsafe zero-tool Q&A bypass; decision ledger `VACUUM` truncates WAL and `preserveRecentCount: 0` leaves pairs eligible. |
| 2026-12-20 | No core boundary invariant weakened: xAI `openai-responses-history.test.ts` additionally asserts full `grok-cli 1.0.116` sampler headers (`x-grok-conv-id`, `x-grok-session-id`, `x-grok-conv-group-id`, `x-grok-agent-id`, `x-grok-req-id`, `x-grok-turn-idx`, `x-grok-deployment-id`, `x-grok-transient-retry`) with caller-override precedence, `cacheRetention: "none"` clearing, zstd request compression gating, and `xai_response_metadata` diagnostics (`x-grok-context-window`, `x-grok-max-completion-tokens`, `x-models-etag`). |
| 2026-12-21 | No core boundary invariant moved. Command Code generate requests gain the client's `x-cli-surface: cli` and `traceparent` as defaults (a caller-supplied value is kept, and one request's retries share one trace), and a session without an id starts with a UUIDv4 as the client does. `packages/ai/test/command-code.test.ts` asserts the defaults, caller precedence, retry reuse, the all-zero id correction and both UUIDv7 fallbacks. The project slug, workspace facts and taste learning stay unsent. |
| 2026-12-21 | No invariant moved. The Command Code retry regression in `packages/ai/test/command-code.test.ts` expected six recorded requests where two stream calls record four (an empty response, then its retry, for each call); the count now matches the assertions that follow it. Production code is unchanged. |
| 2026-12-21 | No core boundary invariant moved. xAI / Grok inference requests follow the captured Grok CLI 1.0.116 identity: `x-userid`, `x-email` and `x-grok-user-id` stay off inference and account requests keep only `x-userid`; `x-grok-turn-idx` starts at 1; `x-grok-agent-id` is persisted in the xAI data directory (`agent_id`, never overwriting an existing file, ignoring a malformed one); `x-grok-conv-group-id` is derived per session by an unverified rule; each inference POST gets a `traceparent`; `x-grok-deployment-id` and the generic session-affinity headers are not sent. The platform part of the user agent comes from the running system (captured on linux x86_64 only). `packages/ai/test/openai-responses-history.test.ts` and `packages/ai/test/xai-oauth.test.ts` assert these. |
| 2026-12-21 | Worker handoff, watch auto-arm, supervision, and Tier 1 boundary stall fixes: `WorkerNotificationCoordinator` coalesces concurrent completions while a delivery is active and preserves the retry backoff alarm on rejected deliveries instead of rescheduling immediately; `pendingLaunchedAttempts` retains terminal attempts with pending notifications; `classifyStartedCall` tracks `cd` and `git -C` push directories and nested tool calls forward to auto-watches; `repo-tier-policy` resolves shell variables and `cd`/`pushd` segments, allows temp/scratch (checking `/tmp` on the resolved path's own drive root on Windows) and personal rebuildable-cache cleanup under non-git parent directories, and names `[edgeClass]` plus grant instructions in refusals (with `getRunEdgeGrants()` aligned to `ownerEdgeGrants` when a repo tier gate is active); `test-execution-guard` matches trial names against script basename or test directory segments; `WorkerSemanticSupervisor` drops wall-clock idle promotion, clears steering on progressing + clear verdicts, avoids stalling/rerouting without observed stall or repeat, and `defaultWorkerRole` treats `shellReadOnly` and `readPaths` as `"explorer"`; `reuseAcceptedMessage` reports effective model and thinking level, reuse fallback preserves the prior agent's model, `delegate status` prioritizes active lanes and shows `agentId`; `overlap` findings map to `"unverified_result"`; `search`/`tool_search` preserve tool schema signatures under exposure guarding; abandoned non-`owner_authorization_required` tool failures clear on a new owner turn; detached wake text instructs acting on deliveries separately from any active goal. Pinned by `packages/coding-agent/test/session-stall-recovery-regressions.test.ts` (asserting specifically that the 100 ms retry handle remains armed while the handoff-deadline watchdog clears on rejection). |
| 2026-12-21 | System One calibration, knowledge proposals, proactivity visibility, credential masking, and multi-repo CI: `S1-OWNER-GOAL-INTENT` adds explicit criteria and lowers `message_evidence_sufficient` to the advisory 0.70 floor (measured live: 0/274 reached 0.90, max 0.87) while keeping `sets_standing_outcome` at 0.90/0.10; `ordinary_work_stop` raises `ORDINARY_WORK_EVIDENCE_CHARS` to 24,000, softens the omitted-receipt prefix note, clarifies `evidence_sufficient` criteria for trimmed exploration calls, requires `settledAnswer` (0.85) for `fulfilled` and `ADVISORY_NOUL_BAND_THRESHOLDS` (0.75) for `actionable`/`waiting`/`owner_needed` (measured live: 0/37 detailed stops reached 0.93, max 0.92; `ordinaryReportEligible` keeps the 0.93 high-confidence cut for unready interrupted empty-answer frontiers while provisional reporting repair aligns to `[0.75, 0.85)`), and logs choice `P=` alongside `confidence=`; `KnowledgeAdmission` introduces `KNOWLEDGE_PROPOSAL_FLOOR` (0.70) so grounded `[0.70, 0.90)` `remember` candidates emit `proposal_candidate` (`retry: "never"`) offered to `knowledge_proposals` and single-source ungrounded candidates stop retrying, `taste-history-miner` gates on 0.70, and `/knowledge` gains `proposals`/`accept`/`reject`; `decideVerificationOperation` decouples non-adverse `verification_operation_effects_missing` from hard-gating `allEffectsAbsent` (0/159 live calls <= 0.50) and admits `localNative`/`scopeEligible` provisionally at the 0.75 advisory floor with adverse questions clear, while `isBoundedLocalShellRecovery(..., true)` allows exact repo-local `node_modules/.bin/{biome,tsc}` checks; `ProactivityController` applies a 1-hour rolling window to `maxRunsPerSession` and exposes failed `toolResult`s, operational custom messages, `act-ahead` entries, and in-flight work counts; `credential-content-mock` prevents `STRUCTURED_PAIR_RE` from matching `==`/`===`, exempts bare `key`/`keys` only in ordinary non-credential output (`mockCredentialFields`, preserving compound keys and `mockCredentialContent`), and extends `sections` mode to harness-owned `execute` and `knowledge` tools (`runtime-builder.ts` tracks memory tools under `harnessTools`); `CiSessionResource`, `GithubWatchLink`, `WatchAutoArm`, and `ActAheadController` discover and route child CI repos under non-git multi-repo parent directories. Supersedes the prior `ordinary-work-stop` `isDecisivelyTrue` (0.93) and `verification-operation` `allEffectsAbsent` pins; pinned by `packages/coding-agent/test/ordinary-work-stop.test.ts` and `packages/coding-agent/test/harness-calibration-and-multirepo-regressions.test.ts`. |
| 2026-12-21 | `S1-GOAL-OUTSIDE-WAIT` (`GoalOutsideWait`) adds explicit `criteria` and uses the advisory `0.70` sufficiency floor (`YES_NO_BANDS.advisory.requiredTrue.hardPass`, `0/11` live evaluations reached `0.90`, max `0.61`) while retaining `0.90`/`0.10` cuts on `waits_on_outside_state`; `AnthropicMessagesCompatSchema` accepts `authFormat` (`"api-key" \| "bearer"`) and `allowEmptySignature` to match `AnthropicMessagesCompat`; `KnowledgeStore` schema v7 non-destructively re-queues legacy `held`/`evidence:ungrounded` rows back to `pending` while preserving `manifest`s and `collection_candidates` for re-evaluation under `KNOWLEDGE_PROPOSAL_FLOOR`. Supersedes the prior `S1-GOAL-OUTSIDE-WAIT` `0.90` sufficiency pin; pinned by `packages/coding-agent/test/harness-calibration-and-multirepo-regressions.test.ts` (awaiting `save` before `stop()` with `evidence: []` on the mock goal and disposing temporary SQLite handles for Windows cleanup). |
| 2026-12-22 | Tier 1 and edge refusals name the `goal grant_edge` call first and ask for the owner's complete message, because failure records shorten a refusal from its end (`repo-tier-and-test-guard.test.ts` pins the order). Which operations need approval is unchanged. Every `ci.yml` run now executes the provider regressions, and a commit's CI verdict comes from its newest run that was not a cancelled duplicate, so an older success never hides a newer failure. |
| 2026-12-22 | Session forensics calibration & harness durability pass (Dec 20–22 sessions `01a2958f`, `01a29bd5`, `01a29c19`): `S1-GOAL-WATCH-BINDING` enriches `github_run` bindings with host-observed `github_run_metadata`, `goal_objective`, and untrusted `watch_context`, adds explicit `criteria`, uses `YES_NO_BANDS.advisory.requiredTrue.hardPass` (`0.70`, rationale: bounded wait grants zero completion proof/authority), and returns explicit `bindingRejected`/`warning` on drop; `GoalOutsideWait` triggers on live watch arming and stalled active goals (`stallTurns >= 1`), passes `goal_objective`, and holds unbound live-watch goals in `watch_in_flight` (keeping `0.70` sufficiency / `0.90`/`0.10` waits); `goal-continuation-controller` keeps `[maxStallTurns, hardStop)` as `stall_limit_reached` and hard-stops at `maxStallTurns + min(maxStallTurns, 3)` as `ask-user`/`stall_recovery_exhausted` (live waits win); `S1-GOAL-WORK-ADMISSION` prepends standing-goal origin/amendment messages into `prior_owner_turns` with explicit `criteria`; `ordinary_work_stop` keeps `fulfilled`/`actionable` at `consequential` (`0.90`) while zero-action terminal `waiting`/`owner_needed` use `CHOICE_ACT.reversible` (`0.70`, `0.15` margin) and `YES_NO_BANDS.advisory` (`0.70`), with disambiguated `fulfilled` vs `owner_needed` criteria; `optional_tool_task` uses `CHOICE_ACT.reversible` (`0.70`, `0.15` margin) with isolated `optional_tool_${index}` instructions while keeping `optional_tool_${index}` authority at `0.93`; `verification-operation-policy` adds explicit `criteria` (answering `false` on `independence_unproven` for direct finding recovery) with thresholds unchanged; `knowledgeIdentityMatch` keeps `true` at `0.90` while distinct slots use `ADVISORY_NOUL_BAND_THRESHOLDS.requiredFalse.hardPassMax` (`0.25`, leaving `knowledgeBoolean` unchanged); `KnowledgeStore` schema v8 adds `started_at`, reaps stale unclaimed `started` rows, and re-queues `unresolved_work`/`identity_ambiguous` holds. `readAgentToolFailureReceipt` raises `MAX_RECEIPT_DEPTH` from `3` to `4` (keeping all byte/key/item/string caps intact) so failed `execute` receipts retain bounded producing-command `trace` entries for `session-goal-evidence`. |
| 2026-12-26 | ECC-informed security, discovery, and rule hardening: `repo-tier-policy` + `read-only-shell-policy` add `settings.authority` Tier 1 gating for Git hook bypasses (`--no-verify` and unambiguous prefixes on `commit`/`push`/`merge`/`am`/`rebase`/`cherry-pick`, `-n` on `commit`/`am`, clustered short flags respecting value-taking flags, transparent launchers including `command -v/-V` lookup exclusion, in-place GNU `env -S` option parsing distinguishing `\_` separators, quoted spaces, and single-quoted escapes, `xargs`, `find -delete` physical/`-H`/`-L` traversal handling with default `.` root, `-files0-from` fail-closed gating, and trailing-slash symlink dereference, `cd`/`cd -P`/`pushd`/`chdir`/`popd` handling with physical `cd -P`, `set -P`/`+P`/`-o physical`/`+o physical`, fail-closed bare-relative `CDPATH` handling, and `UNKNOWN_CWD` sentinel, nested wrapper Git alias recursion with worktree cwd resolution and `--config-env` alias fail-closed checks, shared `parseGitInlineAlias` chained inline Git `!` alias handling (skipping built-in Git command names so inline aliases cannot shadow built-ins) with forwarded args and cycle/depth guards, and `core.hooksPath` via `-c`/`--config-env`/`GIT_CONFIG_*` including serialized `GIT_CONFIG_PARAMETERS`, plus composed launcher cwd/env hops and unknown assigned Git config values), `physicalPathSync` deletion resolution, and repository-tier base-directory matching, pinned by `repo-tier-and-test-guard.test.ts`; `skill-vault` strips invisible/bidi characters before empty validation and refuses skill bodies matching calibrated `scanContextFileThreats(..., "strict")` with single-pass O(N) quote/possessive/clause-aware action splitting (handling Unicode inline and clause whitespace) and per-action threat negation (preserving benign URL/prohibition wording), while `skill-audit` populates `compartmentWarnings`; `skill-header-discovery` moves lexical ranking to weighted BM25-style IDF scoring (`name`/`triggers`/`description`) with `camelCase`/`snake_case` splitting, guarded `>=5`-char prefix matching (preserving `"art"` abstention and `1e-9` tie ambiguity), and example-mention suppression (`e.g.`, `for example`, `por exemplo`) pinned by `skill-header-discovery.test.ts`; `semantic-project-rule-controller` + `session-project-rules` (with shared `rule-evidence-helpers.ts`) enforce path-scoped `.pi/rules/*.md` with explicit `ResourceLoader.getProjectRuleAdmission`, column-0 YAML sequence/quoted-key/multiline flow-sequence frontmatter guards with non-backtracking unterminated YAML scope detection, scope union merge, compound wildcard `/**` project-rule scopes (pinned by `project-rule-composition.test.ts`), descriptor-bound scoped rule reads, symlinked directory/file and escape rejection, strict threat gating, Git preamble/paired-header diff validation with whole-file precedence and context-free fragment positives, `markCovered` and mixed-association validation, complete-section patch clipping fallback with conservative `truncated` OR propagation, deterministic-blocker `checkedRules` counts, plus built-in deterministic checks and `deterministic_check.pattern` running over a contiguous `<= 1 MiB` contained full-file scanner (while explicit `rule.check` callbacks receive scoped file contents and truncation metadata) using a regex/method-aware `import(` lexer (`detectDynamicImportCall` `default`/`export`/ASI ambiguity handling) and strict concrete credential literal detection (`hasCredentialLiteral`, iterative regex-aware template/credential scanning with depth cap, syntax-independent fragment checks, independent password checks, global single-pass O(N) PEM scanning, and line-bounded truncated credential fallback, non-echoing); `agent-session-composition`, `objective-execution-controller`, `session-objective-runtime`, `objective-mutation-ledger`, and `bounded-file` enforce root-qualified `ObjectiveMutationLedger` paths preserving touched paths over 16 MiB, a single verified delivery Git root for `worktree-ownership`, native POSIX path matching, cumulative observer coverage-gap tracking (separate from `shell_mutation_unattributed` commit attribution), snapshot `--no-renames` expansion with verified-deletion evidence distinct from unreadable or recreated files, attempt-local trusted worker artifact resolution (with `unresolved` artifact flagging), postflight `acceptanceEvidence` preservation, and shared `openContainedFileSync` for `ObjectiveMutationLedger`; `skill-curator` provides `recordOutcome()` and `computeSkillHealth()` primitives with corruption-safe writes, deferred archival when usage history is unreadable, and `harnessLog.debug` storage error logging (separating `unmeasured` from `healthy`/`degrading`); `audit-harness-security.mjs` (registered in `check:harness-regressions` via `audit-harness-security.test.mjs`, alongside `project-rule-composition.test.ts`, `context-threat-scanner.test.ts`, and `skill-security-audit.test.ts`) enforces fd-bound `dev:ino` and physical-containment verification on reads, `invalid-root` on non-directory/unreadable/dangling `includeHome` `agentDir`, physical resolution and dangling-symlink ancestor rejection on `file:` deps (including Windows drive paths), sanitized labels/`cwd` via `stripAnsi` + `cleanRedactBound`, outbound-only secret shapes in Markdown, and single-pass O(N) multiline/comment-safe simple-command buffered `findQuotedOutputSpans()` quoted `echo`/`printf` pipeline advisory downgrade (buffering spans per simple command and calling `isPipedToShellAt()` at `|` and `|&` (checking unquoted producer stdout redirections away from `|` while keeping `2>&1` and `|&` piped, and skipping receiver leading redirections, `env`/`command`/`exec` wrappers with simple flags/assignments, quotes, and directory prefixes before matching `sh|bash|zsh|dash|pwsh|powershell` basenames), splitting around executable `$(...)`/backtick subranges, conservatively rejecting `#`/`\n`/`\r` inside substitutions and complex/nested constructs, skipping unquoted shell comments without losing newline resets, and resetting on standalone background `&` while preserving `&&`, `>&`, `<&`, and `&>`) with an O(N + M) monotonic span cursor in `auditPackageJson()` and full-script critical precedence; `coding-eval/comparison.mjs` withholds aggregate `passAtK`/`passAllK` on incomplete arms while exposing `plannedCases`/`settledAtK`/`settledAllK` denominators and keeping `passAllK` `null` (never `true`) on provisional routing cohorts. SDK/resource-loader round 14 invariants: `SdkActivationTransaction` (`sdk-activation-transaction.ts`) snapshots `SettingsManager` before profile mutation, captures retiring provider receipt generations from `ExtensionRuntime.providerRegistrations` (recorded by `applyPendingProviders` in `createAgentSessionServices`, `ExtensionRunner`, and `sdk.ts`), removes multiple retiring providers via two-phase `unregisterProvidersIfGenerationMatches` snapshotting against monotonic `SourceRegistry` layer orders (`registerApiProviderAt`/`registerOAuthProviderAt`) so relative precedence survives concurrent owners and multi-provider rollbacks, tracks overlapping writes through `ProviderMutationStack` (`provider-mutation-stack.ts`) storing raw per-transaction deltas and replaying surviving entries over the base on non-top rollback (preventing failed earlier handlers/fields from leaking into surviving later transactions while keeping live positions for unchanged handlers), and snapshots/restores shared `ExtensionRuntime` action handlers on pre-commit failure; `SessionLifecycleOps` calls `ExtensionRunner.retire()` (not `invalidate()`) while `_preserveResourceLoaderOnDispose` is `true` so a failed activation never poisons the caller's shared runtime, and `sdk.ts` completes cancellation checks, `activationWatcher.disarm()`, `startBackgroundInputs()`, and `observeSessionCleanupRelease()` before `activationTx.commit()` and `resourceLoader.commitReload()` so synchronous handoff failures roll back both providers and loader state while abort/cleanup errors after commit remain post-handoff warnings; `adaptive-runtime-factory.ts` verifies an internal `assemblyReadiness` check on the actual assembled stack alongside `options.readiness`; `src/index.ts` exports `RuntimeUpdateController` as a value plus its types (verified by source-level assertions in `test/sdk-public-surface.test.ts`, not built-package imports); `project-instruction-boundary.ts` is the shared pre-read boundary for `DefaultResourceLoader` (unconditionally resolving and Unicode-space-normalizing extension paths before admission, forwarding the approved spelling to `loadExtension` with `alreadyResolved: true`, refreshing `collectProjectInstructionRoots` on reload and admission across `this.cwd` and supplied `cwd`, plus per-file prompt template gating), `loadRawProjectContextFiles`, `isGlobalAgentsFile`, and `DefaultPackageManager.collectEmbeddedResourceProfiles`, checking lexical and canonical paths against both checkout roots and nested checkout roots inside trusted roots while preserving genuine global resources when `cwd` contains `agentDir`. Path-based commit revalidation remains non-atomic against concurrent external writes outside the guarded callback, and built-package parity is not demonstrated by the source test suite. Round 15 invariants: `DefaultResourceLoader.reload()` preserves exact filesystem path identity (no NBSP rewrite) and rechecks configured profiles against source base directories, `loadAdmittedExtension` admits both exact and normalized spellings (preferring an existing exact path), and `extensions/loader.ts` refuses empty worker `toolOnly` grants before import; `ProviderMutationStack` tracks `generation` and `reset` flags across replay/drain so rollbacks restore prior owner receipts (and `runtime-builder.ts` retires via `unregisterProvidersIfGenerationMatches`), preserve reset-before-merge semantics, and keep hidden handler order unchanged on metadata-only edits; `objective-route-execution.ts` treats `blocked` tasks as non-terminal, retains `partial`/`blocked` attempts across successor dispatch, recognizes unleased never-started cancelled rows, and preserves `incomplete` delivery status with `reasonCodes`; `delivery-proof.ts` and `delivery-coordinator.ts` bind `objectSha` through `tag`, `proveTag`, `pushTag`, and `ls-remote` while recording `tag_push` separately so push failures keep local `tag` proven; `completion-account.ts` reserves `./`-prefixed path mentions before suffix credit; `repo-tier-policy.ts` emits `ungrantable: true` on inline depth overflow, drops `read -a` / `REPLY` targets, and skips `unset -f`; `read-only-shell-policy.ts` removes optional `difftool`/`mergetool`/`send-email` from unconditional `GIT_BUILTINS`; `semantic-project-rule-controller.ts` closes container fences on nonblank dedent and reprocesses the dedented line; `rule-evidence-helpers.ts` recognizes sequence item YAML block scalars; `audit-harness-security.mjs` masks inert quoted producer segments, tracks executable `$(...)`/backtick substitutions independently of enclosing quotes, and bounds newline searches to the active range. Round 16 invariants: extension authorization and import resolve each candidate once against its source profile and worker grants and preserve exact filesystem spelling through deduplication and import across both isolated and live reload paths; failed live reload tracks candidate provider removals and writes in the activation transaction and restores surviving owner generations and handler positions while keeping concurrent replacements and the monotonic allocator; live extension unload verifies the caller against its recorded extension registration and retires only the captured generation and receipt; `ProviderMutationStack` replays interleaved operations chronologically and records positions whenever the effective binding changes; `objective-route-execution.ts` recovers a unique durable task from verified origin rows before settlement (retaining ambiguous obligations), widens pinned failed attempts to verified same-task rerun successors while preserving pre-dispatch exclusions, and shares a settlement check across immediate and recovered dispatch that requires reviewable evidence or a proven no-start cancellation on every relevant attempt; `delivery-proof.ts` and `delivery-coordinator.ts` capture the annotated tag object ID before installing the ref via create-only `update-ref` and require that object ID in local and remote proof (`proveTagReceipt`, `proveTag`, `pushTag`), with `test/project-rule-composition.test.ts` asserting `observedObjectSha` and the remote unpeeled ref on push; `completion-account.ts` reserves complete delimited relative paths before suffix attribution (including unknown paths) and credits only exact normalized matches; `repo-tier-policy.ts` consumes grouped `read`/`unset` options and operands in order, keeps indexed or conflicting unsets unknown, and infers absence only from definite whole-variable unsets; `audit-harness-security.mjs` preserves dequoted command/flag tokens and connects forwarded executable substitutions to the receiving pipeline while masking inert output arguments separately; `semantic-project-rule-controller.ts` measures Markdown indentation in columns with CommonMark 4-column tab stops (`advanceIndentCols`, `leadingIndentCols`), and `rule-evidence-helpers.ts` allows optional YAML node properties (`&anchor`, `!tag`) before block scalar indicators in `YAML_BLOCK_SCALAR_KEY_RE`. |
| 2026-12-27 | Round 17 invariants: `semantic-project-rule-controller.ts` keeps an ancestor container indent stack (`containerIndents`) across nested list dedents so fences returning to an outer list column stay recognized; `rule-evidence-helpers.ts` distinguishes YAML verbatim tags (`!<...>`, allowing commas) from shorthand tags in `YAML_BLOCK_SCALAR_KEY_RE`; `test/project-rule-composition.test.ts` fixes the immediate tag-swap `tagName` TDZ capture and adds regressions covering started-attempt expiry with queued cancellation (`supersededAttemptIds`, `executionObserved`, store round-trip, pruned failure-closed, recovery review), symbolic tag ref rejection and signing configuration enforcement (`tag.gpgSign`/`tag.forceSignAnnotated`/`gpg.program`), nested-list fence dedent, verbatim YAML tag frontmatter, and unquoted relative path span reservation (`resolveClaimedPaths`). |
| 2026-12-27 | Round 18 invariants: `model-registry-contract.ts`, `extensions/runner.ts`, `extension-binding-controller.ts`, `extension-ui-host.ts`, and `pending-input-queue-controller.ts` expose a frozen runner-bound `ctx.modelRegistry` view (keeping `createReloadSnapshot`/`restoreReloadSnapshot` host-only on `ModelRegistry`), require recorded provider ownership on `unregisterProvider`, and honor `retiringProviderRunner` during reload/unload shutdown; `source-registry.ts`, `api-registry.ts`, and `provider-mutation-stack.ts` restore on binding-owner changes even for deeply equal configs and reserve monotonic API order for explicit `api` writes without `streamSimple` that become moves on replay; `package-manager.ts`, `resource-loader.ts`, and `runtime-builder.ts` persist effective `baseDir` through admission and both import paths, reconcile loaded disk extensions against current admission (preserving inline/synthetic entries), retain initial local CLI resolution verbatim with `exact` resolution (no trimmed-sibling transfer after deletion), and resolve live-load paths before acquiring the runtime writer lease; `objective-route-execution.ts` requires recovery evidence ordered after the last started expiry using durable `task.attemptIds`, preserves/migrates identifiable Round 16 legacy `preAttemptIds` expiry rows while keeping ambiguous rows unmigrated and pending; `delivery-proof.ts` uses exact `show-ref --verify` queries (preventing nested-ref fallback), forwards `committer.*` config alongside `user.*`/`gpg.*`/`tag.*`/`i18n.*` into isolated signing, and revalidates `beforeWrite`/clean HEAD/worktree identity after object preparation and synchronously before `mktag` and `update-ref`; `shell-command-parser.ts`, `repo-tier-shell-vars.ts`, and `repo-tier-policy.ts` carry raw token text for quote-aware pre-command destination expansion (strict fallback on destination vars), evaluate pipelines as isolated conditional operands, and route `HOME`/`CDPATH`/`TMPDIR` through wildcard-aware `lookupShellVar`; `audit-harness-security.mjs` tracks `case` arms and control-flow keywords (`if`/`while`/`until`/`time`) while gating quoted-prose fallback strictly on `inQuotedLiteral`; `semantic-project-rule-controller.ts` consumes consecutive CommonMark nested list markers per line, `rule-evidence-helpers.ts` tracks multiline YAML pending block scalar values across continuation lines, and `completion-account.ts` determines unquoted relative path spans and sentence boundaries independently of `changedPaths`. Pinned by updated regressions in `test/sdk-public-surface.test.ts`, `test/project-rule-composition.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 19 invariants: `extensions/virtual-modules.ts`, `extensions/loader.ts`, and `entry/host-extension-modules.ts` register the missing `@caupulican/pi-ai` (`command-code-catalog`, `history-work`, `timer-port`, `value-guards`) and `@caupulican/pi-tui` (`terminal-raw-mode`) subpaths ahead of package roots; `extensions/lifecycle.ts`, `extensions/runner.ts`, `extension-binding-controller.ts`, `runtime-builder.ts`, `agent-session.ts`, and `agent-session-runtime.ts` track inactive extensions across shallow clones via `disposers`, keep `retiringProviderRunner` active through reload/unload disposers (separating host cleanup into `unregisterExtensionProviders`), require an active owning extension path for all `ctx.modelRegistry` writes (including `withSession` and `createToolContext`), and route `setProviderModelScope` through transactional per-provider scope stacks in `ProviderMutationStack`/`ModelRegistry`; `ProviderMutationStack.recordWrite` captures applied orders for real API/OAuth moves alongside reserved dormant orders so stacked rollbacks preserve newer handlers; `resource-loader.ts`, `profile-filter-controller.ts`, and `runtime-builder.ts` revalidate explicit grants via fresh `isExtensionPathAdmitted` during reconciliation/reload and refresh/republish `_toolProfileFilter` on tool-only profile changes; `delivery-proof.ts` pins `--no-follow-tags` and synchronous post-await `assertReadyToWrite` on `push`/`pushTag` (and `--untracked-files=all` across `delivery-proof.ts`, `delivery-intent.ts`, and `worktree-ownership.ts`); `objective-route-execution.ts` fails closed when a started expiry's task row is absent; `repo-tier-shell-vars.ts` and `repo-tier-policy.ts` fold POSIX line continuations before prefix matching (handling multiline/`+=`/`env`), expand caller words once against pre-command vars using unbindable `$?` for unresolved slots, and let `execPipeline` alone isolate stages so `lastpipe` final-stage mutations merge; `audit-harness-security.mjs` gates flow keywords on command start, splits `hdr-word`/`hdr-in`, decouples quote vs executable substitution depth (`MAX_EXEC_SUBST_DEPTH = 16`), and reports over-budget scripts via `coverage.skipped` + `incomplete-script-inspection`; `rule-evidence-helpers.ts` scans YAML header keys outside quoted strings (`yamlHeaderValueKind`); and `completion-account.ts` consumes full horizontal whitespace runs while preserving exact reserved bytes. Pinned by updated tests in `test/sdk-public-surface.test.ts`, `test/project-rule-composition.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 20 invariants: `kernel/delivery-intent.ts`, `delivery-intent.ts`, `delivery-bundle.ts`, `delivery-coordinator.ts`, and `delivery-proof.ts` centralize exact branch/tag/remote/endpoint validation (`refs/heads/` parity for branch grants), pin resolved single-valued push endpoints (`git remote get-url --push --all`) with configured-remote collision and chained `insteadOf`/`pushInsteadOf` fixed-point checks, re-verify live upstream/endpoint between `assertReadyToWrite` guards, and dispatch/prove against the exact pinned endpoint (updating `delivery-composition.test.ts` and splitting the Windows-timed `project-rule-composition.test.ts` real-Git suite into independent tests); `shell-command-parser.ts`, `repo-tier-shell-vars.ts`, and `repo-tier-policy.ts` handle POSIX `$'...'` `\'` escapes and ANSI-C decoding, model variable bindings as a `set`/`unset`/`unknown` + exportability lattice (projecting only exported vars into child processes and taking `${var:-fallback}` only for proven absent/empty values except untracked `TMPDIR`/`TMP`/`TEMP`), perform exact POSIX IFS field splitting with `maySplit`/`unresolved` security-arg gating, preserve equal known cross-prefix references while failing closed on unresolved `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/`GIT_CONFIG_PARAMETERS`, peel bare `command`/`builtin` wrappers before stateful builtin dispatch, and fail closed on unparseable `bash`/`shell` commands; `extensions/types.ts`, `extensions/factory-runtime.ts`, `extensions/runner.ts`, `sdk-activation-transaction.ts`, `resource-loader.ts`, `extension-binding-controller.ts`, and `runtime-builder.ts` enforce active generation identity (`extension.disposers`) on factory/provider writes and retire displaced live-replacement generations inside a rollback-safe provider transaction; `sdk.ts`, `session-wiring-core.ts`, `session-lifecycle-ops.ts`, `profile-filter-controller.ts`, and `runtime-builder.ts` preserve explicit SDK `toolProfileFilter` separately alongside settings filters across reconciliation and reload; `session-lifecycle-ops.ts` and `session-shutdown.ts` arm `retiringProviderRunner` before ordinary session shutdown through disposal; `runtime-builder.ts` rejects denied exact `reloadExtension` requests inside `_reloadOnce` so rollback drops tentative grants; `audit-harness-security.mjs` splits `pat-start`/`pat` for empty `case ... in esac` and `(esac)` inside substitutions; `rule-evidence-helpers.ts` classifies YAML header value kinds before post-blank prose checks; and `completion-account.ts` reserves extensionless spaced relative spans up to `SUPPRESSION_VERBS` independently of changed paths. Pinned by updated regressions in `test/repo-tier-and-test-guard.test.ts`, `test/sdk-public-surface.test.ts`, `test/project-rule-composition.test.ts`, `test/delivery-composition.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 21 invariants: `kernel/delivery-intent.ts`, `delivery-intent.ts`, `delivery-coordinator.ts`, `delivery-proof.ts`, and `finalization-coordinator.ts` bind local push destinations to canonical `realpath` + `(dev, ino)` repo identity (`LocalGitDestinationIdentity`), re-verify live upstream/endpoint/collision/fixed-point/local identity after the last `beforeWrite` callback (and before `ls-remote` proof), suppress mutable shorter-prefix URL rewrites via `GIT_CONFIG_COUNT` on spawned `git push`/`ls-remote`, keep raw credential-bearing URLs private by sanitizing receipts, Git error messages, and the `JEV-027` payload copy (`sanitizeDeliveryEndpoint`/`formatDeliveryReceiptEndpoint`/`sanitizeDeliveryErrorText`), and extend `VirtualGit.dispatch` (`session-fixture.ts`) for `config --null --get-all`/`--get-regexp`, `remote`, `check-ref-format`, and `-z` status; `resource-loader.ts`, `package-manager.ts`, `extension-binding-controller.ts`, `session-lifecycle-ops.ts`, and `runtime-builder.ts` unify pure admission checks (`getExtensionAdmissionDenial`/`extensionDenial`) so denied paths never reach `loadSingleExtension`, skip recovery reload after a complete `runLiveExtensionLoad` rollback, unify embedded `<resource-profile>` discovery across packages and admitted `AGENTS.md` before deriving `_toolProfileFilter`, and close mutation admission plus arm a permanent `sessionRetiring` guard in `beginExtensionShutdown()` (blocking in-flight commits); `edge-policy.ts`, `repo-tier-shell-vars.ts`, new `repo-tier-shell-decl.ts`, and `repo-tier-policy.ts` separate `declNameref`/`declTransform` (fixing `export -n X`, dropping `export -p` skip, marking `readonly`/`declare -i/-l/-u/-a/-A` persistent, and tracking persistent `declare -n` namerefs across writes/`read`/`printf`/`unset`/`for`/`if`), parse declaration `+=` appends uniformly with `expOverride`, propagate splitting context into unquoted `${var:-fallback}` defaults while resetting/poisoning inherited `IFS` on fresh shells, and preserve `ExpandedShellArg` metadata across skipped git/`env` global operands, inline git aliases, and multi-child wrappers; `audit-harness-security.mjs` admits `<`/`>` in `rightOk` and excludes redirection `&`/`|` (`>&`/`<&`/`&>`/`>|`) from resets; `rule-evidence-helpers.ts` carries multiline quoted YAML scalar state across lines; and `completion-account.ts` looks ahead past `SUPPRESSION_VERBS` inside spaced filenames before confirming predicate termination. Pinned by updated regressions in `test/repo-tier-and-test-guard.test.ts`, `test/sdk-public-surface.test.ts`, `test/project-rule-composition.test.ts`, `test/delivery-composition.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 22 invariants: `kernel/storage/bounded-file.ts`, `kernel/path-scope.ts`, `delivery-intent.ts`, `delivery-coordinator.ts`, and `delivery-proof.ts` enforce exact raw private endpoint equality in `resolvePinnedTarget` (never substituting from sanitized display forms and never echoing sanitized `pushed.endpoint` back into `git.proveDelivery`), run synchronous `assertReadyToWrite` immediately before `commit`/`push`/`pushTag` after the final async check, anchor relative/`~`/`file://`/`gitdir:`/`commondir` paths via `anchorPathWithoutCollapsingDotDot` + `resolveAnchoredRealpathSync` so `realpathSync.native` traverses symlinks before `..` (while rejecting Windows drive-relative paths), and read `.git`/`commondir` markers through non-blocking regular-file-verified `readBoundedRegularTextSync(..., 8192)`; `settings-manager.ts`, `extension-import-authority.ts`, `package-manager.ts`, `resource-loader.ts`, `extension-binding-controller.ts`, and `runtime-builder.ts` apply `extensionDenial` pre-import across bulk `reload()`, `loadAdmittedExtension`, `getReconcilableExtensionCandidates`, and `reconcileLoadedExtensions`, evaluate profile-discovery eligibility purely against authored settings (`{ includeDiscovered: false }`) with one atomic `replaceDiscoveredResourceProfileDefinitions` publish, check `_mutationAdmissionClosed` before `loader.commitReload?.()` while invalidating `previousRunner` and retaining committed `newRunner` under `sessionRetiring` if shutdown races after commit (never restarting disposed runners), and restore exact original `[A, B]` extension order in `restoreDisplacedExtensions` (marking rollback incomplete if the hook is absent or order/identity diverges); `repo-tier-shell-vars.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-policy.ts` relocate `peelEnvPrefix`/`posixShellInlineScript` cleanly, poison all existing keys alongside `*` via `poisonVarMap` on wildcard `env -u`/nameref uncertainty, track assigning parameter/arithmetic expansions left-to-right via `scanWordMutations`/`collectArithAssignTargets` plus subscripted `parseShellPrefixAssign`/`let`/`mapfile`/`readarray`/`getopts` and poisoned unparseable-compound fallbacks, and carry `-a`/`-P`/`-o`/`-O`/`SHELLOPTS`/`BASH_ENV` into child inline shells; `scripts/audit-harness-security.mjs` consumes unquoted redirection operators atomically via `matchUnquotedRedirOp` and tracks `canStartComment` across all scanners; `rule-evidence-helpers.ts` tracks multiline YAML flow collections (`scanYamlFlow`) in `unterminatedHeaderSlice`; and `completion-account.ts` keeps tentative `end` across secondary `SUPPRESSION_VERBS` tokens until `awaitingVerbAfterExt`. Pinned by updated regressions in `test/sdk-public-surface.test.ts` (split B1/B2 shutdown subcases + #4/#5/#12), `test/project-rule-composition.test.ts` (paired tilde fixture, `Set` equality, split `5B-1`/`5B-2`/`5B-3` for Windows 30s timeout + #1/#2/#3/#10/#11/`Later`), `test/delivery-composition.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 23 invariants: `kernel/path-scope.ts`, `read-scope-admission.ts`, `read-only-shell-policy.ts`, `delivery-intent.ts`, `delivery-coordinator.ts`, and `delivery-proof.ts` move symlink-safe `anchorPathWithoutCollapsingDotDot`/`resolveAnchoredRealpathSync` into the kernel with bounded `ENOENT`/`ENOTDIR`-aware `resolvePhysicalGitDirAtRootSync`/`resolvePhysicalGitMetadataSync` (preserving macOS lexical `/var` spelling when physically identical, failing closed on invalid metadata in `read-scope-admission.ts`/`read-only-shell-policy.ts`, and running pre-`git rev-parse` in `resolvePhysicalDeliveryIdentity` so FIFOs reject in <1ms alongside `--show-toplevel`/`--git-dir`/`--git-common-dir` parity), freeze/clone `LocalGitDestinationIdentity` synchronously before any await while always preferring private `admittedLocal`, separate pre-certification `beforeWrite` from synchronous side-effect-free `assertAuthority` (5th slot on `tag`, 4th on `push`/`pushTag`), and execute `commit` in a detached scratch `GIT_DIR` bound to `approvedParent` and certified `tempIndex` (preserving hooks and signing, verifying `^{tree}`/`^`/absent `^2`/unchanged `HEAD` symref, checking `assertAuthority` synchronously before atomic CAS `git update-ref`, and syncing only `paths` in the real index); `settings-schema.ts`, `settings-manager.ts`, `extension-import-authority.ts`, `package-manager.ts`, `profile-filter-controller.ts`, `extensions/loader.ts`, `extensions/runner.ts`, `extension-binding-controller.ts`, `resource-loader.ts`, `runtime-builder.ts`, and `startup-checks.ts` evaluate package discovery against a temporary registry holding authored settings plus the current scan's admitted `AGENTS.md` definitions (`ResourceProfileLookupOptions.discoveredDefinitions`), unify scope-aware admission (`"temporary"` default) across live load, isolated `extensionify`, eager, and lazy imports (`ExtensionLoadSpec.assertAdmitted` + `ExtensionRunner.guardLazyTool`), abort/settle live replacement safely during shutdown without restoring disposed owners or triggering recovery reloads, restore exact `"This extension ctx was discarded because reload failed; Pi restored the previous valid runtime."` invalidation copy, and delete the retaining `displacedOrderByCandidate` WeakMap; `repo-tier-shell-vars.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-policy.ts` record poisoned-nameref assignments in `applyShellAssignment` (`(( GIT_CONFIG_COUNT = 1 ))` + `GIT_CONFIG_PARAMETERS`), track `PWD`/`OLDPWD` at shell entry and across directory changes, enforce `BASH_ENV` on every effective `bash` invocation, unify source-order `scanWordInOrder`/`scanArithInOrder` (same-word `${F:=...}$(...)`, process substitutions, `let`/`declare -i`/`$((...))` arithmetic var references with cycle/depth guards and `numeric` unknown tracking), and evaluate `mapfile`/`readarray -C` callbacks via bounded 2-pass fixpoint; `scripts/audit-harness-security.mjs` removes duplicated redirection regexes in favor of structured `readShellToken`/`resolveRedirToken` handling separated descriptors (`2>& 1 sh`), empty quotes (`>"" sh`), and chained attached redirections; `rule-evidence-helpers.ts` loops consecutive YAML `-`/`?`/`:` block indicators preserving innermost indentation; and `completion-account.ts` splits `CLAUSE_PREDICATE_VERBS` out of `SUPPRESSION_VERBS` to stop lookahead at finite clause verbs. Pinned by updated regressions in `test/sdk-public-surface.test.ts`, `test/project-rule-composition.test.ts`, `test/delivery-composition.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 24 invariants: `kernel/path-scope.ts`, `delivery-bundle.ts`, new `delivery-bound-commit.ts`, `delivery-proof.ts`, and `delivery-coordinator.ts` enforce exact `"gitdir: "` prefix and preserve trailing filename whitespace in `readGitMarkerDirSync`/`readCommonDirEntrySync` (plus CRLF-safe `gitOutput`/`execFileText` and `gitOutput` for `--git-path`), bind `headRef` at baseline/certification and publish via atomic `update-ref --no-deref --stdin -z` (`symref-verify HEAD` / `verify HEAD` with older-Git fallback), validate real index entries under exclusive `.git/index.lock` before publishing and report `CommitIndexSyncError` (`{ sha, indexRepairPending: true }`) if rename fails post-publish, fail closed on unsafe `config.worktree` or effective config mismatch (`includeIf.onbranch:*`, relative `include.path`), recheck `shouldSignAnnotatedTag` after the final `tag()` callback, and add `--git-dir` to `VirtualGit.revParse`; `resource-loader.ts`, `runtime-builder.ts`, `sdk.ts`, `extensions/factory-runtime.ts`, `extensions/runner.ts`, `package-manager.ts`, and `settings-manager.ts` forward outer `getExtensionAdmissionDenial` through delegated `reload()` and `applyPendingProviders`, stage lazy factory tool registrations until accepted (setting `lazy.loaded = true` before `refreshTools()` and backing `guardLazyTool` with the shared load promise), match project resource profiles across both `baseDir` and `projectDir` (allow OR, block OR-to-deny), and prune resolved `profileDiagnosticKeys` from `this.errors` inside `refreshProfileRegistry()`; `repo-tier-shell-vars.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-policy.ts` enforce POSIX simple-command order (words -> prefix expand -> `redirs` -> builtin/dispatch using `preRedirVars`), merge `pre` into `orSt` on `&&`/`||` lists so failed `cd` never poisons `||`, converge `runMapfileCallback` up to 8 passes (fail-closed on non-convergence/budget), resolve `${expr}`/`$expr` in arithmetic (`(?<![A-Za-z0-9_$])` lookbehind), and persist `declare -i` via `integerVars`; `scripts/audit-harness-security.mjs` consumes balanced substitutions in `readShellToken` (`findParamSubstClose`) and routes wrapper/receiver scanning through shared `readNextReceiverArg`; `rule-evidence-helpers.ts` tracks explicit `? paths`/`? globs` keys through the following `:` indicator; and `completion-account.ts` adds bounded `hasExtThenSuppressionVerb` lookahead for unknown prefixes. Pinned by updated regressions in `test/sdk-public-surface.test.ts`, `test/project-rule-composition.test.ts`, `test/delivery-composition.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 25 invariants: `delivery-proof.ts`, `delivery-bound-commit.ts`, `delivery-coordinator.ts`, `delivery-bundle.ts`, and `delivery-intent.ts` preserve exact symbolic `HEAD` (including trailing U+00A0 branch names) with matching `VirtualGit` behavior, enforce canonical `approvalBinding` tying `commit()` to the exact certified `(parent, tree, paths, expectedIndexState)` snapshot, run scratch commits in an isolated `tmpGitDir` on the admitted branch name and publish via an isolated `tmpPubGitDir` forwarding `config.worktree`, guard both `index.lock` and `HEAD.lock` with identity-checked `OwnedLockHandle` acquisition/install/release, reconcile interrupted ref updates into `published_exact`/`published_superseded`/`not_published`/`indeterminate` (`CommitPublicationIndeterminateError` + preserved `detail.sha` when `proveDelivery` throws post-commit), defer `post-commit` until after real publication and index sync, and snapshot/verify full tag signing config (`user.*`/`committer.*`/`gpg.*`/`tag.*`/`i18n.*`, `committerIdentity`, `GNUPGHOME`) through the final `tag()` callback (`tag_signing_policy_changed`); `resource-loader.ts`, `runtime-builder.ts`, `extensions/runner.ts`, `extensions/factory-runtime.ts`, `package-manager.ts`, and `settings-manager.ts` evaluate multi-`baseDir` project resource profiles, apply outer `getExtensionAdmissionDenial` before embedded `<resource-profile>` checks, expose a live filtered `Map` view, track lazy factory registrations through `pending`/`live`/`discarded` states, and run post-await admission rechecks; `repo-tier-shell-vars.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-policy.ts` evaluate assignment-only prefixes left-to-right, track two-state `ok`/`fail` control flow with `!` negation, resolve arithmetic parameter substitutions, and treat unresolved `mapfile`/`printf` options fail-closed; `scripts/audit-harness-security.mjs` propagates audit budgets, unifies `stepShellWrapper`, and handles parameter expansions inside double quotes (`insideDouble`); `rule-evidence-helpers.ts` rejects multiline explicit YAML `?` keys and block scalar keys targeting scope names; `completion-account.ts` consumes lookahead end positions so unrelated spaced prefixes never steal suffix credit; and `cli/args.ts` restores help-template blank lines. Pinned by updated regressions in `test/project-rule-composition.test.ts` (split `5B-1a`/`5B-1b` + new `5B-4`), `test/delivery-composition.test.ts`, `test/sdk-public-surface.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 26 invariants: `delivery-bound-commit.ts`, `delivery-proof.ts`, `delivery-coordinator.ts`, and `objective-execution-controller.ts` treat `ENOTDIR` identically to `ENOENT` in hook/stat checks (e.g. `/dev/null` parent probes), reject staged-index drift on `commit()`/`certifyOwnedCandidate()` with non-retryable plain `Error("index_staging_conflict")` (clearing prior `certifiedBindings` on `certifyOwnedCandidate()`), isolate attached publication in `tmpPubGitDir` preserving admitted branch context (`includeIf.onbranch:*` hooks) while executing detached `reference-transaction` (`prepared`/`aborted`/`committed`), separate lock inode ownership (`isOwnedLockPathSync`) from SHA-256 byte integrity (`hasExpectedLockBytesSync`, rejecting same-size in-place tamper as `lock_tampered` / `CommitIndexSyncError`), map abnormal killed/aborted `update-ref` reconciliation (including rollback to `approvedParent`) to `CommitPublicationIndeterminateError`, retain recorded delivery receipts (`sha`/`indexRepairPending`/`publicationIndeterminate`) on aborted signals in `ObjectiveExecutionController` (`delivery_interrupted` / `unrecoverable` without finalizing) and post-push `proveDelivery` throws in `pushCandidate`, use CRLF-safe `gitOutput` for `ls-remote` proofs, and append worktree `logs/HEAD` reflog entries on attached and detached commits (`core.logAllRefUpdates`); `resource-loader.ts`, `runtime-builder.ts`, `extensions/loader.ts`, `extensions/runner.ts`, `extensions/factory-runtime.ts`, and `package-manager.ts` enforce lexical+canonical admission with metadata-only `getDiscoverableExtensionPaths`, eager `assertAdmitted` checks, and `ownsExtension` ownership checks alongside atomic registration, synchronous rollback, pending lazy staging, read-only filtered views, and `extension.storage` rollback; `repo-tier-shell-vars.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-policy.ts` fix empty-condition `for` loops, pre-dispatch redirection failure handling, background `&` subshell wrapping, arithmetic adjacency/operator-pasting/`$'1'`, and `printf %n`; `scripts/audit-harness-security.mjs` tracks `substSink`, active quote context, and 32-step `incomplete` budget caps; `rule-evidence-helpers.ts` decodes YAML keys via `parseYaml` and tracks `blockContentIndent` for dedented block-scalar comments; and `completion-account.ts` fixes extensionless `Dockerfile` lookahead attribution. Pinned by updated regressions in `test/project-rule-composition.test.ts` (split `5B-1b`/`5B-1c` + `5B-5` + #11/#12), `test/delivery-composition.test.ts`, `test/sdk-public-surface.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs`. |
| 2026-12-27 | Round 27 invariants: closes Codex R26 `#1`–`#12` + `Later` and extracts owned lockfile custody, regular-file I/O, and worktree `HEAD` reflog append into `delivery-lock-reflog.ts`; `delivery-bound-commit.ts`, `delivery-lock-reflog.ts`, `delivery-proof.ts`, `delivery-bundle.ts`, `delivery-coordinator.ts`, `delivery-intent.ts`, `execution-charter.ts`, and `objective-execution-controller.ts` preserve literal POSIX backslashes in hook shims and `commondir`, preserve exact tag names (e.g. `"v1\u00a0"`) without trimming (`" v1 "`/`"   "` rejected as `tag_name_invalid`, explicit `tag_name: ""` never borrowing from prompt text), snapshot and verify `reference-transaction` hooks through publication callbacks (`commit_hooks_changed`), pass the protected candidate `GIT_INDEX_FILE` to attached `reference-transaction` hooks, run detached `prepared` without `--ignore-missing` and send `aborted` once on pre-rename failure, preserve tampered owned lockfiles on `releaseOwnedLockSync` while rejecting zero `dev`/`ino` in `hasReliableFileIdentity`, still append worktree `logs/HEAD` reflog entries before rethrowing `CommitIndexSyncError` on detached index-sync failure, add `DeliveryRecoveryReceiptStore` (`record`/`get`/`take`), and serialize/revoke superseded `certifyOwnedCandidate` generations (including re-certification inside `beforeWrite`, throwing `certification_superseded`); `resource-loader.ts`, `runtime-builder.ts`, `extension-binding-controller.ts`, `extension-import-authority.ts`, `extensions/loader.ts`, `extensions/runner.ts`, `extensions/factory-runtime.ts`, `extensions/types.ts`, `package-manager.ts`, `sdk-activation-transaction.ts`, `session-lifecycle-ops.ts`, `settings-manager.ts`, `goal-session-controller.ts`, `memory-controller.ts`, and `session-contracts.ts` complete R26 extension admission/lifecycle/rollback hardening; `repo-tier-policy.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-shell-vars.ts` close remaining shell-analysis findings; `scripts/audit-harness-security.mjs` threads `markUnclosed` and full substitution ranges through `stepNestedSubst`/`findParamSubstClose` (closing `curlUnclosedSingle` and parameter-substitution pipeline cases); `rule-evidence-helpers.ts` preserves `afterQ` and scans plain keys across multiline YAML flow collections (`{ ? paths\n : src/** }`, `{ paths\n : src/** }`, `{ ? paths # comment\n : src/** }`, `{ "paths"\n :"src/**" }`); and `completion-account.ts` retains exact/provisional lookahead ends across non-predicate suppression adjectives (`./other/this is a disabled test.ts suppresses a warning`). Fixes all 5 `5B-5` fixture bugs (`r26-hook-symlink`, `r26-detached-reftx`, `r26-tag-final-cb`, `r26-post-publish-switch`, `r26-head-reflog-detached`) and adds Round 27 regressions in `test/project-rule-composition.test.ts` (`5B-6`, #11, #12), `test/delivery-composition.test.ts`, `test/sdk-public-surface.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs` (plus 709 AST-safe pure blank-line deletions across 11 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736239/736241`). |
| 2026-12-27 | Round 28 invariants: closes Codex R27 `#1`–`#12` + `Later` and all 3 R27 CI fixes (`echoDepth17PipedSh`, `delivery-composition.test.ts:936`, `repo-tier-and-test-guard.test.ts:2272`); `delivery-bound-commit.ts`, `delivery-lock-reflog.ts`, `delivery-proof.ts`, `delivery-bundle.ts`, `delivery-coordinator.ts`, and `execution-charter.ts` enforce pre-scratch `assertReadyToWrite` and `assertApprovalBinding`, post-`liveCfg`/post-`pubMetaRaw`/pre-`prepared`/pre-`update-ref` `assertHeadAndLocksSync`, final post-`assertTagSigningPolicyUnchanged` `assertReadyToWrite` in `tag()`, strict prompt tag directive validation (`normalizePromptTagToken`/`TAG_DIRECTIVE_RE` accepting `v1+build.7` and trailing-period `v1.0.0.`, rejecting `v1~1`/`v1..2`/`v1:rc1` as `tag_name_invalid` and conflicting directives as `tag_name_required` without granting branch `push`), detached `verifyAdmittedRefTxSync()` preventing replacement Hook B execution on `aborted`/`committed` while preserving primary failure (`commit_hooks_changed` or Hook A's error), same-inode `HEAD.lock` tamper rejection before `writeOwnedLockBytesSync`, `index.lock` external-byte preservation when `replaceLockFromFileSync` source open fails (missing or symlink `srcPath`), and `logs/HEAD` append before detached `reference-transaction committed`; `resource-loader.ts`, `runtime-builder.ts`, `extension-binding-controller.ts`, `extension-import-authority.ts`, `extensions/factory-runtime.ts`, `extensions/runner.ts`, `extensions/types.ts`, `package-manager.ts`, `sdk-activation-transaction.ts`, `settings-manager.ts`, `settings-schema.ts`, `goal-session-controller.ts`, and `session-contracts.ts` complete R27 extension/settings/lifecycle closures; `repo-tier-policy.ts`, `repo-tier-shell-decl.ts`, and `repo-tier-shell-vars.ts` close remaining shell-analysis findings; `scripts/audit-harness-security.mjs` closes `echoDepth17PipedSh` and R27 audit gaps; `rule-evidence-helpers.ts` detects YAML anchor/alias keys targeting scope names across flow and block syntax while preserving benign alias values and Markdown bold notes; and `completion-account.ts` preserves lookahead end across non-predicate adjectives and multi-extension segments inside unknown spaced paths. Fixes the R27 #3 `gitExecLocal` assertion bug in `r27-detached-reftx-missing`, updates `authCalls` sites in `test/project-rule-composition.test.ts`, and adds Round 28 regressions in `test/project-rule-composition.test.ts` (`5B-7`, #11, #12), `test/delivery-composition.test.ts`, `test/sdk-public-surface.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs` (plus 586 AST-safe pure blank-line deletions across 10 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736239/736241`). |
| 2026-12-27 | Round 29 invariants: closes Codex R28 `#1`–`#12` + `Later` and all 8 R28 CI failures; extracts `repo-tier-shell-env.ts` and moves pure receipt provers into `delivery-bundle.ts` (including `provePushReceipt` mismatch `detail` payloads with `endpoint`/`expectedSha`/`observedSha`); `execution-charter.ts`, `delivery-bound-commit.ts`, `delivery-lock-reflog.ts`, `delivery-proof.ts`, `delivery-coordinator.ts`, `delivery-intent.ts`, `finalization-coordinator.ts`, `release-delivery.ts`, and `kernel/delivery-intent.ts` mask all non-stopword tag directive spans (handling NBSP separators, tag names containing `push`/`commit`, and mixed structured/prompt tag conflicts and `tag_push: false`), enforce synchronous `verifyTagDispatchSync` on the final `tag()` call (unsigned `#4`, signed `#5`), preserve symlinked detached `reference-transaction` `$0` (`info.hookPath`) while still verifying target identity in `verifyAdmittedRefTxSync`, reject hardlinked lockfiles (`nlink !== 1n`) and track exact bytes written on partial-write failures so concurrent external overwrites survive `releaseOwnedLockSync`, and append attached `.git/logs/HEAD` before post-publish `show-ref` verification while retaining the post-`show-ref` `verifyHeadAttached()` check before index install; `resource-loader.ts`, `runtime-builder.ts`, `extension-binding-controller.ts`, `extensions/factory-runtime.ts`, `extensions/types.ts`, `settings-manager.ts`, `settings-rules.ts`, `settings-schema.ts`, `session-lifecycle-ops.ts`, `session-wiring-runtime.ts`, `goal-session-controller.ts`, `memory-controller.ts`, and `agent-session-composition.ts` complete R28 extension/settings/lifecycle closures; `repo-tier-policy.ts`, `repo-tier-shell-decl.ts`, `repo-tier-shell-vars.ts`, and `repo-tier-shell-env.ts` close remaining shell-analysis findings; `scripts/audit-harness-security.mjs` closes R28 audit gaps; `rule-evidence-helpers.ts` tracks defined YAML anchors (ignoring `&` in comments/quoted strings and benign alias values while catching block-scalar anchor headers reused as alias keys); and `completion-account.ts` excludes single-segment stop words from `suffixOwners`, keeps `sawExt` from the initial token, and requires a clause predicate during extension-prefix lookahead. Updates `5B-1b` (`commit-auth-move-head` -> `refs/heads/main`, `commit-auth-switch-branch` -> `authCalls === 4`), `5B-6` (`Xxpected-bytes`), and `provePushReceipt` `push_remote_mismatch` `detail` (`endpoint: bareB`, `observedSha: nextSha`), and adds Round 29 regressions in `test/project-rule-composition.test.ts` (`5B-8`, #10, #12), `test/delivery-composition.test.ts`, `test/sdk-public-surface.test.ts`, `test/repo-tier-and-test-guard.test.ts`, and `scripts/audit-harness-security.test.mjs` (plus 610 AST-safe pure blank-line deletions across 12 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736231/736241`). |
| 2026-12-27 | Round 30 invariants: closes Codex R29 `#1`–`#12` + `Later` and all 8 R29 CI `52092834712` failures; extracts `context-file-discovery.ts` (shrinking `resource-loader.ts` to `1533/1648`) and moves builtin/unresolved-arg helpers from `repo-tier-shell-vars.ts` into `repo-tier-shell-env.ts`; `execution-charter.ts`, `kernel/delivery-intent.ts`, `objective-execution/delivery-intent.ts`, `delivery-bundle.ts`, `delivery-lock-reflog.ts`, `delivery-bound-commit.ts`, `delivery-proof.ts`, `delivery-coordinator.ts`, `release-delivery.ts`, `finalization-coordinator.ts`, `objective-execution-controller.ts` (`1949/1955`), `goal-objective-terminal.ts`, and `goal-session-controller.ts` bind negated/article/compound tag wording before branch push grants, enforce strict HTTP(S)/scheme-relative `sanitizeDeliveryRegistry` + Unicode line-separator stripping at receipt/JEV-028 boundaries, move delivery error types into `delivery-bundle.ts`, check config/env synchronously after final authority callbacks and invoke detached `reference-transaction` directly via `git hook run` (eliminating `ref-tx-hooks` shim while pinning dir+hook identity and per-phase `wx` stdin), verify lockfile fd+path identity/size/`nlink === 1n` both before and after `fs.readSync` hashing and after `onBeforeRename` (handling `isPreRenameLockErr`), return exact `completedState` from `settleObjectiveTerminal` to suppress false recovery warnings on normal completion, and reconcile ambiguous/aborted `push`/`pushTag` exits with bounded independent `ls-remote` preserving `publicationIndeterminate`; `utils/paths.ts`, `context-file-discovery.ts`, `resource-loader.ts`, `package-manager.ts`, `settings-schema.ts`, `settings-rules.ts`, `settings-manager.ts`, `extension-import-authority.ts`, `extensions/types.ts`, `extensions/factory-runtime.ts`, `extension-binding-controller.ts`, `session-lifecycle-ops.ts`, `session-runtime-ports.ts`, and `runtime-builder.ts` restore `resourceProfiles: ["p"]` on 3 `sdk-public-surface.test.ts` loader calls, publish derived filters and tool state atomically with `_toolSurfaceNeedsRebuild` and transactional `assertCommitted` inside `refreshToolRegistry`, bind `AGENTS.md` bytes/canonical/origin at read time with Windows case-insensitive path matching and provenance-separated `projectDiscoveredResourceProfileDefinitions`, add symmetric `canonicalizeParentPath`/`canonicalizeGlobPatternPath` with metacharacter escaping, and track per-generation memory provider ownership (`WeakMap` + `MemoryUndoEntry` same-path handoff); `repo-tier-shell-vars.ts`, `repo-tier-shell-decl.ts`, `repo-tier-shell-env.ts`, and `repo-tier-policy.ts` mark double-quoted variable-cardinality expansions (`"$@"`, `"${arr[@]}"`, etc.) as `maySplit` so loops merge entry state, preserve subscripted nameref targets across hops/builtins/reads/writes without dropping `integerVars`, and harden `exactFor` on protected loop vars; `scripts/audit-harness-security.mjs` wires a shared `buildLogicalShellStream` across both scanners and `scanEvalFetch` (plus nested single-quoted continuations); `completion-account.ts` requires exact normalized matches for `knownPrefix` while keeping predicate-gated lookahead; and `rule-evidence-helpers.ts` (`1191/1200`) removes raw `UNTERMINATED_SCOPE_KEY_RE` in favor of syntactic plain-key checks and strictly terminating EOF rewind for unclosed quotes/flows. Fixes `5B-1b` (alternate gitdir `HEAD=side` for call-6 CAS race) and `5B-8` (`swapAdapter` before write) and adds Round 30 regressions across all 5 test files (plus 795 AST-safe pure blank-line deletions across 14 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736230/736241`). |
| 2026-12-27 | Round 31 invariants: closes Codex R30 `#1`–`#12` + `Later`, live Tier-1 `${ cmd; }` / `${| cmd; }` bypass, all 8 Harness journeys (`node:fs` default import removed in favor of `lockReflogReadSeam`), and all remaining CI `52096885368` failures; extracts `extensions/memory-registration.ts` (shrinking `factory-runtime.ts` to `1124/1200`) and moves hook custody/resolution helpers into `delivery-lock-reflog.ts` (shrinking `delivery-bound-commit.ts` to `1087/1200`); `execution-charter.ts`, `kernel/delivery-intent.ts`, `delivery-bundle.ts`, `delivery-coordinator.ts`, `objective-execution-controller.ts` (`1949/1955`), `finalization-coordinator.ts`, `delivery-lock-reflog.ts`, `delivery-bound-commit.ts`, and `delivery-proof.ts` (`1176/1200`) parse compound tag verbs before bare tags with `"or"`/`"&"` stopwords and fail-closed affirmative disjunctions, sanitize punctuation-delimited/query-only scheme-relative URLs while separating uncut `expectedIntegrity` from capped JEV-028 display, resolve `core.hooksPath` via `anchorPathWithoutCollapsingDotDot`, verify nanosecond `mtimeNs`/`ctimeNs` across lock hashes without altering `isOwnedLockPathSync` tamper classification, and retain `publicationIndeterminate` proof details on normal nonzero `push`/`pushTag` disconnects; `settings-schema.ts`, `settings-rules.ts`, `settings-manager.ts`, `package-manager.ts` (`1745/1759`), `resource-loader.ts` (`1625/1648`), `memory-controller.ts`, `extensions/types.ts`, `extensions/memory-registration.ts`, `extensions/factory-runtime.ts`, `extensions/loader.ts`, `extensions/runner.ts` (`1191/1200`), `sdk-activation-transaction.ts`, `session-wiring-runtime.ts`, `session-lifecycle-ops.ts`, `extension-binding-controller.ts`, and `runtime-builder.ts` (`2654/2692`) add `ignoreProject` provenance classification for embedded definitions, evict profiles/extensions dependent on retargeted `AGENTS.md`, revalidate restored extension owners and guard eager tools on rollback, fix extglob-aware `GLOB_MAGIC_RE` and relative glob prefix canonicalization, and authorize atomic same-path `replaceMemoryProvider` only for designated `replacesOwners` (propagating rollback errors as `AggregateError`); `repo-tier-shell-vars.ts` (`1167/1200`), `repo-tier-shell-decl.ts` (`1189/1200`), and `repo-tier-policy.ts` (`1188/1200`) consume multi-digit positional indexes in `paramBodyMaySplitInDouble`, preserve bounded `candidates` on degraded `unknown` bindings across branches/loops (scanning before `onAssignTarget("*")`), and drop all 3 POSIX `lexShellCommand` fallbacks so tokenizer rejections fail closed; `scripts/audit-harness-security.mjs` normalizes single-quoted inner continuations for both pipeline and eval scanning while preserving `execDepth` and source spans; `completion-account.ts` (`1026/1200`) drops the 6-token caps in both lookahead loops using sticky `/y` regexes; and `rule-evidence-helpers.ts` (`1196/1200`) validates post-quote suffixes and rewinds immediately on ambiguous multiline closes. Splits `5B-1b` (`5B-1b`/`5B-1d`) and `5B-8` (`5B-8a`–`5B-8d`) for Windows 30s timeouts and adds Round 31 regressions across all 5 test files (plus 435 AST-safe pure blank-line deletions across 9 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736225/736241`). |
| 2026-12-27 | Round 32 invariants: closes Codex R31 `#1`–`#12` + `Later` and all 3 R31 CI `52100837595` failures (`audit-harness-security.test.mjs:1306`, `delivery-composition.test.ts:1465,1554,1853`), plus `assistProj` (`projectContextFiles: "off"` with `projectTrusted: true`) and stdin-fed shell execution; `execution-charter.ts`, `kernel/delivery-intent.ts`, `objective-execution/delivery-intent.ts`, `delivery-bundle.ts`, `delivery-coordinator.ts`, `finalization-coordinator.ts`, `delivery-lock-reflog.ts`, `delivery-bound-commit.ts`, and `delivery-proof.ts` (`1165/1200`) preserve trailing punctuation in `normalizePromptTagToken` with two-pass `TAG_ACTION_PLACEHOLDER` + maximal `NEG_LIST_SPAN_RE` scope scanning, re-verify live remote-name collisions/URL rewrites/local destination/clean HEAD/tag refs synchronously after the final `assertAuthority` callback via `verifyBranchPushDispatchSync`/`verifyTagPushDispatchSync`, export `deliveryGitExecSeam` (removing ESM namespace spy in `delivery-composition.test.ts:1853`), snapshot and verify `post-commit` alongside `reference-transaction` through shared `verifyAdmittedHookSync`, validate `isValidPackageIntegrity` across coordinator/prover while distinguishing missing from supplied blank/invalid integrity, recursively project all 7 receipt slots and bundle refs on `reviewBundle` only (`projectDeliveryReviewText`, preserving uncut `longSri` on returned `deliveryBundle`), split adjacent URL lists via `URL_LIST_SPLIT_RE` with pathname/path-tail defense-in-depth, and extend `lockReflogReadSeam` (`readSync`/`writeSync`/`fsyncSync`) with stable before/after/path verification of partial-write timestamps in `rewriteOwnedLockSync` (and fix `writtenDigest` double-digest hazard); `settings-schema.ts`, `settings-manager.ts`, `settings-rules.ts`, `package-manager.ts` (`1746/1759`), `resource-loader.ts` (`1648/1648`), `profile-filter-controller.ts`, `runtime-builder.ts` (`2691/2692`), `extension-binding-controller.ts`, `extensions/types.ts`, `extensions/factory-runtime.ts`, and `extensions/runner.ts` (`1192/1200`) split `projectTrustDiscoveredResourceProfileDefinitions` (gated on `projectTrusted`) from `projectDiscoveredResourceProfileDefinitions` (gated on `projectTrusted && areProjectInstructionsEnabled()`), classify global `AGENTS.md` with `{ ignoreProject: true, includeDiscovered: false }` in a bounded drift loop clearing `reloadCanonicalPaths` plus pre-commit/post-disposal checks, reconcile cached tool maps + live `_toolProfileFilter` on failed `registerTool`/lazy activation (with `reconcileIfChanged`) and enforce live `isToolAllowed` + eager `definition === def` in `ExtensionRunner`, reject retiring memory/context-memory registrations during shutdown and reconcile remaining owners excluding `preserveMemoryProviders`/`preserveContextMemoryProviders`, and decouple literal escaping from `canonicalizeGlobPrefix` in `expandGlobPatternCandidates`; `shell-command-parser.ts` (`1189/1200`), `repo-tier-shell-decl.ts` (`1193/1200`), `repo-tier-shell-env.ts` (`437/1200`), and `repo-tier-policy.ts` (`1192/1200`) expose folded `hereDocBodies`, detect `$[...]`/side-effecting `${...}`/unclosed expandable bodies, replace whole-line `((` skip with `arithStack` tracking, scan expandable here-doc bodies in POSIX 2.7.4 `inHereDoc` mode across all recursion levels (plus `${@:a}`/`${x@P}`), and gate stdin-fed shells via `isUnsafeUnjudgedShellExecution` (without exempting `-v`/`-h` or flags after `-s`/`--`); `scripts/audit-harness-security.mjs` replaces manual `cmdSubstDepth` with `findSubstClose` in `findQuotedOutputSpans`, fixes `\"` backslash-run parity and `2^depth` single-quote double-scan, and extracts nested executable `sh -c`/`eval` payloads under Choice B `execQuoteDepth < MAX_EXEC_SUBST_DEPTH` (non-recursive stubs, `budget.incomplete = true` on overflow); `completion-account.ts` (`1029/1200`) extracts `CLAUSE_CONJUNCTIONS` to halt unknown-prefix lookahead at clause boundaries while keeping spaced filenames intact; and `rule-evidence-helpers.ts` (`1197/1200`) preserves parent indentation on quoted values and flows with dedent rewind (`!isBlank && !q.mode && leadingSpaces <= q.indent`) and explicit `prev.mode === "k"` guards. Adds Round 32 regressions across all 6 test files (plus 513 AST-safe pure blank-line deletions across 10 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736183/736241`). |
| 2026-12-27 | Round 33 invariants: closes Codex R32 `#1`–`#12` + `Later` and both R32 CI `52104995673` failures (`audit-harness-security.mjs:1267` `ReferenceError: idx is not defined` and `delivery-composition.test.ts:1664` `publish_id_mismatch`); introduces pure L0 `kernel/tool-contracts/posix-shell-options.ts` (`classifyPosixShellInvocation`, regenerating `docs/architecture.md`) shared by `read-only-shell-policy.ts`, `repo-tier-shell-env.ts`, and `credential-exposure-guard.ts` (closing `-O`/`+O`/`--rcfile`/`--init-file`/`-C`/`-Oe`/`-Oc`/`--rcfile --version`/`-es --version`/`bash -c --` gaps and dropping `isShellQueryOnly`); `execution-charter.ts` runs case-insensitive negated-span matching directly on `negScopePrompt`/`branchPushPrompt` (fixing length-changing Unicode offsets like `İstanbul: do not push tag v1`), extends `NEG_ITEM_SRC` for deploy/publish/release/branch phrases, and filters deploy targets/release/branch grants by `negSpans`; `delivery-intent.ts`, `delivery-proof.ts`, and `delivery-bound-commit.ts` disable external `core.fsmonitor` during read/status checks (without mutating `gitExec` `args[0]`) and reorder `status`/`rev-parse` ahead of final remote/local drift checks (exporting `deliveryIntentGitSyncSeam`); `delivery-lock-reflog.ts` and `delivery-bound-commit.ts` switch `sha256HookFileSync` to `realpathSync.native` + fd-bound `O_NOFOLLOW` pre/post identity checks (`dev`/`ino`/`mode`/`size`/`mtimeNs`/`ctimeNs`) while preserving Git's original hook invocation name; `kernel/delivery-intent.ts` replaces `URL_LIST_SPLIT_RE` with authority-aware `sanitizeUrlListText` (preserving commas/colons in single userinfo, redacting ambiguous unterminated prefixes) and tightens `SCP_USERINFO_RE`/`sanitizeSchemeUrl`; `delivery-bundle.ts` and `delivery-coordinator.ts` snapshot prepared/adapter/observation fields once on read and align both `r32-j27-proj` fixture boundaries on `rawDecoratedId`; `context-file-discovery.ts`, `extensions/lifecycle.ts`, `extensions/memory-registration.ts`, `extensions/runner.ts`, `package-manager.ts`, `resource-loader.ts`, `extension-binding-controller.ts`, `runtime-builder.ts`, `sdk.ts`, and `settings/settings-rules.ts` extract headroom helpers, add `trustOnlyScanOptions` so project-instruction-only grants leave `projectTrustProfiles` on `projectContextFiles: "off"`, thread `commitDeferredReload`/`reconcilePostCommitDrift` through `session.reload()` and `sdk.ts` without restoring disposed owners, detect newly-denied owners via `getDeniedExtensionOwners()` so secondary drift during corrective tool refresh throws and fail-closed prunes `agent.state.tools` and cached maps, snapshot/restore `memoryProvidersByOwner`/`contextMemoryProvidersByOwner` across both `runLiveExtensionLoad` and `ReloadRuntimeSnapshot`, and replace `GLOB_MAGIC_RE` with `Minimatch(..., { optimizationLevel: 0 })`-parsed literal prefixes; `scripts/audit-harness-security.mjs` returns `{ readNextArg, getIndex }` from `createNonRedirWordReader` and fixes POSIX `-c` option scanning to continue through `--`/`-`/options to the reconstructed operand; `completion-account.ts` factors `NON_CLAUSE_END_WORDS`/`startsPathLedClause` so conjunctions only end lookahead before distinct path-led clauses; and `rule-evidence-helpers.ts` removes `!q.mode` from dedent detection so explicit/implicit unfinished quoted keys rewind on dedent. Adds Round 33 regressions across all 5 test files (plus 709 AST-safe pure blank-line deletions across 17 untouched files, `0` literal/comment changes, keeping aggregate LOC at `736205/736241`). |
| 2026-12-27 | Round 34 invariants: `execution-charter.ts` consumes push/commit/publish/tag destinations (`TO_DEST_SRC`, `PUSH_ACTION_SRC`, `COMMIT_ACTION_SRC`, `PUBLISH_ACTION_SRC`, excluding `branch` from `DEST_STOP_SRC` so `do not push the branch to origin or deploy to staging` stays denied) while preserving affirmative comma-clause controls; `kernel/delivery-intent.ts` unifies all four SCP regexes on shared character classes and redacts ambiguous prefixes/tails via `sanitizeUrlListText` when `SCP_USERINFO_RE` matches; `delivery-bundle.ts` exports `readPropSafe` checking preconditions and identity before reading optional getters while `delivery-coordinator.ts` records `pubRes.id` immediately, guards post-dispatch reads across `pushCandidate`/`tag`/`pushTag`, and isolates receipt construction errors so prior proven receipts and `publish_id_mismatch` remain intact; `delivery-lock-reflog.ts` and `delivery-bound-commit.ts` replace `writeHookShimSync` with `writeVerifiedHookShimsSync` verifying live hook directory/inode/realpath/O_NOFOLLOW/SHA-256 via `verify-hook.mjs` before executing each hook and mapping drift markers to `commit_hooks_changed`; `extension-binding-controller.ts` branches on `opts.reloadCommitted` before `rollbackProviderTransaction` (and `runtime-builder.ts` checks `assertRequired(rebuilt)` after `reapplyAndRefresh()`) so committed reloads reconcile surviving providers instead of restoring disposed generations; `package-manager.ts` and `settings-manager.ts` track standalone State 1/2/3 discovered profile definitions (`undefined` vs `{}`) evaluated independently per policy state; `settings-rules.ts` canonicalizes common literal directory prefixes past brace suffixes (`findFirstExpandableBrace` + `nobrace: true` + bounded `10_000` divergent-brace worklist); `extensions/types.ts`, `extensions/runner.ts`, `extensions/lifecycle.ts`, `extensions/factory-runtime.ts`, and `runtime-builder.ts` attach `owner: ext.disposers` to registered tools for getter-free owner-identity pruning, remove the stale `toolProfileFilter` revert in `_restoreReloadRuntimeSnapshot`, and stop swallowing corrective `refreshTools` errors; `kernel/tool-contracts/posix-shell-options.ts` stays zero-runtime-import erasable TS, classifies normalized `/dev/stdin`/`/dev/fd/*`/`/proc/(self|thread-self)/fd/*` as `stdin`, and exports `tokenHasPosixExpansion` while `credential-exposure-guard.ts` tracks parallel `unresolved` flags and inspects candidate nested payloads via `nestedShellScripts`; `scripts/audit-harness-security.mjs` imports `classifyPosixShellInvocation` directly from the kernel module; `completion-account.ts` replaces the 6-token lookahead cap with flat O(N) `pathClauseHead`/`hasLaterPred` stopping on conjunctions only before distinct path-led clauses; and `rule-evidence-helpers.ts` defers dedented quoted-key rewinds (`dRew`) until verifying whether escaped continuations complete a scope key. Fixes all 7 R33 Ubuntu CI test failures (`project-rule-composition.test.ts` reusing `adapter` and using `file://` URLs / `url.*.insteadOf`; `sdk-public-surface.test.ts` hyphenating profile names, loading `round 33 #9` extensions, and splitting `r33-3a` `proj-grant`), adds Round 34 regressions across all 6 test files (including replacing the live `commit-msg` hook in R33 `#11`), and removes 365 AST-safe pure blank lines across 10 untouched files (`0` non-blank diff, `scripts/file-size-ratchet.json` untouched, aggregate LOC `736223/736241`). |
| 2026-12-27 | Round 35 invariants: `execution-charter.ts` replaces `NEG_LIST_SPAN_RE` with an O(N) single-pass tokenizer/scanner (`tokenizeNegText`, `matchNegItem`, `collectNegatedSpans`) comparing stop words against complete destination tokens (fixing `release-candidate`, `origin/release-candidate`, `release/v1`, and eliminating comma-list backtracking while preserving Turkish `İ` offsets and affirmative comma controls) and tightens `DEPLOY_TARGET_WORD_SRC` with negative lookahead; `kernel/delivery-intent.ts` replaces quadratic SCP regexes with linear `findScpHostEnd`/`scanScpLinear`/single-pass `sanitizeUrlListText` and checks raw text before `new URL()` or `[?#].*$` stripping across `sanitizeDeliveryRegistry`, `sanitizeSchemeUrl`, `sanitizeDeliveryEndpoint`, and `sanitizeDeliveryErrorText`; `delivery-bundle.ts` preserves readable `observedSha` on `push_remote_mismatch` via `readPropSafe` (`bestObsSha`); `delivery-coordinator.ts` captures `input.git`/`input.release` and every action/proof method once before dispatch via `readMethodSafe` and invokes them with `.call(receiver, ...)` so throwing second reads preserve receipts and IDs; `delivery-lock-reflog.ts` invokes the hook verifier via `hookVerifierRuntimeSeam.getJavaScriptRuntime()` scoping `BUN_BE_BUN='1'` strictly to the verifier command (never leaking into the live hook); `context-file-discovery.ts`, `resource-loader.ts`, `package-manager.ts`, and `settings-manager.ts` isolate State 1/2/3 context-file and resource-profile discovery with per-state names/admission and withhold uncomputed trusted contributions (`?? {}`) when trust returns; `runtime-builder.ts` extracts getter-free `_pruneToolSurface`, prunes restored snapshots before calling `refreshToolRegistry` on rollback, and tracks `_policyRebuildPending` independently of cached owner membership; `settings-rules.ts` skips literal `{foo..bar}` brace groups via `BRACE_SEQ_RE` and bounds cumulative brace expansion before allocation with `{ braceExpandMax: remaining + 1 }` in both `expandGlobPatternCandidates` and `matchesResourceProfilePattern`; `kernel/tool-contracts/posix-shell-options.ts` stays zero-runtime-import erasable TS, collapses `/proc/{self,thread-self,<pid>}/root` inline while treating procfs script operands as `stdin`, detects unquoted brace/glob expansions in `tokenHasPosixExpansion` (sharing `stepPosixQuote` with `hasUnquotedClosingBracket` to stay clone-free), and `scripts/audit-harness-security.mjs` passes per-word `unresolved` flags with `firstUnresolved < inv.scriptIndex` gating to flag `budget.incomplete` and recover fallback payloads with original spans; `rule-evidence-helpers.ts` parameterizes `rewind(nf)` to restore Markdown fence detection after verified closes while rejecting dedented flow comment-quote closes unless `isScope` or `rf.hasScope`; and `completion-account.ts` checks `CLAUSE_PREDICATE_VERBS` before punctuation in `hasLaterPred`. Fixes all 4 CI `52112905498` root causes (including granting `r33_3b_tool` in `sdk-public-surface.test.ts` `s3bGood`), adds Round 35 regressions across all 6 test files (including compiled-binary `BUN_BE_BUN` wrapper test in `project-rule-composition.test.ts`), and removes 525 AST-safe pure blank lines across 16 untouched files (`0` non-blank diff, `scripts/file-size-ratchet.json` untouched, aggregate LOC `736227/736241`). |
| 2026-12-27 | Round 36 invariants: `execution-charter.ts` splits `"/"` as an action-position conjunction (`commit/push`), preserves slashes in destinations via `readSlashDestEnd` without applying `DEST_STOP_WORDS` after `"/"`, guards articles in `readToDest` via `matchOptArticleBefore` (fixing `do not push to new or deploy to staging`), and replaces `negSpans.some` loops with O(N) monotonic cursors; `kernel/delivery-intent.ts` shares `splitPrimaryAuthority` and `hasAuthQueryCred` across `sanitizeDeliveryRegistry`, `sanitizeSchemeUrl`, and `sanitizeDeliveryEndpoint` (preserving `//user:alpha,beta:gamma@reg.invalid:8443/pkg` ports while routing scheme-relative credential/query/fragment URLs before `isLocalGitEndpoint`), handles `?`/`#` SCP boundaries and ambiguous multi-`@` runs as a unit, tracks incremental authority flags in `sanitizeUrlListText` for linear 500-pair handling, and bounds mutual recursion at `MAX_SANITIZE_DEPTH = 8`; `release-delivery.ts` captures `deployed.id`, `observed.deploymentId`, `observed.deployedRevision`, and `observed.artifactDigest` once before validation and projection; `context-file-discovery.ts` and `resource-loader.ts` retain all admitted spellings (`aliases`, `contextFileSpellings`, `dropDriftedContextFiles`, `selectAdmittedAgentsFile`) per canonical file read so a disabled alias cannot suppress an allowed target restriction; `resource-profile-blocks.ts` and `settings-manager.ts` retain global-origin `block` rules (`extractProfileBlocksOnly`) without restoring unchecked `allow` grants across untrust/re-trust and failed reloads; `extensions/lifecycle.ts` and `runtime-builder.ts` memoize and fail-close `pruneToolSurfaceAfterPolicyDrift` so pattern-budget errors still commit partial removals before rethrowing; `settings-rules.ts` scopes bracket matching to a single path component with O(N) `noClosingBracket`; `kernel/tool-contracts/posix-shell-options.ts` normalizes `/dev/fd` to `/proc/self/fd` before `..`, adds `optionsOpen` on open inline `-c` invocations, and folds active LF/CRLF continuations (`foldRawContinuations`) before matching unquoted brace ranges; `scripts/audit-harness-security.mjs` inspects open unresolved `-c` operands in source order with an O(N) monotonic `spanIdx` cursor and distinguishes unresolved-option warnings from depth exhaustion; `rule-evidence-helpers.ts` replaces boolean `noFence` with monotonic `noFenceUntil` (fixing CI-2 `test:3930`) and keeps pending flow keys alive across split colons/comments via `dRew`; and `completion-account.ts` adds bounded `skipCommaAside` across `hasLaterPred`, `findExtEndBeforeSuppressionVerb`, and the main relative-span loop. Fixes all 4 CI `52115518526` failures (including `seqSpy` re-entry guard in `sdk-public-surface.test.ts` and splitting `5B-4` into `5B-4a`/`5B-4b`/`5B-4c` each `<= 4` Git repos), adds Round 36 regressions across all 6 test files (including `fakeCompiledWrapper` invocation/`BUN_BE_BUN=1` marker proof in `project-rule-composition.test.ts`), and removes 215 AST-safe pure blank lines across 7 untouched files (`0` non-blank diff, `scripts/file-size-ratchet.json` untouched, aggregate LOC `736229/736241`). |
| 2026-12-27 | Round 37 invariants (Codex Wave 1 + Wave 2 co-engineering): closes all Codex R36 `#1`–`#12`, `Later`, and all 4 CI `52119568333` failures, and pins updated contracts for `delivery-composition.test.ts` and `repo-tier-and-test-guard.test.ts`: Deployment proof belongs to the exact adapter registration that dispatched the target, may be consumed once, rejects swapped/missing/ambiguous bindings before observing, reads adapter getters once preserving empty strings, cleans staging directories on failure/publish settlement, and projects only public receipt fields (`DEPLOY_BINDING_MACHINE`, `delivery-coordinator.ts`, `release-delivery.ts`); `execution-charter.ts` checks stop words only on complete single-segment destinations (keeping slash refs like `release/v1` and action conjunctions including `and/or`) and scans parenthesis depth in O(N); `kernel/delivery-intent.ts` validates invalid raw host:ports idempotently on repeat passes, resolves full disjoint SCP spans before query/fragment/comma splitting with O(1) `nextUserStop` lookahead, resets dangling markers per run, and bounds query-credential suffix slices to O(N); `settings-manager.ts`, `extension-import-authority.ts`, `package-manager.ts`, `context-file-discovery.ts`, `resource-loader.ts`, `settings-rules.ts`, `extensions/lifecycle.ts`, `extensions/runner.ts`, and `runtime-builder.ts` apply strict UAC before block-only overlays, withhold embedded-dependent authority while trusted discovery is pending, isolate per-state canonical seen sets with shared reads, require canonical regular-file resolution for drift and live getters (`getAgentsFiles`, `getSystemPrompt`, `getAppendSystemPrompt`, `getActiveSkills`, `getActivePrompts`), promote surviving `CLAUDE.md` aliases via shared projection, cache parsed `Minimatch` instances after bounded brace-before-bracket expansion, fail-close throwing extension owner checks with unconditional rollback reconciliation and `setRequestedActiveToolNames` gated on `assertCurrent()`, and wire `onSafetyRemoval` custody sanctions (`B2`); Shell inspection (`kernel/tool-contracts/posix-shell-options.ts`, `credential-exposure-guard.ts`, `scripts/audit-harness-security.mjs`) separates `optionsOpen` from `wordCountUncertain` (considering every operand that can become the script after expansion, stopping at the first fixed word once options close), deduplicates payloads via `Set`, and normalizes 4-component Linux `/proc/thread-self` plus 3/5-component `root` (rejecting foreign PIDs/TIDs); `rule-evidence-helpers.ts` preserves pending YAML flow state (`rewMode`/`rewLine`) across trailing commas, blank lines, and comments with monotonic `noFenceUntil`; `completion-account.ts` admits bounded comma-delimited discourse adverbs when followed by a verified predicate; Performance & Cache/Lane hardening adds generation-memoized `getActiveSkills`/`getActivePrompts` + hoisted `createResourcePolicyEvaluator` (`A1`), stat-cached `SessionProjectRules` + `agentsRuleCache` (`A2`), stat-cached `readGitRemoteUrls` + precompiled manifest regexes + hoisted `detectGitHookBypass` flags (`A3`), mandatory non-deferred trust revocation with busy turn-end reload scheduling (`B1`), `RuntimeUpdateController` custody routing reusing `this._resetBeforeReload()` (`B3`), removal of the unscoped blanket `skill_headers` sanction (`B4`), standalone `!structured` worker compaction thinking step-down (`C1`), backward `hostTurnCustomType` scan past trailing transient records (`C2`), and `CacheCustody.evictConversation` wired into `ContextPipeline` (`C4`); State machines: exports `FOREGROUND_SUBMISSION_MACHINE`, `SEND_NOW_MACHINE`, `POLICY_SURFACE_MACHINE`, `SESSION_REPLACEMENT_MACHINE`, `COMPACTION_OPERATION_MACHINE`, and `DEPLOY_BINDING_MACHINE`, updates `cache-custody-model.ts` and `harness-composition-model.ts`, adds 4 formal models in `packages/coding-agent/test/models/` (`policy-reload-authority`, `bound-delivery-lifecycle`, `session-replacement-shutdown`, `responsibility-obligation` — 13 total checked exhaustively), and charts 11 machines in `docs/machines/`. Fixes `5B-7` cross-platform scenarios `0..3` on `win32` and gates strictly POSIX-only `5B-5`/`5B-6` scenarios on `win32`; wires `test/credential-path-probe.test.ts` and `test/perf-cache-lanes-r37.test.ts` into `check:harness-regressions`; and removes 272 AST-safe pure blank lines across 16 untouched files (`0` non-blank diff, `scripts/file-size-ratchet.json` untouched, aggregate LOC `736235/736241`). |
| 2026-12-27 | Round 38 contract updates (`active-work-proactivity.test.ts`, `delivery-composition.test.ts`, `repo-tier-and-test-guard.test.ts`): worker retirement evicts context-policy history and prompt previews alongside path aliases and per-conversation cache custody; package preparation serializes concurrent packs, cleans staged directories fail-safely in `finally` without clobbering published proof metadata or wedging on cleanup errors, static deploy adapters reject duplicate explicit `adapterId` + target matches, and SCP error redaction handles embedded `::` passwords and bracketed IPv6 hosts (including zone IDs); repo-tier manifests compile globs lazily in precedence order with device-aware `fileVersionKey` caching (failing closed when a malformed pattern is reached without discarding higher-priority matches), and quoted `${!}`, `${!prefix*}`, `${!arr[*]}` after `--` stay single-word while `${!prefix@}`, `${!arr[@]}`, `${!ref}` remain word-count uncertain. |
| 2026-12-27 | Round 39 contract updates (`delivery-composition.test.ts`, `provider-request-budget-work.test.ts`): each prepared package belongs to one review. Publication claims its staging directory before upload, rejects overlapping calls, and retains proof after success even if a stale discard runs. Delivery redaction covers single-letter SCP users and IPv6 zone IDs with a tilde. A held system prompt carries its revocation generation through planning and provider handoff. Revocation blocks stale dispatch, and rollback preserves instruction withdrawal and reconciles the prompt with restored tools. |
| 2026-12-28 | Gate and fixture updates (`scripts/file-size-ratchet.json`, `scripts/implementation-clone-ratchet.json`, `scripts/production-clone-gate.mjs`, `scripts/check-production-clones.mjs`, `scripts/check-production-clones.test.mjs`, `packages/coding-agent/test/delivery-composition.test.ts`): retires the aggregate `totalLimit` runtime LOC ceiling (retaining the 1,200-line per-file cap and shrink-only legacy oversized-file entries) in favor of a shrink-only structural `implementation` clone ratchet (`110` families, `100` cross-file families, `268` sites; `--update-ratchet` lowers downward only); isolates `delivery-composition.test.ts` temporary Git fixture repos from host `GIT_CONFIG*` / `tag.gpgsign` via an empty temp `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM=1` while production delivery continues honoring real user Git config. |
