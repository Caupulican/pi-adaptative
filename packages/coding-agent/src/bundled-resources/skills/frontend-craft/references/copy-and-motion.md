# Copy and Motion Discipline

Priority order on every screen: **1. Solves the user's problem -> 2. Easy to use -> 3. Looks good.**

## Copy Rules

- **Let the interface explain:** Show the real control, keyboard shortcut, or output instead of wrapping it in a paragraph of explanation.
- **One verb per action:** Pick a single verb per domain concept (`Delete` vs `Remove` vs `Archive`, `Copy` vs `Clone`) and reuse it across buttons, tooltips, and confirmations. Record canonical choices in `DESIGN.md` (`verb:`).
- **No filler or placeholders:** Never ship `Lorem ipsum`, `TBD`, `Coming soon`, ungrounded hype adjectives, or generic CTAs (`Get started`, `Learn more` without object). Name the specific object (`Export CSV`, `Install CLI`, `Filter logs`).
- **Labels over placeholders:** Every `<input>`, `<select>`, and `<textarea>` carries a visible `<label for="...">` or explicit `aria-label`; `placeholder` never replaces a label.

## Motion Rules

- **Interruptible ease-out:** Use `--ease-out` (`cubic-bezier(0.22, 1, 0.36, 1)` or `cubic-bezier(0.16, 1, 0.3, 1)`) for enters, exits, and state transitions. Reserve spring overshoot strictly for physical gestures.
- **Hover and micro-feedback:** Cap hover/press feedback at `<= 150ms` (`--dur-fast`). Daily keyboard shortcuts (`j`/`k`, tab switch, command palette submit) animate `0ms`.
- **Entry scale & properties:** Popovers, menus, and dialogs enter from `scale(0.95)` (`opacity: 0` -> `1`), never `scale(0)`. Animate only compositor properties (`transform`, `opacity`, color tokens); never transition `all`, `width`, `height`, `top`, `left`, `margin`, or `padding`.
- **No hover `@keyframes`:** Keyframe animations on `:hover`, `:active`, or `:focus` are banned because pointer leave leaves them mid-flight or replays abruptly.
- **Reduced motion:** Every sheet defining motion must include `@media (prefers-reduced-motion: reduce)` flattening durations to `0ms` / `0.01ms` and pausing infinite loaders.
