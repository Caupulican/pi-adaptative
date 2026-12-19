/**
 * Scrollable read-only modal overlay for live inspection commands (`/status`, `/cost`, `/context`, `/session`,
 * `/self-compact-info`). Renders via `ui.showOverlay(...)` so it never swaps `EditorOverlayHost` (preserving active
 * `ask_question` prompts) and never mutates `chatContainer` mid-stream.
 */

import {
	type Component,
	getKeybindings,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@caupulican/pi-tui";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { CardFrame } from "./card-frame.ts";

export interface InspectionOverlayOptions {
	title: string;
	body: string;
	/** Terminal rows; the window takes at most 85% of them. */
	viewportRows: () => number;
	requestRender: () => void;
	onClose: () => void;
}

const activeOverlays = new WeakMap<TUI, OverlayHandle>();

function wrapBodyRows(body: string, width: number): { rows: string[]; rowKeys: object[] } {
	const inner = Math.max(1, width - 4);
	const rows: string[] = [];
	const rowKeys: object[] = [];
	for (const rawLine of body.split("\n")) {
		const owner = {};
		const wrapped = rawLine.length === 0 ? [""] : wrapTextWithAnsi(rawLine, inner);
		for (const line of wrapped) {
			rows.push(line);
			rowKeys.push(owner);
		}
	}
	return { rows, rowKeys };
}

/** Scrollable framed inspection window dismissed with Esc or q. */
export class InspectionOverlay implements Component {
	private readonly options: InspectionOverlayOptions;
	private readonly frame = new CardFrame();
	private cache?: { width: number; rows: string[]; rowKeys: object[] };

	constructor(options: InspectionOverlayOptions) {
		this.options = options;
	}

	invalidate(): void {
		this.cache = undefined;
	}

	handleInput(data: string): void {
		if (this.frame.scroll(data, true)) {
			this.options.requestRender();
			return;
		}
		if (data === "q" || data === "Q" || getKeybindings().matches(data, "tui.select.cancel")) {
			this.options.onClose();
		}
	}

	render(width: number): string[] {
		if (this.cache?.width !== width) {
			this.cache = { width, ...wrapBodyRows(this.options.body, width) };
		}
		const maxHeight = Math.max(1, Math.floor(this.options.viewportRows() * 0.85));
		const cancelKey = primaryKeyText("tui.select.cancel") || "Esc";
		const scrollable = this.cache.rows.length > Math.max(1, maxHeight - 2);
		const hints = scrollable ? `${cancelKey}/q close · j/k ↑/↓ · PgUp/PgDn` : `${cancelKey}/q close`;
		if (maxHeight < 3) {
			return [this.options.title, hints].slice(-maxHeight).map((l) => truncateToWidth(l, width, ""));
		}
		return this.frame.render(width, {
			title: ` ${theme.bold(theme.fg("text", this.options.title))} `,
			rows: this.cache.rows,
			rowKeys: this.cache.rowKeys,
			bodyRows: Math.max(1, Math.min(this.cache.rows.length, maxHeight - 2)),
			hints,
		});
	}
}

/** Whether a narrow UI host can display a floating inspection overlay. */
export function canShowInspectionOverlay(ui: unknown): ui is Pick<TUI, "showOverlay" | "terminal" | "requestRender"> {
	return (
		typeof ui === "object" &&
		ui !== null &&
		typeof (ui as Partial<TUI>).showOverlay === "function" &&
		typeof (ui as Partial<TUI>).terminal?.rows === "number" &&
		typeof (ui as Partial<TUI>).terminal?.columns === "number"
	);
}

/** Show or replace the active floating read-only inspection overlay for `ui`. */
export function showInspectionOverlay(ui: TUI, title: string, body: string): OverlayHandle {
	activeOverlays.get(ui)?.hide();
	let handle: OverlayHandle | undefined;
	const overlay = new InspectionOverlay({
		title,
		body,
		viewportRows: () => ui.terminal.rows,
		requestRender: () => ui.requestRender(),
		onClose: () => handle?.hide(),
	});
	handle = ui.showOverlay(overlay, {
		anchor: "center",
		width: Math.min(96, Math.max(40, ui.terminal.columns - 8)),
		minWidth: 40,
		maxHeight: "85%",
		onRemove: () => {
			if (activeOverlays.get(ui) === handle) activeOverlays.delete(ui);
		},
	});
	activeOverlays.set(ui, handle);
	return handle;
}
