import { getOAuthProviders, type OAuthDeviceCodeInfo } from "@caupulican/pi-ai/oauth";
import {
	Container,
	type Focusable,
	getKeybindings,
	hyperlink,
	Input,
	isKeyRelease,
	isMouseSequence,
	matchesKey,
	Spacer,
	Text,
	type TUI,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { formatKeyText, keyHint } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { copyToClipboard, readClipboardText } from "../../../utils/clipboard.ts";
import { openBrowser } from "../../../utils/open-browser.ts";
import { DynamicBorder } from "./dynamic-border.ts";

function isPromptSafeKeyId(key: string): boolean {
	return /(?:^|\+)(?:ctrl|alt|super)\+/i.test(key) || /^f(?:[1-9]|1[0-2])$/i.test(key);
}

/**
 * Login dialog component - replaces editor during OAuth login flow
 */
export class LoginDialogComponent extends Container implements Focusable {
	private contentContainer: Container;
	private readonly promptContainer = new Container();
	private input: Input;
	private tui: TUI;
	private abortController = new AbortController();
	private inputResolver?: (value: string) => void;
	private inputRejecter?: (error: Error) => void;
	private onComplete: (success: boolean, message?: string) => void;
	private completed = false;
	private copyRequestId = 0;
	private primaryUrl?: string;
	private primaryHintText?: Text;
	private copyStatusText?: Text;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		tui: TUI,
		providerId: string,
		onComplete: (success: boolean, message?: string) => void,
		providerNameOverride?: string,
		titleOverride?: string,
	) {
		super();
		this.tui = tui;
		this.onComplete = onComplete;

		const providerInfo = getOAuthProviders().find((p) => p.id === providerId);
		const providerName = providerNameOverride || providerInfo?.name || providerId;
		const title = titleOverride ?? interfaceText().dialogs.login.title(providerName);

		// Top border
		this.addChild(new DynamicBorder());

		// Title
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));

		// Dynamic content area
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		// Input (always present, used when needed)
		this.input = new Input();
		this.input.onSubmit = () => {
			if (this.inputResolver) {
				this.inputResolver(this.input.getValue());
				this.inputResolver = undefined;
				this.inputRejecter = undefined;
				this.updatePrimaryHint(true);
			}
		};
		this.input.onEscape = () => {
			this.cancel();
		};

		// Bottom border
		this.addChild(new DynamicBorder());
	}

	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	private waitForInput(): Promise<string> {
		if (this.completed) return Promise.reject(new Error("Login cancelled"));
		this.rejectInput("Login input superseded");
		return new Promise((resolve, reject) => {
			this.inputResolver = resolve;
			this.inputRejecter = reject;
			this.updatePrimaryHint();
		});
	}

	private rejectInput(reason: string): void {
		this.inputRejecter?.(new Error(reason));
		this.inputResolver = undefined;
		this.inputRejecter = undefined;
	}

	close(): void {
		this.completed = true;
		this.rejectInput("Login dialog closed");
	}

	cancel(): void {
		if (this.completed) return;
		this.completed = true;
		this.abortController.abort();
		this.rejectInput("Login cancelled");
		this.onComplete(false, "Login cancelled");
	}

	private resetContent(): void {
		this.primaryUrl = undefined;
		this.primaryHintText = undefined;
		this.copyStatusText = undefined;
		this.contentContainer.clear();
		this.contentContainer.addChild(new Spacer(1));
	}

	/**
	 * Called by onAuth callback - show URL and optional instructions
	 */
	showAuth(url: string, instructions?: string, manualUrl?: string): void {
		this.resetContent();
		this.showAddress(url);

		if (instructions) {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(new Text(theme.fg("warning", instructions), 1, 0));
		}

		if (manualUrl) this.showAddress(manualUrl, false);
		openBrowser(url);
		this.tui.requestRender();
	}

	/**
	 * Called by onDeviceCode callback - show URL and user code.
	 */
	showDeviceCode(info: OAuthDeviceCodeInfo): void {
		this.resetContent();
		this.showAddress(info.verificationUri);
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(
			new Text(theme.fg("warning", interfaceText().dialogs.login.enterCode(info.userCode)), 1, 0),
		);

		openBrowser(info.verificationUri);
		this.tui.requestRender();
	}

	private clickHint(url: string): string {
		const words = interfaceText().dialogs.login;
		return hyperlink(process.platform === "darwin" ? words.openClickMac : words.openClickOther, url);
	}

	private updatePrimaryHint(render = false): void {
		if (!this.primaryUrl || !this.primaryHintText || this.completed) return;
		const copyKey = this.inputResolver
			? getKeybindings().getKeys("app.conversation.copy").find(isPromptSafeKeyId)
			: "c";
		const click = this.clickHint(this.primaryUrl);
		const hint = copyKey ? `${click} · ${interfaceText().dialogs.login.toCopyUrl(formatKeyText(copyKey))}` : click;
		this.primaryHintText.setText(theme.fg("dim", hint));
		if (render) this.tui.requestRender();
	}

	private showAddress(url: string, primary = true): void {
		this.contentContainer.addChild(new Text(theme.fg("accent", hyperlink(url, url)), 1, 0));
		if (!primary) {
			this.contentContainer.addChild(new Text(theme.fg("dim", this.clickHint(url)), 1, 0));
			return;
		}
		this.primaryUrl = url;
		this.primaryHintText = new Text("", 1, 0);
		this.contentContainer.addChild(this.primaryHintText);
		this.copyStatusText = new Text("", 1, 0);
		this.contentContainer.addChild(this.copyStatusText);
		this.updatePrimaryHint();
	}

	/** Allow callback-based providers to request a paste alongside browser sign-in. */
	showManualInput(prompt: string): Promise<string> {
		return this.showPrompt(prompt);
	}

	/** Replace the active prompt while preserving the sign-in links and progress. */
	showPrompt(message: string, placeholder?: string): Promise<string> {
		const words = interfaceText().dialogs.login;
		this.contentContainer.removeChild(this.promptContainer);
		this.promptContainer.clear();
		this.contentContainer.addChild(this.promptContainer);
		this.promptContainer.addChild(new Spacer(1));
		this.promptContainer.addChild(new Text(theme.fg("text", message), 1, 0));
		if (placeholder) {
			this.promptContainer.addChild(new Text(theme.fg("dim", words.examplePlaceholder(placeholder)), 1, 0));
		}
		this.promptContainer.addChild(this.input);
		this.promptContainer.addChild(
			new Text(
				`(${keyHint("tui.select.cancel", words.toCancel)}, ${keyHint("tui.select.confirm", words.toSubmit)})`,
				1,
				0,
			),
		);

		this.input.setValue("");
		const result = this.waitForInput();
		this.tui.requestRender();
		return result;
	}

	/**
	 * Show informational text without prompting for input.
	 */
	showInfo(lines: string[]): void {
		this.resetContent();
		for (const line of lines) {
			this.contentContainer.addChild(new Text(line, 1, 0));
		}
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(
			new Text(`(${keyHint("tui.select.cancel", interfaceText().dialogs.login.toClose)})`, 1, 0),
		);
		this.tui.requestRender();
	}

	/**
	 * Show waiting message (for polling flows like GitHub Copilot)
	 */
	showWaiting(message: string): void {
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
		this.contentContainer.addChild(
			new Text(`(${keyHint("tui.select.cancel", interfaceText().dialogs.login.toCancel)})`, 1, 0),
		);
		this.tui.requestRender();
	}

	/**
	 * Called by onProgress callback
	 */
	showProgress(message: string): void {
		this.contentContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
		this.tui.requestRender();
	}

	pasteText(text: string): void {
		this.input.pasteText(text);
	}

	handleInput(data: string): void {
		if (this.completed || isMouseSequence(data) || isKeyRelease(data)) return;
		const kb = getKeybindings();
		if (this.primaryUrl) {
			const copy = this.inputResolver
				? kb.getKeys("app.conversation.copy").some((key) => isPromptSafeKeyId(key) && matchesKey(data, key))
				: kb.matches(data, "app.conversation.copy") || matchesKey(data, "c") || matchesKey(data, "shift+c");
			if (copy) {
				void this.copyLoginUrl();
				return;
			}
		}

		if (kb.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}

		if (kb.matches(data, "app.clipboard.pasteImage")) {
			void this.pasteClipboard();
			return;
		}

		// Pass to input
		this.input.handleInput(data);
	}

	private async copyLoginUrl(): Promise<void> {
		const url = this.primaryUrl;
		const status = this.copyStatusText;
		if (!url || !status) return;
		const requestId = ++this.copyRequestId;
		const words = interfaceText().dialogs.login;
		let message: string;
		try {
			await copyToClipboard(url);
			message = theme.fg("success", words.urlCopied);
		} catch (error) {
			message = theme.fg("error", words.urlCopyFailed(error instanceof Error ? error.message : String(error)));
		}
		if (
			this.completed ||
			requestId !== this.copyRequestId ||
			this.primaryUrl !== url ||
			this.copyStatusText !== status
		)
			return;
		status.setText(message);
		this.tui.requestRender();
	}

	private async pasteClipboard(): Promise<void> {
		const text = await readClipboardText();
		if (!text || this.completed) return;
		this.input.pasteText(text);
		this.tui.requestRender();
	}
}
