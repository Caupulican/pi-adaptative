/** Floating read-only inspection overlays and selectors (never mutates `chatContainer` or `EditorOverlayHost`). */
import {
	type Component,
	getKeybindings,
	isFocusable,
	matchesKey,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@caupulican/pi-tui";
import { type ForegroundTurnSessionLike, isForegroundTurnLive } from "../../../kernel/slash-commands.ts";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { prepareSelector, type SelectorFactory } from "../editor-overlay-host.ts";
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
const activeSelectors = new WeakMap<InspectionOverlayUi, OverlayHandle>();

/** Release the previous session's selectors and reports without dismissing unrelated prompts. */
export function closeInspectionOverlays(ui: InspectionOverlayUi): void {
	activeOverlays.get(ui)?.hide();
	activeSelectors.get(ui)?.hide();
}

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

/** Preserve the layout of the outer dialog while forwarding input and focus to its selected control. */
function selectorSurface(component: Component, focus: Component): Component {
	if (component === focus) return component;
	const surface: Component & { focused: boolean } = {
		render: (width) => component.render(width),
		renderInViewport: component.renderInViewport?.bind(component),
		invalidate: () => component.invalidate(),
		handleInput: focus.handleInput?.bind(focus),
		pasteText: focus.pasteText?.bind(focus),
		wantsKeyRelease: focus.wantsKeyRelease,
		get focused() {
			return isFocusable(focus) && focus.focused;
		},
		set focused(value: boolean) {
			if (isFocusable(focus)) focus.focused = value;
		},
	};
	return surface;
}

/** Show a selector in a floating overlay during a live foreground turn; returns false if unavailable. */
export function showFloatingSelector(session: unknown, ui: InspectionOverlayUi, create: SelectorFactory): boolean {
	if (!canShowLiveInspectionOverlay(session, ui)) {
		activeSelectors.get(ui)?.hide();
		return false;
	}
	let handle: OverlayHandle | undefined;
	const mounted = prepareSelector(create, () => handle?.hide());
	if (!mounted) return true;
	const previous = activeSelectors.get(ui);
	try {
		handle = mountOverlay(ui, selectorSurface(mounted.component, mounted.focus), () => {
			if (activeSelectors.get(ui) === handle) activeSelectors.delete(ui);
			mounted.onUnmount();
		});
	} catch (error) {
		mounted.onUnmount();
		throw error;
	}
	// Install first so a failed replacement keeps the old selector and a reentrant cleanup sees its successor.
	activeSelectors.set(ui, handle);
	previous?.hide();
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
