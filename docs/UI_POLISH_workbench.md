# Workbench review

This review compares the v0.105.38 source with the accompanying workbench changes. The observations below come from the rendering and input paths. Emulator captures, measured contrast, screen-reader behavior and hands-on acceptance are still open.

## Findings in priority order

| Finding in the previous implementation | Effect on the operator | Change to review | Size |
| --- | --- | --- | --- |
| The forced redraw path could erase saved lines. Inline and full-screen rendering shared assumptions about the cursor origin. | Resizing or forcing a repaint could take away the shell history that a reader was trying to reach. | `tui.ts` repaints visible application rows. `tui-line-cache.ts` protects saved image placements. The terminal adapter tells the renderer when the alternate screen is active. | L |
| A disk page could contain only hidden actions. The visible conversation and action transcript also needed different reading positions. | A scroll could appear to reach the beginning prematurely. New results or a refresh could move the passage being read. | `workbench-history-pager.ts`, `conversation-window.ts` and `transcript-pager.ts` keep independent reading positions, load enough visible rows, cancel superseded reads and resume following at the tail. Execution anchors to the result being read. | L |
| Fixed-height lists, long descriptions and optional widgets competed with the editor and active selection. | Enter or Delete could affect an item outside the visible terminal. A blank title or empty pane cost space needed for actual work. | `workbench.ts`, `workbench-pane.ts` and the list components allocate space to the active control. Compact pickers preserve the selected item, focus and critical confirmation context. | M |
| A successful outer tool result could contain failed or refused steps below the preview cutoff. Some waiting and queue labels did not reflect which actions were possible. | The reader could infer that every step succeeded or try an unavailable action. | `workbench-tool-preview.ts`, `tool-failure-text.ts`, `question-conversation.ts` and the queue controller project the recorded outcomes and current availability. | M |
| The conversation copy shortcut could use the root source when another chat was active. | The clipboard could receive the wrong conversation. | `report-commands.ts` and the chat controller bind the operation to the active source and check it before sending text to the clipboard. | M |

## Same-content acceptance

Compare v0.105.38 and the candidate in the same emulator with the same synthetic session, font, theme and dimensions. Start with saved shell lines containing a unique marker. Use a draft with wrapped text and wide characters, a short exchange, more than 32 hidden actions between two messages, a long failing batch and a second chat with distinct text. Keep real conversations, account details, paths and clipboard contents out of captures.

| Frame or transition | Required observation |
| --- | --- |
| 120×36 and 80×24, stacked and columns | Identify the speaker, the running work and the input without searching the screen. Opening and collapsing work preserves the saved split. The editor and live activity remain visible. |
| 40×12 and 28×6, then grow the terminal | Navigate past the first page of Settings, a model picker and Resume. Search and the actual selected item stay visible when both fit. Check a long warning, rename, and cancel a delete prompt. A hidden confirmation cannot authorize deletion or a trust decision. |
| Scroll while output arrives, then resize | The entry under the first visible row remains recognizable. Earlier prose is reachable across hidden actions. Execution stays on the selected result. Latest returns to live output. |
| Open Transcript, use Home, reverse direction, press Escape | The wheel and paging keys affect the transcript alone. The conversation returns to its earlier position. The terminal retains the shell marker after exit and restart. Compare the native terminal history reader with the same marker. |
| Change mouse ownership and remap keys | The displayed shortcuts agree with the active bindings. Native selection works when handed back. Copying from the second chat yields only that chat's text. |
| Dark, light and Matrix themes, English and Brazilian Portuguese, normal and reduced motion | Compare focus, truncation, contrast on each surface, wide glyph alignment and keyboard reach. Confirm the reader can recognize failures without color. Inspect clipboard transport, assistive output and inline images in a supporting emulator. |

Use the same side-by-side captures at three levels. For **flow**, complete a read, recovery and reply with the keyboard and then the mouse. For **product**, compare hierarchy, alignment, selection, status and failure legibility at equal size. For **reality**, confirm that saved terminal lines, focus and clipboard contents survive real resizing, new output and exit. Record any failures with the terminal, dimensions and exact transition.

## Coverage appendix

Pass and fail below refer to source evidence only. Open items need direct observation in a terminal. Accessibility remains an open acceptance gate.

| Check | Status | Evidence or outstanding check |
| --- | --- | --- |
| Visual 1 · Iconography | Pass | Actions and receipt states pair marks with text where space permits. |
| Visual 2 · Tone and contrast | Open | Measure text and focus contrast against each actual surface. |
| Visual 3 · Spacing and alignment | Pass | Headers and pointer targets use terminal cell widths. An empty title consumes no row. |
| Visual 4 · Hierarchy | Pass | Live activity, editor, conversation and active work take priority over widgets. |
| Visual 5 · State and focus | Pass | Reading, following, pending input and picker focus have separate owners. |
| Visual 6 · Content | Pass | The preview reports mixed outcomes and distinguishes unknown execution. |
| Visual 7 · Density | Pass | Lists page by usable choices. Long settings descriptions have a page indicator. |
| Visual 8 · Theme and display scale | Open | Compare theme pairs, font sizes, wide glyphs and image-capable terminals. |
| Visual 9 · Marketing | N/A | This review covers the interactive terminal. |
| UX 1 · Environment | Open | Check shell scrollback, mouse handoff, remote clipboard and emulator differences. |
| UX 2 · First minute | Open | Observe a new operator finding commands, help and saved history. |
| UX 3 · Interruptions | Pass | A new result preserves reading position. An obsolete read or copy loses authority. |
| UX 4 · Recovery | Pass | Latest, End, Escape and explicit scroll retry give distinct recovery paths. |
| UX 5 · Familiar controls | Pass | Existing bindings supply the keys shown by the workbench and selectors. |
| UX 6 · Responsiveness | Open | Navigation yields between batches. Measure responsiveness with a long session. |
| UX 7 · Destructive actions | Pass | An invisible confirmation or a removed deletion target loses authority. |
| UX 8 · Discoverability | Open | Help and Transcript have visible entry points where space allows. Verify discovery on narrow screens. |
