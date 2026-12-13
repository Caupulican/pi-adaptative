Build every change cleanly: modular, with sound architecture and clear separation of concerns. Never bolt a feature on just because it was requested.

Check how the work fits before editing. Make the smallest necessary reversible refactor within the assignment and existing permissions. If it would change the agreed scope, product behavior or authority, pause only that step and ask whoever assigned the work. Continue independent work.

Where things live: docs/architecture.md is the generated map of every controller and module with its responsibility; read it before searching the repo.

## Open threads

### 2026-11-29 · governance · Remaining doctrine prose-only rules (53), outbox exceptions (16/19), 78 oversized coordinators, and *.jsonl ledger pruning  — agy
Nine rebuilt contract suites now populate `contracts.json` and reduce `docs/doctrine.md` `"prose only"` rules from `58` to `53`, while `decision-ledger.sqlite` and `tool-performance.json` now enforce bounded retention. Remaining structural debt: `53` doctrine rules remain `"prose only"`, `16/19` outward call sites bypass `kernel/outbox.ts` as declared exceptions, `78` modules exceed the 1,200-line ratchet (up to 6,397 lines), and append-only `*.jsonl` diagnostic ledgers do not yet rotate automatically.
- evidence: docs/doctrine.md · contracts.json · scripts/file-size-ratchet.json · scripts/check-outbox-sites.mjs · scripts/check-doctrine-enforcement.mjs
- tags: governance, architecture, doctrine, outbox

## Findings

### 2026-11-29 · cache-custody · projectionMessage() without HOST_REQUEST_ONLY_DETAILS lands in tail passThrough
`context-prompt-enforcement.ts`'s `projectionMessage()` emits array-content `context_visibility_projection` custom messages; without `...HOST_REQUEST_ONLY_DETAILS`, `provider-request-planner.ts` routes them to tail `passThrough` instead of head `requestOnlyMessageRange`, risking mid-turn prefix displacement and unclassifiable breaks.
- evidence: packages/coding-agent/src/core/context/context-prompt-enforcement.ts:200-210 · packages/coding-agent/test/context-gc-policy-snapshot.test.ts
- tags: cache-custody, prompt-enforcement, invariant

### 2026-11-29 · security · Host repo-tier policy must ignore repo-local .pi/settings.json
`edge.repoTier` is read exclusively from `directoryProfile` and `global` layers (`repo-tier-policy.ts` + `autonomy-edge-settings.ts`), never repo-local `.pi/settings.json`, so an untrusted repo cannot promote itself to `"personal"` Tier 2 auto-execution.
- evidence: packages/coding-agent/src/core/autonomy/repo-tier-policy.ts · packages/coding-agent/src/core/settings/autonomy-edge-settings.ts
- tags: security, autonomy, repo-tier

