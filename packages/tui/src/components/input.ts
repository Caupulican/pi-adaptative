import { BracketedPasteBuffer } from "../bracketed-paste.ts";
import {
	adjacentGrapheme,
	DELETE_CHARACTER_BACKWARD,
	DELETE_CHARACTER_FORWARD,
	dispatchEditingInput,
	KILL,
	type KillDirection,
	type KillUnit,
	killBoundary,
	YANK,
	YANK_POP,
} from "../editing-actions.ts";
import { getKeybindings } from "../keybindings.ts";
import { decodeKittyPrintable } from "../keys.ts";
import { KillRing } from "../kill-ring.ts";
import { type Component, CURSOR_MARKER, type Focusable } from "../tui.ts";
import { UndoStack } from "../undo-stack.ts";
import { getGraphemeSegmenter, isWhitespaceChar, sliceByColumn, visibleWidth } from "../utils.ts";
import { findWordBackward, findWordForward } from "../word-navigation.ts";

const segmenter = getGraphemeSegmenter();

interface InputState {
	value: string;
	cursor: number;
}

export interface InputOptions {
	/** Mask every entered grapheme. The underlying value is still returned by getValue(). */
	sensitive?: boolean;
	/** Mask used for sensitive input. Defaults to a single bullet. */
	maskCharacter?: string;
}

/**
 * Input component - single-line text input with horizontal scrolling
 */
export class Input implements Component, Focusable {
	private value: string = "";
	private cursor: number = 0; // Cursor position in the value
	public onSubmit?: (value: string) => void;
	public onEscape?: () => void;

	/** Focusable interface - set by TUI when focus changes */
	focused: boolean = false;

	// Bracketed paste mode buffering
	private bracketedPaste = new BracketedPasteBuffer();

	// Kill ring for Emacs-style kill/yank operations
	private killRing = new KillRing();
	private lastAction: "kill" | "yank" | "type-word" | null = null;

	// Undo support
	private undoStack = new UndoStack<InputState>();
	private readonly sensitive: boolean;
	private readonly maskCharacter: string;

	constructor(options: InputOptions = {}) {
		this.sensitive = options.sensitive ?? false;
		this.maskCharacter = options.maskCharacter || "•";
	}

	getValue(): string {
		return this.value;
	}

	setValue(value: string): void {
		this.value = value;
		this.cursor = Math.min(this.cursor, value.length);
	}

	/** Clear the live value and every editing buffer that could retain it. */
	clear(): void {
		this.value = "";
		this.cursor = 0;
		this.bracketedPaste.clear();
		this.lastAction = null;
		this.undoStack.clear();
		this.killRing = new KillRing();
	}

	handleInput(data: string): void {
		if (this.bracketedPaste.consume(data, this)) return;

		const kb = getKeybindings();

		// Escape/Cancel
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.onEscape) this.onEscape();
			return;
		}

		// Undo
		if (kb.matches(data, "tui.editor.undo")) {
			if (!this.sensitive) this.undo();
			return;
		}

		// Submit
		if (kb.matches(data, "tui.input.submit") || data === "\n") {
			if (this.onSubmit) this.onSubmit(this.value);
			return;
		}

		if (dispatchEditingInput(data, this)) return;

		// Cursor movement
		if (kb.matches(data, "tui.editor.cursorLeft")) {
			this.lastAction = null;
			if (this.cursor > 0) {
				this.cursor -= adjacentGrapheme(this.value, this.cursor, -1)?.length ?? 1;
			}
			return;
		}

		if (kb.matches(data, "tui.editor.cursorRight")) {
			this.lastAction = null;
			if (this.cursor < this.value.length) {
				this.cursor += adjacentGrapheme(this.value, this.cursor, 1)?.length ?? 1;
			}
			return;
		}

		if (kb.matches(data, "tui.editor.cursorLineStart")) {
			this.lastAction = null;
			this.cursor = 0;
			return;
		}

		if (kb.matches(data, "tui.editor.cursorLineEnd")) {
			this.lastAction = null;
			this.cursor = this.value.length;
			return;
		}

		if (kb.matches(data, "tui.editor.cursorWordLeft")) {
			this.moveWordBackwards();
			return;
		}

		if (kb.matches(data, "tui.editor.cursorWordRight")) {
			this.moveWordForwards();
			return;
		}

		// Kitty CSI-u printable character (e.g. \x1b[97u for 'a').
		// Terminals with Kitty protocol flag 1 (disambiguate) send CSI-u for all keys,
		// including plain printable characters. Decode before the control-char check
		// since CSI-u sequences contain \x1b which would be rejected.
		const kittyPrintable = decodeKittyPrintable(data);
		if (kittyPrintable !== undefined) {
			this.insertCharacter(kittyPrintable);
			return;
		}

		// Unframed clipboard paste arrives as one chunk. A trailing newline or tab
		// must not drop the whole payload as a control sequence.
		if (data.length > 1 && /[\r\n\t]/.test(data) && !data.includes("\x1b")) {
			this.pasteText(data);
			return;
		}

		if (!Input.hasControlCharacters(data)) this.insertCharacter(data);
	}

	/** Raw key text rejects C0, DEL and C1. Paste and keyboard protocols are handled separately. */
	static hasControlCharacters(data: string): boolean {
		return /\p{Cc}/u.test(data);
	}

	private insertCharacter(char: string): void {
		// Undo coalescing: consecutive word chars coalesce into one undo unit
		if (isWhitespaceChar(char) || this.lastAction !== "type-word") {
			this.pushUndo();
		}
		this.lastAction = "type-word";

		this.value = this.value.slice(0, this.cursor) + char + this.value.slice(this.cursor);
		this.cursor += char.length;
	}

	[DELETE_CHARACTER_BACKWARD](): void {
		this.lastAction = null;
		if (this.cursor > 0) {
			this.pushUndo();
			const graphemeLength = adjacentGrapheme(this.value, this.cursor, -1)?.length ?? 1;
			this.value = this.value.slice(0, this.cursor - graphemeLength) + this.value.slice(this.cursor);
			this.cursor -= graphemeLength;
		}
	}

	[DELETE_CHARACTER_FORWARD](): void {
		this.lastAction = null;
		if (this.cursor < this.value.length) {
			this.pushUndo();
			const graphemeLength = adjacentGrapheme(this.value, this.cursor, 1)?.length ?? 1;
			this.value = this.value.slice(0, this.cursor) + this.value.slice(this.cursor + graphemeLength);
		}
	}

	[KILL](direction: KillDirection, unit: KillUnit): void {
		const target = killBoundary(this.value, this.cursor, direction, unit);
		if (target === this.cursor) return;
		this.pushUndo();
		const start = Math.min(this.cursor, target);
		const end = Math.max(this.cursor, target);
		if (!this.sensitive) {
			this.killRing.push(this.value.slice(start, end), {
				prepend: direction === "backward",
				accumulate: this.lastAction === "kill",
			});
			this.lastAction = "kill";
		} else {
			this.lastAction = null;
		}
		this.value = this.value.slice(0, start) + this.value.slice(end);
		this.cursor = start;
	}

	[YANK](): void {
		if (this.sensitive) return;
		const text = this.killRing.peek();
		if (!text) return;

		this.pushUndo();

		this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
		this.cursor += text.length;
		this.lastAction = "yank";
	}

	[YANK_POP](): void {
		if (this.sensitive) return;
		if (this.lastAction !== "yank" || this.killRing.length <= 1) return;

		this.pushUndo();

		// Delete the previously yanked text (still at end of ring before rotation)
		const prevText = this.killRing.peek() || "";
		this.value = this.value.slice(0, this.cursor - prevText.length) + this.value.slice(this.cursor);
		this.cursor -= prevText.length;

		// Rotate and insert new entry
		this.killRing.rotate();
		const text = this.killRing.peek() || "";
		this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
		this.cursor += text.length;
		this.lastAction = "yank";
	}

	private pushUndo(): void {
		if (this.sensitive) return;
		this.undoStack.push({ value: this.value, cursor: this.cursor });
	}

	private undo(): void {
		const snapshot = this.undoStack.pop();
		if (!snapshot) return;
		this.value = snapshot.value;
		this.cursor = snapshot.cursor;
		this.lastAction = null;
	}

	private moveWordBackwards(): void {
		if (this.cursor === 0) return;
		this.lastAction = null;
		this.cursor = findWordBackward(this.value, this.cursor);
	}

	private moveWordForwards(): void {
		if (this.cursor >= this.value.length) return;
		this.lastAction = null;
		this.cursor = findWordForward(this.value, this.cursor);
	}

	/** Direct paste ingestion without wrapping into terminal escape sequences. */
	pasteText(pastedText: string): void {
		this.lastAction = null;
		this.pushUndo();

		// Sensitive values preserve pasted payloads (including multiline credentials). Regular
		// single-line inputs retain their historical newline/tab normalization.
		const cleanText = this.sensitive
			? pastedText.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
			: pastedText.replace(/\r\n/g, "").replace(/\r/g, "").replace(/\n/g, "").replace(/\t/g, "    ");

		// Insert at cursor position
		this.value = this.value.slice(0, this.cursor) + cleanText + this.value.slice(this.cursor);
		this.cursor += cleanText.length;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		const displayValue = this.sensitive
			? [...segmenter.segment(this.value)].map(() => this.maskCharacter).join("")
			: this.value;
		const displayCursor = this.sensitive
			? [...segmenter.segment(this.value.slice(0, this.cursor))].length * this.maskCharacter.length
			: this.cursor;
		// Calculate visible window
		const prompt = "> ";
		const availableWidth = width - prompt.length;

		if (availableWidth <= 0) {
			return [prompt];
		}

		let visibleText = "";
		let cursorDisplay = displayCursor;
		const totalWidth = visibleWidth(displayValue);

		if (totalWidth < availableWidth) {
			// Everything fits (leave room for cursor at end)
			visibleText = displayValue;
		} else {
			// Need horizontal scrolling
			// Reserve one column for cursor if it's at the end
			const scrollWidth = this.cursor === this.value.length ? availableWidth - 1 : availableWidth;
			const cursorCol = visibleWidth(displayValue.slice(0, displayCursor));

			if (scrollWidth > 0) {
				const halfWidth = Math.floor(scrollWidth / 2);
				let startCol = 0;

				if (cursorCol < halfWidth) {
					// Cursor near start
					startCol = 0;
				} else if (cursorCol > totalWidth - halfWidth) {
					// Cursor near end
					startCol = Math.max(0, totalWidth - scrollWidth);
				} else {
					// Cursor in middle
					startCol = Math.max(0, cursorCol - halfWidth);
				}

				visibleText = sliceByColumn(displayValue, startCol, scrollWidth, true);
				const beforeCursor = sliceByColumn(displayValue, startCol, Math.max(0, cursorCol - startCol), true);
				cursorDisplay = beforeCursor.length;
			} else {
				visibleText = "";
				cursorDisplay = 0;
			}
		}

		// Build line with fake cursor
		// Insert cursor character at cursor position
		const beforeCursor = visibleText.slice(0, cursorDisplay);
		const atCursor = adjacentGrapheme(visibleText, cursorDisplay, 1) ?? " "; // Character at cursor, or space if at end
		const afterCursor = visibleText.slice(cursorDisplay + atCursor.length);

		// Hardware cursor marker (zero-width, emitted before fake cursor for IME positioning)
		const marker = this.focused ? CURSOR_MARKER : "";

		// Use inverse video to show cursor
		const cursorChar = `\x1b[7m${atCursor}\x1b[27m`; // ESC[7m = reverse video, ESC[27m = normal
		const textWithCursor = beforeCursor + marker + cursorChar + afterCursor;

		// Calculate visual width
		const visualLength = visibleWidth(textWithCursor);
		const padding = " ".repeat(Math.max(0, availableWidth - visualLength));
		const line = prompt + textWithCursor + padding;

		return [line];
	}
}
