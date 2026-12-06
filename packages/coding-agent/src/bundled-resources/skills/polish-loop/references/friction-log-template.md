# Friction Log Template & Journey Protocol

Keep the living backlog at `.pi-polish/log.md` and add `.pi-polish/` to `.git/info/exclude` (create `.git/info/exclude` if missing; never modify `.gitignore` for local polish state).

## 1. Journey Walk Checklist

Walk both paths end-to-end before writing code:

1. **First-run journey:** launch with no prior config/data -> inspect empty states -> complete the core task -> trigger a deliberate invalid input -> verify recovery guidance.
2. **Daily power path:** repeat the primary action 5+ times using keyboard shortcuts -> resize viewport/terminal -> filter long lists -> interrupt mid-flight (`Esc`) -> switch views and return (check draft/scroll preservation).
3. **Boundary sweep:** verify `empty`, `loading`, `error`, `offline`, `unauthorized`, and `long` values on every surfaced view.

## 2. Severity Rubric

- **P0 (Blocker):** crash, data/draft loss, dead primary action, trapped focus, unreadable overlap.
- **P1 (High friction):** >400ms unacknowledged input lag, layout shift during load/stream, misleading/jargon error, broken keyboard path, missing failure state.
- **P2 (Rough edge):** inconsistent spacing/alignment, unaligned numbers, verbose or passive microcopy, minor visual jump.
- **P3 (Low):** subtle polish with low frequency; skip once P0/P1 are clear if complexity cost outweighs value.

## 3. Friction Entry Format

```markdown
### [P1] PL-001 — Session list shifts columns while typing filter
- **Step:** Open session picker, type a 6-character filter query.
- **Expected:** Column widths stay anchored while rows narrow.
- **Actual:** Primary column shrinks to filtered row widths, shifting timestamps left/right on every keystroke.
- **Severity:** P1
- **Files:** `packages/tui/src/components/select-list.ts`
- **Ownership:** solo (shared UI primitive) | slice-id
- **Status:** open | kept | reverted | skipped (diminishing returns)
- **Before -> After:** Column shifts on keystroke -> Fixed width computed across full `items`; static checks pass.
```

## 4. Compact 5-Line Target Handoff

Report every finished round with at most 5 lines per target:

```text
Target: <slice-id or file scope>
Friction: <PL-xxx one-line summary>
Change: <mechanism changed, files touched>
Evidence: <before -> after metric or deterministic gate output>
Status: <kept | reverted | residual risk>
```
