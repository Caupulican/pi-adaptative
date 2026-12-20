import { CancellableLoader, Container, Loader, Spacer, Text, type TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { keyHint } from "../../../presentation/keybinding-hints.ts";
import type { Theme } from "../../../presentation/theme-model.ts";
import { DynamicBorder } from "./dynamic-border.ts";

/** Loader wrapped with borders for extension UI */
export class BorderedLoader extends Container {
	private readonly loader: Loader;
	private readonly cancellation: CancellableLoader | AbortController;

	constructor(tui: TUI, theme: Theme, message: string, options?: { cancellable?: boolean; cancelLabel?: string }) {
		super();
		const cancellable = options?.cancellable ?? true;
		const borderColor = (s: string) => theme.fg("border", s);
		this.addChild(new DynamicBorder(borderColor));
		const spinner = (s: string) => theme.fg("accent", s);
		const label = (s: string) => theme.fg("muted", s);
		if (cancellable) {
			const loader = new CancellableLoader(tui, spinner, label, message);
			this.cancellation = loader;
			this.loader = loader;
		} else {
			this.cancellation = new AbortController();
			this.loader = new Loader(tui, spinner, label, message);
		}
		this.addChild(this.loader);
		if (this.cancellation instanceof CancellableLoader) {
			this.addChild(new Spacer(1));
			this.addChild(
				new Text(
					keyHint("tui.select.cancel", options?.cancelLabel ?? interfaceText().selectors.shared.cancel),
					1,
					0,
				),
			);
		}
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder(borderColor));
	}

	get signal(): AbortSignal {
		return this.cancellation.signal;
	}

	set onAbort(fn: (() => void) | undefined) {
		if (this.cancellation instanceof CancellableLoader) this.cancellation.onAbort = fn;
	}

	handleInput(data: string): void {
		if (this.cancellation instanceof CancellableLoader) this.cancellation.handleInput(data);
	}

	cancel(): void {
		this.cancellation.abort();
	}

	dispose(): void {
		if (this.loader instanceof CancellableLoader) this.loader.dispose();
		else this.loader.stop();
	}
}
