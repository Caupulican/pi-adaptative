/**
 * Multi-line editor component for extensions.
 * Supports Ctrl+G for external editor.
 */

import {
	Container,
	Editor,
	type EditorOptions,
	type Focusable,
	getKeybindings,
	Spacer,
	Text,
	type TUI,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { KeybindingsManager } from "../../../core/util/keybindings.ts";
import { keyHint } from "../../../presentation/keybinding-hints.ts";
import { getEditorTheme, theme } from "../../../presentation/theme-model.ts";
import { openExternalEditor, resolveEditorCommand } from "../external-editor.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { mountSelectorHeading } from "./selector-list.ts";

export interface ExtensionEditorOptions extends EditorOptions {
	/** Visible owner-only content that must not enter editor history, autocomplete, or external files. */
	privateContent?: boolean;
	/** Muted reassurance/instruction shown immediately above the editor. */
	notice?: string;
	/** External editors create plaintext temporary files, so private editors always disable this. */
	allowExternalEditor?: boolean;
	/** Programmatic cancellation for tool-owned dialogs. */
	signal?: AbortSignal;
}

export class ExtensionEditorComponent extends Container implements Focusable {
	private editor: Editor;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private tui: TUI;
	private keybindings: KeybindingsManager;
	private readonly allowExternalEditor: boolean;
	private readonly lifetime = new AbortController();
	private readonly signal: AbortSignal;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.editor.focused = value;
	}

	constructor(
		tui: TUI,
		keybindings: KeybindingsManager,
		title: string,
		prefill: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		options?: ExtensionEditorOptions,
	) {
		super();

		this.tui = tui;
		this.keybindings = keybindings;
		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		this.allowExternalEditor = options?.privateContent ? false : (options?.allowExternalEditor ?? true);
		this.signal = options?.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
		if (options?.signal) this.signal.addEventListener("abort", onCancel, { once: true });

		mountSelectorHeading(this, "input", title, onCancel);
		const text = interfaceText().selectors;
		const notice = options?.notice ?? (options?.privateContent ? text.extension.privateEditor : undefined);
		if (notice) {
			this.addChild(new Text(theme.fg("muted", notice), 1, 0));
			this.addChild(new Spacer(1));
		}

		// Create editor
		this.editor = new Editor(tui, getEditorTheme(), options);
		if (prefill) {
			this.editor.setText(prefill);
		}
		// Wire up Enter to submit (Shift+Enter for newlines, like the main editor)
		this.editor.onSubmit = (text: string) => {
			this.onSubmitCallback(text);
		};
		this.addChild(this.editor);

		this.addChild(new Spacer(1));

		// Add hint
		const hasExternalEditor = this.allowExternalEditor && resolveEditorCommand();
		const hint =
			keyHint("tui.select.confirm", text.shared.submit) +
			"  " +
			keyHint("tui.input.newLine", text.shared.newline) +
			"  " +
			keyHint("tui.select.cancel", text.shared.cancel) +
			(hasExternalEditor ? `  ${keyHint("app.editor.external", text.shared.externalEditor)}` : "");
		this.addChild(new Text(hint, 1, 0));

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		// Escape or Ctrl+C to cancel
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
			return;
		}

		// External editor (app keybinding)
		if (this.keybindings.matches(keyData, "app.editor.external")) {
			if (this.allowExternalEditor) {
				void openExternalEditor({ editor: this.editor, ui: this.tui, signal: this.signal });
			}
			return;
		}

		// Forward to editor
		this.editor.handleInput(keyData);
	}

	dispose(): void {
		this.signal.removeEventListener("abort", this.onCancelCallback);
		this.lifetime.abort();
		this.editor.clear();
	}
}
