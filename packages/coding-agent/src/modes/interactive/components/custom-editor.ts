import { Editor, type EditorComponent, type EditorOptions, type EditorTheme, type TUI } from "@caupulican/pi-tui";
import { joinOwnerWords, type OwnerWords } from "../../../core/learning/owner-evidence-ledger.ts";
import type { AppKeybinding, KeybindingsManager } from "../../../core/util/keybindings.ts";

/** A recalled message must survive Enter without becoming a command or losing a literal >>. */
export function recalledMessage(words: OwnerWords): OwnerWords {
	return /^\s*(?:[!/]|>>)/.test(words.text) ? joinOwnerWords([{ text: ">>" }, words], " ") : words;
}

export function expandedEditorText(editor: EditorComponent): string {
	return editor.getExpandedText?.() ?? editor.getText();
}

/** A collapsed paste must travel with its expanded text and original pasted ranges. */
export function editorWords(editor: EditorComponent): OwnerWords {
	return { text: expandedEditorText(editor), pasted: editor.getPastedRanges?.() };
}

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	/** The shortcuts key on an empty editor; a `?` anywhere else is text. */
	public onShortcuts?: () => void;
	public onPasteImage?: () => void;
	/** Return true only when an active foreground tool accepted the handoff. */
	public onBackgroundTool?: () => boolean;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: EditorOptions) {
		super(tui, theme, options);
		this.keybindings = keybindings;
		this.onPaste = (text) => {
			if (this.onPasteImage && text.trim().length === 0) {
				this.onPasteImage();
				return true;
			}
			return false;
		};
	}

	/**
	 * Dynamically update the placeholder hint text shown when the editor is empty.
	 */
	setPlaceholder(placeholder?: string): void {
		Reflect.set(this, "placeholder", placeholder);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	handleInput(data: string): void {
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// Check for paste image keybinding
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Shortcuts: only on an empty editor, where nothing is being typed that a `?` could belong to.
		if (this.getText().length === 0 && this.onShortcuts && this.keybindings.matches(data, "app.shortcuts.show")) {
			this.onShortcuts();
			return;
		}

		// Check all other app actions
		if (this.keybindings.matches(data, "app.tools.background") && this.onBackgroundTool?.()) {
			return;
		}

		const action = this.keybindings.firstMatch(
			data,
			[...this.actionHandlers.keys()].filter((id) => id !== "app.interrupt" && id !== "app.exit"),
		);
		if (action) {
			this.actionHandlers.get(action)?.();
			return;
		}

		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
