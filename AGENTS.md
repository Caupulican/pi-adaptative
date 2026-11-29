Build every change cleanly: modular, with sound architecture and clear separation of concerns. Never bolt a feature on just because it was requested.

Before writing code, check that the feature fits the existing structure naturally. If it does not, and a refactor would make the whole thing cleaner, stop before building: name the refactor, say why it is needed, and wait for a decision.

Where things live: docs/architecture.md is the generated map of every controller and module with its responsibility; read it before searching the repo.

## Open threads

### 2026-11-29 · shutdown · 10s hard shutdown deadline kills long session disposal with exit 1  — agy
Interactive exit hard-terminates the process after `SIGNAL_SHUTDOWN_DEADLINE_MS` (10s) when session runtime disposal (queued ingestion, background appends, or `closeParentInputsBefore`) takes longer, stranding un-imported ICM tails that force heavy recovery on the next boot.
- evidence: packages/coding-agent/src/modes/interactive/signal-lifecycle.ts:352-364 · SIGNAL_SHUTDOWN_DEADLINE_MS · ~/.pi/agent/state/crashes/ (3 `shutdown-failed` crashes on 2026-11-17, 2026-11-22, 2026-11-29T03:55:41Z)
- tags: shutdown, lifecycle, icm, recovery

### 2026-11-29 · session-storage · 106 synchronous sessionManager.append* callers in core/ do not handle PI_SESSION_WRITE_BUSY  — agy
Background transcript appends in Workbench leave async writes in flight during which synchronous `sessionManager.append*` calls throw `SessionMutationBusyError` (`PI_SESSION_WRITE_BUSY`); only `semantic-usage-delivery.ts` handles and retries it, leaving 106 other `core/` sync callers exposed to write failures and `isPersistenceStateUncertain()` save pauses.
- evidence: packages/coding-agent/src/kernel/session/session-append-order.ts:13-17,165 · SessionMutationBusyError · packages/coding-agent/src/core/cost/semantic-usage-delivery.ts:1236
- tags: session-storage, concurrency, workbench, write-fence

### 2026-11-29 · cache-custody · deepseek-v4.1-flash (command-code) breaks prompt prefix at assistant@N on every turn  — agy
The `command-code/deepseek/deepseek-v4.1-flash` path mutates the prior assistant message on consecutive turns, causing full-history prefix misses at high indices (`assistant@1000..1030`) on every request instead of appending cleanly.
- evidence: packages/coding-agent/src/core/context/cache-lane-guard.ts · decision-ledger.sqlite `cache_decisions` (`unsanctioned:assistant@1000`, `@1003`, `@1007`, `@1012`, `@1015`, `@1019`, `@1023`, `@1026`, `@1030`)
- tags: cache-custody, command-code, deepseek, token-burn

### 2026-11-29 · cache-custody · Intentional ICM turn-frame rebuilds are unsanctioned, drowning real cache defects  — agy
When continuous-chat provider history declines to reuse the prior turn's wire prefix (updated `<chat>` view or exceeding `MAX_HISTORY_INPUT_TOKENS = 192_000`), it does not issue a custody sanction token, producing high-volume `unsanctioned:user@0/1/2` breaks (89.5% of recent breaks are unsanctioned) that hide real prefix bugs.
- evidence: packages/coding-agent/src/core/memory/continuous-chat-provider-history.ts:30 · packages/coding-agent/src/core/context/cache-custody.ts · decision-ledger.sqlite (789 admit=0 vs 93 admit=1 in 14d; 149+ `unsanctioned:user@0/1/2`; 714 warn lines in 5d)
- tags: cache-custody, icm, telemetry-noise

### 2026-11-29 · machines · plan-node emits undeclared admitted -> ready transition in live runs  — agy
The runtime plan executor performs an `admitted -> ready` transition that is absent from its declared state machine spec, logging a harness warning and continuing execution along an unmodeled path.
- evidence: packages/coding-agent/src/kernel/machine-spec.ts:103 · ~/.pi/agent/logs/harness/harness-2026-11-25.jsonl (2 occurrences on `plan-node` from `admitted` to `ready`)
- tags: machines, plan-executor, correctness

### 2026-11-29 · compaction-economics · Learned early_compaction pricing is starved under ICM (0 compaction_outcomes rows)  — agy
Under ICM, `self_compact` releases context at turn end without invoking `CompactionController`, so `compaction_outcomes` stays empty (`0` rows) and cache-priced early-compaction gating always falls back to `insufficient_evidence`.
- evidence: packages/coding-agent/src/core/session-cache-controller.ts:214-233 · packages/coding-agent/src/core/context/cache-lane-guard.ts:188-193 · decision-ledger.sqlite (`compaction_outcomes`: 0 rows)
- tags: compaction-economics, icm, cache-pricing

### 2026-11-29 · state-retention · Append-only state stores (decision-ledger.sqlite, tool-performance.json, *.jsonl) grow without retention  — agy
While diagnostic logs cap at 32 MiB, state stores append without pruning or compaction (`decision-ledger.sqlite` is 20 MB with 18k+ `cache_observations`; `tool-performance.json` is 1.15 MB alongside growing `*.jsonl` ledgers), gradually slowing queries, checkpoints, and JSON rewrites.
- evidence: packages/coding-agent/src/core/operator-projection/decision-ledger-store.ts:8 · packages/coding-agent/src/core/tool-selection/tool-performance-store.ts · packages/coding-agent/src/core/agent-paths.ts:216-221
- tags: state-retention, sqlite, performance, scalability

### 2026-11-29 · governance · Doctrine enforcement (61% prose-only, empty contracts.json), outbox exceptions (16/19), and 78 oversized coordinators (>1,200 lines)  — agy
Most invariants in `docs/doctrine.md` are still `"prose only"` (`58/95`) with `"contracts": []` in `contracts.json`, `16/19` outward call sites bypass `kernel/outbox.ts` as declared exceptions, and `78` modules exceed the 1,200-line ratchet (up to 6,397 lines), concentrating cross-system integration bugs at giant coordinator seams.
- evidence: docs/doctrine.md · contracts.json · scripts/file-size-ratchet.json · scripts/check-outbox-sites.mjs · scripts/check-doctrine-enforcement.mjs
- tags: governance, architecture, doctrine, outbox

## Findings

