# Worker Craft Brief

Include this craft contract in every polish worker brief alongside its friction entry, exact writable files, and verification limits.

## 1. Responsiveness & Perceived Speed

- **<=100ms feedback:** acknowledge every user click, submit, or key action immediately (optimistic UI / pending marker / input echo) before disk or network settles.
- **Skeleton over spinner (>1s):** for loads exceeding ~1s, render structural placeholders or cached stale-while-revalidate rows instead of a blank screen or lone spinner.
- **Zero layout shift:** reserve fixed widths/gutters for status badges, spinners, icons, and counters so surrounding text never jumps mid-stream.

## 2. Typography, Alignment & Tokens

- **Tabular numerals:** apply `tabular-nums` (CSS) or fixed-width right-padding (TUI) on durations, percentages, token counts, costs, and table columns.
- **Design tokens only:** reuse existing theme/surface tokens and spacing scales; never invent one-off hex colors or magic pixel offsets.
- **Concentric geometry & clean copy:** align nested radii (`outer = inner + padding`), use verb-first one-action labels, front-load important words, and strip internal systems jargon from user-visible text.

## 3. Frequency-Gated, Interruptible Motion

- **<=150ms micro-transitions; zero daily-shortcut drag:** keep hover/focus transitions crisp (`<=150ms`) and skip entry animations on high-frequency commands (`Esc`, submit, tab switch, palette open).
- **Ease-out only:** use ease-out curves for entering/settling UI; never bounce or delay dismissal.
- **Interruptible:** pressing `Esc`, typing, resizing, or triggering a new action must cancel or snap ongoing motion immediately.
- **Reduced motion:** honor `@media (prefers-reduced-motion: reduce)` on web and `PI_REDUCED_MOTION` / `CI` / non-TTY in terminal UI.

## 4. Complete State Coverage

Every touched surface must handle all six states cleanly:
1. `empty` (clear next action, never blank)
2. `loading` (structural placeholder / progress cue)
3. `error` (plain-language cause + recovery action)
4. `offline` (clear status without losing local drafts)
5. `unauthorized` (explicit auth remediation)
6. `long` (graceful truncation/wrapping without breaking layout)

## 5. Verification & Revert-on-Red

- Capture a concrete **before** observation (timing, gate output, or reproduction) before editing, and an **after** check on the final diff.
- For web UI targets, run `frontend-gate.mjs` (from skill `frontend-craft`) cleanly with zero errors.
- If any required check or merge gate fails, revert the slice rather than leaving partial fixes; honor the owner's local-test-execution policy strictly.
