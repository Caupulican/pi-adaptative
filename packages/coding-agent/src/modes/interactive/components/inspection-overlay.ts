/** Floating read-only inspection overlays and selectors (never mutates `chatContainer` or `EditorOverlayHost`). */
import {
	type Component,
	getKeybindings,
	matchesKey,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@caupulican/pi-tui";
import { type ForegroundTurnSessionLike, isForegroundTurnLive } from "../../../kernel/slash-commands.ts";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { CardFrame } from "./card-frame.ts";

export type InspectionOverlayUi = Pick<TUI, "showOverlay" | "terminal" | "requestRender">;

export interface InspectionOverlayOptions {
	title: string;
	body: string;
	viewportRows: () => number;
	requestRender: () => void;
	onClose: () => void;
}

const activeOverlays = new WeakMap<InspectionOverlayUi, OverlayHandle>();
const activeSelectors = new WeakMap<InspectionOverlayUi, { hide(): void; supersede(): void }>();

function mountOverlay(ui: InspectionOverlayUi, component: Component, onRemove: () => void): OverlayHandle {
	const width = Math.min(96, Math.max(40, ui.terminal.columns - 8));
	return ui.showOverlay(component, { anchor: "center", width, minWidth: 40, maxHeight: "85%", onRemove });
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
		if (this.frame.scroll(data, true)) this.options.requestRender();
		else if (
			matchesKey(data, "q") ||
			matchesKey(data, "shift+q") ||
			getKeybindings().matches(data, "tui.select.cancel")
		)
			this.options.onClose();
	}
	render(width: number): string[] {
		if (this.cache?.width !== width) {
			const inner = Math.max(1, width - 4);
			const rows: string[] = [];
			const rowKeys: object[] = [];
			for (const raw of this.options.body.split("\n")) {
				const key = {};
				for (const line of raw ? wrapTextWithAnsi(raw, inner) : [""]) {
					rows.push(line);
					rowKeys.push(key);
				}
			}
			this.cache = { width, rows, rowKeys };
		}
		const maxH = Math.max(1, Math.floor(this.options.viewportRows() * 0.85));
		const esc = primaryKeyText("tui.select.cancel") || "Esc";
		const hints =
			this.cache.rows.length > Math.max(1, maxH - 2) ? `${esc}/q close · j/k ↑/↓ · PgUp/PgDn` : `${esc}/q close`;
		if (maxH < 3) return [this.options.title, hints].slice(-maxH).map((l) => truncateToWidth(l, width, ""));
		return this.frame.render(width, {
			title: ` ${theme.bold(theme.fg("text", this.options.title))} `,
			rows: this.cache.rows,
			rowKeys: this.cache.rowKeys,
			bodyRows: Math.max(1, Math.min(this.cache.rows.length, maxH - 2)),
			hints,
		});
	}
}

export function canShowInspectionOverlay(ui: unknown): ui is InspectionOverlayUi {
	const u = ui as Partial<InspectionOverlayUi> | null;
	return (
		typeof ui === "object" &&
		u !== null &&
		typeof u.showOverlay === "function" &&
		typeof u.terminal?.rows === "number" &&
		typeof u.terminal?.columns === "number"
	);
}

export function canShowLiveInspectionOverlay(session: unknown, ui: unknown): ui is InspectionOverlayUi {
	const s = session as Partial<ForegroundTurnSessionLike> | null;
	return (
		typeof session === "object" &&
		s !== null &&
		typeof s.isStreaming === "boolean" &&
		typeof s.isCompacting === "boolean" &&
		typeof s.isRetrying === "boolean" &&
		isForegroundTurnLive(s as ForegroundTurnSessionLike) &&
		canShowInspectionOverlay(ui)
	);
}

/** Show a selector in a floating overlay during a live foreground turn; returns false if unavailable. */
export function showFloatingSelector(
	session: unknown,
	ui: unknown,
	create: (done: () => void) => { component: Component; focus: Component; onSuperseded?: () => void },
): boolean {
	if (!canShowLiveInspectionOverlay(session, ui)) return false;
	const host = ui as InspectionOverlayUi;
	activeSelectors.get(host)?.supersede();
	let settled = false;
	let handle: OverlayHandle | undefined;
	const mounted = create(() => {
		if (settled) return;
		settled = true;
		handle?.hide();
		host.requestRender();
	});
	if (settled) return true;
	const wrapper: Component & { focused?: boolean } = {
		render: (w) => mounted.component.render(w),
		invalidate: () => mounted.component.invalidate(),
		handleInput: (d) => mounted.focus.handleInput?.(d),
	};
	let isFocused = false;
	Object.defineProperty(wrapper, "focused", {
		get: () => isFocused,
		set: (v: boolean) => {
			isFocused = v;
			if ("focused" in mounted.focus) (mounted.focus as { focused: boolean }).focused = v;
		},
		enumerable: true,
		configurable: true,
	});
	if (typeof mounted.focus.pasteText === "function") wrapper.pasteText = (t) => mounted.focus.pasteText?.(t);
	if (mounted.focus.wantsKeyRelease) wrapper.wantsKeyRelease = true;
	const settle = () => {
		if (!settled) {
			settled = true;
			mounted.onSuperseded?.();
		}
	};
	const entry = {
		hide: () => handle?.hide(),
		supersede: () => {
			if (!settled) {
				handle?.hide();
				settle();
			}
		},
	};
	handle = mountOverlay(host, wrapper, () => {
		if (activeSelectors.get(host) === entry) activeSelectors.delete(host);
		settle();
	});
	activeSelectors.set(host, entry);
	host.requestRender();
	return true;
}

/** Show or replace the active floating read-only inspection overlay for `ui`. */
export function showInspectionOverlay(ui: InspectionOverlayUi, title: string, body: string): OverlayHandle {
	activeOverlays.get(ui)?.hide();
	let handle: OverlayHandle | undefined;
	const overlay = new InspectionOverlay({
		title,
		body,
		viewportRows: () => ui.terminal.rows,
		requestRender: () => ui.requestRender(),
		onClose: () => handle?.hide(),
	});
	handle = mountOverlay(ui, overlay, () => {
		if (activeOverlays.get(ui) === handle) activeOverlays.delete(ui);
	});
	activeOverlays.set(ui, handle);
	return handle;
}

/** Show `body` in a floating inspection overlay during a live foreground turn, else pass it to `fallback`. */
export function presentInspectionReport(
	session: unknown,
	ui: unknown,
	title: string,
	body: string,
	fallback: (text: string) => void,
): void {
	if (canShowLiveInspectionOverlay(session, ui)) showInspectionOverlay(ui, title, body);
	else fallback(body);
}
