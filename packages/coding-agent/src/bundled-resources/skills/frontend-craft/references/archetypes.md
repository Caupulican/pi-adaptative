# Page Archetypes and View States

Pick one structural archetype before writing HTML or CSS. Mixing marketing hero fluff into an interactive tool, or interactive chrome into a static report, breaks orientation.

## 1. `landing` (Explanation and One Decision)

- **Job:** Help a visitor confirm what the product does, inspect proof, and take one primary action.
- **Above the fold:** Concrete headline (what it is and for whom), one short proof visual/code sample/preview, and one clear action button. Keep hero measure `<= 62ch` and hero copy free of slogans.
- **Rhythm:** Alternate proof blocks, comparison/specs, and pricing or install details; max 2 card levels (`.surface` containing `.card`, never nested three levels deep).
- **Mobile (`<= 640px`):** Single column, `min-height: 44px` interactive targets, horizontal overflow strictly `0`.

## 2. `app` (Interactive Workspace)

- **Job:** Let the user accomplish tasks with low latency, predictable spatial memory, and immediate feedback.
- **Reserved geometry:** Fix sidebar, status bar, gutter, and numeric column widths (`.num` with `font-variant-numeric: tabular-nums`) so rows never jump during live updates or filtering.
- **Mandatory `[data-state]` contract:** Declare all 5 view states explicitly on asynchronous containers:
  - `idle`: clear starting hint and primary action.
  - `loading`: structural `.skeleton` matching ready-state row height (not a generic centered spinner if loading `> 1s`).
  - `empty`: explain why empty (zero items vs active filter mismatch) and offer a reset or creation action.
  - `error`: preserve prior view or user input alongside a clear retry action.
  - `ready`: primary working view.
- **Keyboard parity:** Real `<button>` controls, visible `:focus-visible` ring, `Escape` closes popovers/dialogs and restores focus to the triggering element.

## 3. `report` (Dense Evidence and Comparison)

- **Job:** Make telemetry, diffs, logs, or audit findings scannable at a glance.
- **Typography & alignment:** Use `.num` (`tabular-nums`) on every column of counts, bytes, latencies, percentages, or currency; left-align text and right-align numbers.
- **Controls:** Filter/search bar in fixed header, collapsible detail disclosures (`<details>`), print-friendly rules, and zero decorative blur/glow.
