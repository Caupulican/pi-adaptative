/** A chat switch transfers the editor immediately and commits the visible conversation after history loads. */
import type { EditorTextRange } from "@caupulican/pi-tui";
import type { ActiveChatTarget } from "../../core/delegation/bot-chat-target.ts";
import type { OwnerWords } from "../../core/learning/owner-evidence-ledger.ts";
import type { ClipboardQueueState } from "../../presentation/clipboard-input.ts";

export interface ChatEditorDraft {
	text: string;
	pasted?: readonly EditorTextRange[];
	undoState?: unknown;
	clipboard?: ClipboardQueueState;
}

export interface ChatSwitchHost {
	getEditorDraft?: () => ChatEditorDraft;
	setEditorDraft?: (draft: ChatEditorDraft) => void;
	onRootDraftRestored?(): void;
	onActiveTargetChanged?(target: ActiveChatTarget): void;
}

interface ChatSelection {
	readonly target: ActiveChatTarget;
	readonly key: string;
	/** An addressed @root submission can leave an earlier draft parked until a normal switch. */
	readonly draft: "editing" | "parked";
}

interface AddressedInput {
	readonly kind: "addressed";
	readonly original: OwnerWords;
	readonly source: ChatSelection;
	readonly draft: ChatEditorDraft;
}

type SavedDraft = AddressedInput | { readonly kind: "editor"; readonly draft: ChatEditorDraft };

type ChatState =
	| { readonly kind: "active"; readonly editor: ChatSelection; readonly addressed?: AddressedInput }
	| {
			readonly kind: "switching";
			phase: "installing" | "loading";
			readonly editor: ChatSelection;
			readonly previous: ChatSelection;
			readonly addressed?: AddressedInput;
	  };

export const ROOT_TARGET: ActiveChatTarget = { kind: "root" };

export class ChatSwitch {
	private readonly drafts = new Map<string, SavedDraft>();
	private readonly host: ChatSwitchHost;
	private readonly custodyKey: (target: ActiveChatTarget) => string;
	private state: ChatState;

	constructor(host: ChatSwitchHost, custodyKey: (target: ActiveChatTarget) => string) {
		this.host = host;
		this.custodyKey = custodyKey;
		this.state = this.root();
	}

	private root(): ChatState {
		return {
			kind: "active",
			editor: { target: { ...ROOT_TARGET }, key: this.custodyKey(ROOT_TARGET), draft: "editing" },
		};
	}

	get editor(): ChatSelection {
		return this.state.editor;
	}

	get rootDraftActive(): boolean {
		return this.editor.target.kind === "root" && this.editor.draft === "editing" && !this.state.addressed;
	}

	/** A superseded send still needs its source draft until that chat is visible again. */
	hasPendingAddressedInput(): boolean {
		for (const saved of this.drafts.values()) {
			if (saved.kind !== "addressed") continue;
			const { key, target } = saved.source;
			if (!key.endsWith(":none") && this.custodyKey(target) === key) return true;
		}
		return false;
	}

	/** Only a still-current handoff may remove its source draft, immediately before submission. */
	finishAddress(original: OwnerWords, outcome: "submit" | "cancel"): ChatEditorDraft | undefined {
		const { addressed, editor } = this.state;
		if (this.state.kind !== "active" || addressed?.original !== original) return;
		this.state = { kind: "active", editor };
		const { key, target } = addressed.source;
		if (outcome === "cancel" || this.drafts.get(key) !== addressed || this.custodyKey(target) !== key) return;
		this.drafts.delete(key);
		return addressed.draft;
	}

	get canCopy(): boolean {
		return this.state.kind === "active" && this.custodyKey(this.editor.target) === this.editor.key;
	}

	reset(): void {
		const committed = this.state.kind === "active" ? this.editor : this.state.previous;
		this.drafts.clear();
		this.state = this.root();
		if (committed.target.kind !== "root") this.host.onActiveTargetChanged?.(this.editor.target);
	}

	purge(kind: "bot" | "team", id: string): void {
		const prefix = `${kind}:${id}:`;
		for (const key of this.drafts.keys()) if (key.startsWith(prefix)) this.drafts.delete(key);
	}

	private save(editor: ChatSelection): ChatSelection {
		const draft = this.host.getEditorDraft?.();
		if (!draft) return editor;
		const edited = draft.text || draft.pasted?.length || draft.clipboard?.pendingClipboardImages.length;
		if (!edited && editor.draft === "parked") return editor;
		if (edited || (draft.undoState as { length?: number } | undefined)?.length) {
			const saved = this.drafts.get(editor.key);
			this.drafts.set(editor.key, saved?.kind === "addressed" ? { ...saved, draft } : { kind: "editor", draft });
		} else this.drafts.delete(editor.key);
		return editor.draft === "parked" ? { ...editor, draft: "editing" } : editor;
	}

	private restore(editor: ChatSelection): void {
		const draft = editor.draft === "editing" ? this.drafts.get(editor.key)?.draft : undefined;
		this.host.setEditorDraft?.(draft ?? { text: "" });
		if (this.editor === editor && this.rootDraftActive) this.host.onRootDraftRestored?.();
	}

	private reveal(editor: ChatSelection): void {
		// The visible editor now owns recovery. Leaving this chat will capture an ordinary draft.
		if (this.editor === editor && this.drafts.get(editor.key)?.kind === "addressed") this.drafts.delete(editor.key);
	}

	async select(
		target: ActiveChatTarget,
		refresh: () => Promise<void>,
		input?: OwnerWords,
	): Promise<ChatSelection | undefined> {
		const key = this.custodyKey(target);
		if (this.editor.key === key) return this.state.kind === "active" ? this.editor : undefined;
		const swap = !input && this.host.setEditorDraft !== undefined;
		const outgoing = swap ? this.save(this.editor) : this.editor;
		const addressed: AddressedInput | undefined = input && {
			kind: "addressed",
			original: input,
			source: outgoing,
			draft: { ...input, clipboard: this.host.getEditorDraft?.()?.clipboard },
		};
		// Enter cleared the editor. Committing chat history alone does not hand off this input.
		if (addressed) this.drafts.set(addressed.source.key, addressed);
		// Paste and Escape also capture the target by reference. A new visit gets a fresh identity.
		const change: ChatState = {
			kind: "switching",
			phase: "installing",
			editor: { target: { ...target }, key, draft: !swap && this.drafts.has(key) ? "parked" : "editing" },
			previous: this.state.kind === "active" ? outgoing : this.state.previous,
			addressed,
		};
		this.state = change;
		try {
			// The sender's clipboard is in the addressed draft. Any new paste belongs to Root.
			if (addressed) this.host.setEditorDraft?.({ text: "" });
			else if (swap) this.restore(change.editor);
			if (this.state !== change) return;
			change.phase = "loading";
			await refresh();
		} catch (error) {
			if (this.state !== change) return;
			this.state = { kind: "active", editor: change.previous };
			if (swap || addressed) {
				// A failed editor install could still be showing the previous chat's text.
				if (change.phase === "loading") this.save(change.editor);
				this.restore(change.previous);
				this.reveal(change.previous);
			}
			throw error;
		}
		if (this.state !== change) return;
		this.state = { kind: "active", editor: change.editor, addressed };
		if (swap) this.reveal(change.editor);
		this.host.onActiveTargetChanged?.(change.editor.target);
		return change.editor;
	}
}
