/**
 * Minimal TUI implementation with differential rendering
 */

import { performance } from "node:perf_hooks";
import { ContainerRenderCache } from "./container-cache.ts";
import { createFrameCapture, createRedrawCapture, frameRowSample } from "./debug-capture.ts";
import { isKeyRelease, matchesKey } from "./keys.ts";
import { type Terminal, verticalCursorMove } from "./terminal.ts";
import {
	compositeOverlayLayers,
	copyTrustedImageRows,
	getCapabilities,
	setCellDimensions,
	sliceOverlayRowsPreservingImageMeta,
} from "./terminal-image.ts";
import { changedTerminalRows, paintChangedTerminalRows } from "./terminal-render-diff.ts";
import { TuiFrameLineCache } from "./tui-line-cache.ts";
import {
	extractSegments,
	getAmbiguousWidthMode,
	normalizeTerminalOutput,
	setAmbiguousWidthMode,
	sliceByColumn,
	sliceWithWidth,
	visibleWidth,
} from "./utils.ts";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/**
 * Component interface - all components must implement this
 */
export interface Component {
	/**
	 * Render the component to lines for the given viewport width
	 * @param width - Current viewport width
	 * @returns Array of strings, each representing a line
	 */
	render(width: number): string[];
	/** Compact composition for constrained hosts. Keep the focused input and active choice within height rows. */
	renderInViewport?(width: number, height: number): string[];
	renderRows?(width: number): import("./terminal-rows.ts").TerminalRows;

	/**
	 * Explicit opt-in cache contract. Increment whenever rendered output can change; components
	 * without this property are always rebuilt by a parent Container.
	 */
	readonly renderRevision?: number;

	/**
	 * Optional handler for keyboard input when component has focus
	 */
	handleInput?(data: string): void;

	/**
	 * Optional clipboard/text paste when this component is focused.
	 */
	pasteText?(text: string): void;

	/**
	 * If true, component receives key release events (Kitty protocol).
	 * Default is false - release events are filtered out.
	 */
	wantsKeyRelease?: boolean;

	/**
	 * Invalidate any cached rendering state.
	 * Called when theme changes or when component needs to re-render from scratch.
	 */
	invalidate(): void;
}

type InputListenerResult = { consume?: boolean; data?: string } | undefined;
type InputListener = (data: string) => InputListenerResult;
type TerminalQuery = "cellSizeQueryTimer" | "ambiguousWidthProbeTimer";
type TerminalProtocolMatch = { data: string; match: RegExpExecArray | undefined };

function findBracketedPasteEnd(data: string, start: number): number {
	const endMarker = data.indexOf(BRACKETED_PASTE_END, start + BRACKETED_PASTE_START.length);
	return endMarker === -1 ? data.length : endMarker + BRACKETED_PASTE_END.length;
}

/** Remove the first matching terminal response outside bracketed-paste payloads. */
function stripTerminalProtocolRange(data: string, pattern: RegExp): TerminalProtocolMatch {
	const matcher = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
	let pasteStart = data.indexOf(BRACKETED_PASTE_START);
	let pasteEnd = pasteStart === -1 ? -1 : findBracketedPasteEnd(data, pasteStart);

	for (let match = matcher.exec(data); match; match = matcher.exec(data)) {
		const start = match.index;
		const end = start + match[0].length;
		while (pasteStart !== -1 && pasteEnd <= start) {
			pasteStart = data.indexOf(BRACKETED_PASTE_START, pasteEnd);
			pasteEnd = pasteStart === -1 ? -1 : findBracketedPasteEnd(data, pasteStart);
		}
		if (pasteStart !== -1 && start < pasteEnd && end > pasteStart) {
			matcher.lastIndex = Math.max(matcher.lastIndex, pasteEnd);
			continue;
		}
		return { data: data.slice(0, start) + data.slice(end), match };
	}
	return { data, match: undefined };
}

/**
 * Interface for components that can receive focus and display a hardware cursor.
 * When focused, the component should emit CURSOR_MARKER at the cursor position
 * in its render output. TUI will find this marker and position the hardware
 * cursor there for proper IME candidate window positioning.
 */
export interface Focusable {
	/** Set by TUI when focus changes. Component should emit CURSOR_MARKER when true. */
	focused: boolean;
}

/** Type guard to check if a component implements Focusable */
export function isFocusable(component: Component | null): component is Component & Focusable {
	return component !== null && "focused" in component;
}

/**
 * Cursor position marker - APC (Application Program Command) sequence.
 * This is a zero-width escape sequence that terminals ignore.
 * Components emit this at the cursor position when focused.
 * TUI finds and strips this marker, then positions the hardware cursor there.
 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";

export { visibleWidth };

/**
 * Anchor position for overlays
 */
export type OverlayAnchor =
	| "center"
	| "top-left"
	| "top-right"
	| "bottom-left"
	| "bottom-right"
	| "top-center"
	| "bottom-center"
	| "left-center"
	| "right-center";

/**
 * Margin configuration for overlays
 */
export interface OverlayMargin {
	top?: number;
	right?: number;
	bottom?: number;
	left?: number;
}

/** Value that can be absolute (number) or percentage (string like "50%") */
export type SizeValue = number | `${number}%`;

function parsePercentage(value: string): number | undefined {
	const match = value.match(/^(\d+(?:\.\d+)?)%$/);
	return match ? parseFloat(match[1]) : undefined;
}

/** Parse a SizeValue into absolute value given a reference size */
function parseSizeValue(value: SizeValue | undefined, referenceSize: number): number | undefined {
	if (value === undefined || typeof value === "number") return value;
	const percent = parsePercentage(value);
	return percent === undefined ? undefined : Math.floor((referenceSize * percent) / 100);
}

/** Erase only rows vacated by this frame. Cursor-down never scrolls the terminal like LF can. */
function eraseVacatedRows(previous: number, current: number): string {
	if (previous <= current) return "";
	const below = previous - Math.max(1, current);
	return (current === 0 ? "\r\x1b[2K" : "") + "\x1b[1B\r\x1b[2K".repeat(below) + verticalCursorMove(-below);
}

/**
 * Options for overlay positioning and sizing.
 * Values can be absolute numbers or percentage strings (e.g., "50%").
 */
export interface OverlayOptions {
	// === Sizing ===
	/** Width in columns, or percentage of terminal width (e.g., "50%") */
	width?: SizeValue;
	/** Minimum width in columns */
	minWidth?: number;
	/** Maximum height in rows, or percentage of terminal height (e.g., "50%") */
	maxHeight?: SizeValue;

	// === Positioning - anchor-based ===
	/** Anchor point for positioning (default: 'center') */
	anchor?: OverlayAnchor;
	/** Horizontal offset from anchor position (positive = right) */
	offsetX?: number;
	/** Vertical offset from anchor position (positive = down) */
	offsetY?: number;

	// === Positioning - percentage or absolute ===
	/** Row position: absolute number, or percentage (e.g., "25%" = 25% from top) */
	row?: SizeValue;
	/** Column position: absolute number, or percentage (e.g., "50%" = centered horizontally) */
	col?: SizeValue;

	// === Margin from terminal edges ===
	/** Margin from terminal edges. Number applies to all sides. */
	margin?: OverlayMargin | number;

	// === Visibility ===
	/**
	 * Control overlay visibility based on terminal dimensions.
	 * If provided, overlay is only rendered when this returns true.
	 * Called each render cycle with current terminal dimensions.
	 */
	visible?: (termWidth: number, termHeight: number) => boolean;
	/** If true, don't capture keyboard focus when shown */
	nonCapturing?: boolean;
	/** Called exactly once after hide() or hideOverlay() permanently removes the overlay; not for setHidden(). */
	onRemove?: () => void;
}

/** Options for {@link OverlayHandle.unfocus}. */
export interface OverlayUnfocusOptions {
	/** Explicit target to focus after releasing this overlay. */
	target: Component | null;
}

/**
 * Handle returned by showOverlay for controlling the overlay
 */
export interface OverlayHandle {
	/** Permanently remove the overlay (cannot be shown again) */
	hide(): void;
	/** Temporarily hide or show the overlay */
	setHidden(hidden: boolean): void;
	/** Check if overlay is temporarily hidden */
	isHidden(): boolean;
	/** Focus this overlay and bring it to the visual front */
	focus(): void;
	/** Release focus to the next visible capturing overlay or previous target, or to an explicit target when provided */
	unfocus(options?: OverlayUnfocusOptions): void;
	/** Check if this overlay currently has focus */
	isFocused(): boolean;
}

type OverlayStackEntry = {
	component: Component;
	options?: OverlayOptions;
	preFocus: Component | null;
	hidden: boolean;
	hiddenByFocus?: boolean;
	focusOrder: number;
};

type OverlayBlockedFocusResume = { status: "restore-overlay" } | { status: "focus-target"; target: Component | null };
type EligibleOverlayFocusRestoreState = { status: "eligible"; overlay: OverlayStackEntry };
type BlockedOverlayFocusRestoreState = {
	status: "blocked";
	overlay: OverlayStackEntry;
	blockedBy: Component;
	resume: OverlayBlockedFocusResume;
};
type ActiveOverlayFocusRestoreState = EligibleOverlayFocusRestoreState | BlockedOverlayFocusRestoreState;
type OverlayFocusRestoreState = { status: "inactive" } | ActiveOverlayFocusRestoreState;
type OverlayFocusRestorePolicy = "clear" | "preserve";

/** A component containing other components, with revision-aware render caching. */
export class Container implements Component {
	children: Component[] = [];
	private topology = 0;
	private readonly renderCache = new ContainerRenderCache();

	get renderRevision(): number | undefined {
		return this.render === Container.prototype.render ? this.renderCache.readRevision(this.children) : undefined;
	}

	get childrenRevision(): number {
		return this.topology;
	}

	addChild(component: Component): void {
		this.children.push(component);
		this.topology++;
	}

	removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
			this.topology++;
		}
	}

	clear(): void {
		this.children = [];
		this.topology++;
		this.renderCache.invalidate();
	}

	invalidate(): void {
		this.topology++;
		this.renderCache.invalidate();
		for (const child of this.children) child.invalidate?.();
	}

	render(width: number): string[] {
		return this.renderCache.render(this.children, width);
	}
}

/** Cursor marker location within rendered lines, plus its raw string index for stripping. */
type CursorMarkerPosition = { row: number; col: number; markerIndex: number };

/** Give a mounted picker the available rows before generic viewport clipping can hide its active item. */
function fitDialog(component: Component | undefined, natural: string[], width: number, height: number): string[] {
	return natural.length > height && component?.renderInViewport ? component.renderInViewport(width, height) : natural;
}

/**
 * TUI - Main class for managing terminal UI with differential rendering
 */
export class TUI extends Container {
	public terminal: Terminal;
	private previousLines: string[] = [];
	private readonly lineCache = new TuiFrameLineCache();
	private previousWidth = 0;
	private previousHeight = 0;
	private focusedComponent: Component | null = null;
	private inputListeners = new Set<InputListener>();

	/** Global callback for debug key (Shift+Ctrl+D). Called before input is forwarded to focused component. */
	public onDebug?: () => void;
	private renderRequested = false;
	private _renderRequestRevision = 0;
	private renderTimer: NodeJS.Timeout | undefined;
	private lastRenderAt = 0;
	private static readonly MIN_RENDER_INTERVAL_MS = 16;
	private static readonly TERMINAL_QUERY_RESPONSE_TIMEOUT_MS = 2000;
	private cellSizeQueryTimer: NodeJS.Timeout | undefined;
	private ambiguousWidthProbeTimer: NodeJS.Timeout | undefined;
	private pendingFullRedraw = false;
	private hasStarted = false;
	private cursorRow = 0; // Logical cursor row (end of rendered content)
	private hardwareCursorRow = 0; // Actual terminal cursor row (may differ due to IME positioning)
	private showHardwareCursor = process.env.PI_HARDWARE_CURSOR === "1";
	private clearOnShrink = process.env.PI_CLEAR_ON_SHRINK === "1"; // Clear empty rows when content shrinks (default: off)
	private maxLinesRendered = 0; // Track terminal's working area (max lines ever rendered)
	private previousViewportTop = 0; // Track previous viewport top for resize-aware cursor moves
	private fullRedrawCount = 0;
	private stopped = false;
	private readonly redrawCapture = createRedrawCapture();
	private readonly frameCapture = createFrameCapture();

	// Overlay stack for modal components rendered on top of base content
	private focusOrderCounter = 0;
	private overlayStack: OverlayStackEntry[] = [];
	private overlayFocusRestore: OverlayFocusRestoreState = { status: "inactive" };

	constructor(terminal: Terminal, showHardwareCursor?: boolean) {
		super();
		this.terminal = terminal;
		if (showHardwareCursor !== undefined) {
			this.showHardwareCursor = showHardwareCursor;
		}
	}

	get fullRedraws(): number {
		return this.fullRedrawCount;
	}

	getShowHardwareCursor(): boolean {
		return this.showHardwareCursor;
	}

	setShowHardwareCursor(enabled: boolean): void {
		if (this.showHardwareCursor === enabled) return;
		this.showHardwareCursor = enabled;
		if (!enabled) {
			this.terminal.hideCursor();
		}
		this.requestRender();
	}

	getClearOnShrink(): boolean {
		return this.clearOnShrink;
	}

	/** Trigger full re-render on shrink (default repaints only changed/vacated rows). */
	setClearOnShrink(enabled: boolean): void {
		this.clearOnShrink = enabled;
	}

	private mouseSuspendedPredicate?: () => boolean;
	setMouseSuspendedPredicate(predicate?: () => boolean): void {
		this.mouseSuspendedPredicate = predicate;
		this.syncMouseSuspension();
	}

	syncMouseSuspension(): void {
		this.terminal.setMouseSuspended?.(Boolean(this.mouseSuspendedPredicate?.()));
	}

	setFocus(component: Component | null): void {
		this.setFocusInternal(component, "clear");
		this.syncMouseSuspension();
	}

	private setFocusInternal(
		component: Component | null,
		overlayFocusRestore: OverlayFocusRestorePolicy = "clear",
	): void {
		const previousFocus = this.focusedComponent;
		let nextFocus = component;
		const previousFocusedOverlay = previousFocus
			? this.overlayStack.find((entry) => entry.component === previousFocus && this.isOverlayVisible(entry))
			: undefined;
		const nextFocusIsOverlay = nextFocus ? this.overlayStack.some((entry) => entry.component === nextFocus) : false;
		const restoreState = this.getVisibleOverlayFocusRestore();
		let visibilityChanged = false;
		if (nextFocus && !nextFocusIsOverlay) {
			if (restoreState.status === "blocked" && restoreState.blockedBy === previousFocus) {
				if (restoreState.resume.status === "focus-target" || !this.isComponentMounted(restoreState.blockedBy)) {
					nextFocus = this.resolveBlockedOverlayFocusResume(restoreState);
					visibilityChanged = true;
				} else {
					this.overlayFocusRestore = {
						status: "blocked",
						overlay: restoreState.overlay,
						blockedBy: nextFocus,
						resume: restoreState.resume,
					};
				}
			} else if (
				previousFocusedOverlay &&
				restoreState.status !== "inactive" &&
				restoreState.overlay === previousFocusedOverlay &&
				!this.isOverlayFocusAncestor(previousFocusedOverlay, nextFocus)
			) {
				previousFocusedOverlay.hiddenByFocus = true;
				visibilityChanged = true;
				this.overlayFocusRestore = {
					status: "blocked",
					overlay: previousFocusedOverlay,
					blockedBy: nextFocus,
					resume: { status: "restore-overlay" },
				};
			}
		} else if (nextFocus === null) {
			if (restoreState.status === "blocked" && restoreState.blockedBy === previousFocus) {
				nextFocus = this.resolveBlockedOverlayFocusResume(restoreState);
				visibilityChanged = true;
			} else if (overlayFocusRestore === "clear") {
				if (this.overlayFocusRestore.status !== "inactive" && this.overlayFocusRestore.overlay.hiddenByFocus)
					visibilityChanged = true;
				this.clearOverlayFocusRestore();
			}
		}
		if (isFocusable(this.focusedComponent)) this.focusedComponent.focused = false;
		this.focusedComponent = nextFocus;
		if (isFocusable(nextFocus)) nextFocus.focused = true;
		const focusedOverlay = nextFocus
			? this.overlayStack.find((entry) => entry.component === nextFocus && this.isOverlayVisible(entry, true))
			: undefined;
		if (focusedOverlay) {
			if (focusedOverlay.hiddenByFocus) {
				focusedOverlay.hiddenByFocus = false;
				visibilityChanged = true;
			}
			this.overlayFocusRestore = { status: "eligible", overlay: focusedOverlay };
		}
		if (visibilityChanged) this.requestRender();
	}

	private clearOverlayFocusRestore(): void {
		if (this.overlayFocusRestore.status !== "inactive") this.overlayFocusRestore.overlay.hiddenByFocus = false;
		this.overlayFocusRestore = { status: "inactive" };
	}

	private clearOverlayFocusRestoreFor(overlay: OverlayStackEntry): void {
		if (this.overlayFocusRestore.status !== "inactive" && this.overlayFocusRestore.overlay === overlay) {
			this.clearOverlayFocusRestore();
		}
	}

	private resolveBlockedOverlayFocusResume(restoreState: BlockedOverlayFocusRestoreState): Component | null {
		if (restoreState.resume.status === "restore-overlay") {
			restoreState.overlay.hiddenByFocus = false;
			return restoreState.overlay.component;
		}
		this.clearOverlayFocusRestore();
		return restoreState.resume.target;
	}

	private getVisibleOverlayFocusRestore(): OverlayFocusRestoreState {
		const restoreState = this.overlayFocusRestore;
		if (restoreState.status === "inactive") return restoreState;
		if (!this.overlayStack.includes(restoreState.overlay) || !this.isOverlayVisible(restoreState.overlay, true)) {
			return { status: "inactive" };
		}
		return restoreState;
	}

	private isOverlayFocusAncestor(entry: OverlayStackEntry, component: Component): boolean {
		const visited = new Set<Component>();
		let current = entry.preFocus;
		while (current && !visited.has(current)) {
			visited.add(current);
			if (current === component) return true;
			current = this.overlayStack.find((overlay) => overlay.component === current)?.preFocus ?? null;
		}
		return false;
	}

	private retargetOverlayPreFocus(removed: OverlayStackEntry): void {
		for (const overlay of this.overlayStack) {
			if (overlay !== removed && overlay.preFocus === removed.component) {
				overlay.preFocus = removed.preFocus;
			}
		}
	}

	private removeOverlay(entry: OverlayStackEntry): void {
		const index = this.overlayStack.indexOf(entry);
		if (index === -1) return;

		this.clearOverlayFocusRestoreFor(entry);
		this.retargetOverlayPreFocus(entry);
		this.overlayStack.splice(index, 1);
		this.syncMouseSuspension();
		if (this.focusedComponent === entry.component) this.restoreFocus(entry.preFocus);
		if (this.overlayStack.length === 0) this.terminal.hideCursor();
		this.requestRender();
		entry.options?.onRemove?.();
	}

	private isComponentMounted(component: Component): boolean {
		return this.children.some((child) => this.containsComponent(child, component));
	}

	private containsComponent(root: Component, target: Component): boolean {
		if (root === target) return true;
		if (!(root instanceof Container)) return false;
		return root.children.some((child) => this.containsComponent(child, target));
	}

	restoreFocus(component: Component | null): void {
		const topVisible = this.getTopmostVisibleOverlay();
		this.setFocus(topVisible?.component ?? component);
	}

	private raiseOverlay(entry: OverlayStackEntry): void {
		entry.focusOrder = ++this.focusOrderCounter;
		this.setFocus(entry.component);
	}

	/**
	 * Show an overlay component with configurable positioning and sizing.
	 * Returns a handle to control the overlay's visibility.
	 */
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
		const entry: OverlayStackEntry = {
			component,
			...(options === undefined ? {} : { options }),
			preFocus: this.focusedComponent,
			hidden: false,
			focusOrder: ++this.focusOrderCounter,
		};
		this.overlayStack.push(entry);
		this.syncMouseSuspension();
		// Only focus if overlay is actually visible
		if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
			this.setFocus(component);
		}
		this.terminal.hideCursor();
		this.requestRender();

		// Return handle for controlling this overlay
		return {
			hide: () => this.removeOverlay(entry),
			setHidden: (hidden: boolean) => {
				if (entry.hidden === hidden) return;
				entry.hidden = hidden;
				this.syncMouseSuspension();
				// Update focus when hiding/showing
				if (hidden) {
					this.clearOverlayFocusRestoreFor(entry);
					if (this.focusedComponent === component) this.restoreFocus(entry.preFocus);
				} else if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
					this.raiseOverlay(entry);
				}
				this.requestRender();
			},
			isHidden: () => entry.hidden,
			focus: () => {
				if (!this.overlayStack.includes(entry) || !this.isOverlayVisible(entry)) return;
				this.raiseOverlay(entry);
				this.requestRender();
			},
			unfocus: (unfocusOptions) => {
				const isFocused = this.focusedComponent === component;
				const restoreState = this.overlayFocusRestore;
				const hasPendingRestore = restoreState.status !== "inactive" && restoreState.overlay === entry;
				if (!isFocused && !hasPendingRestore) return;
				if (
					restoreState.status === "blocked" &&
					restoreState.overlay === entry &&
					this.focusedComponent === restoreState.blockedBy
				) {
					if (unfocusOptions) {
						this.overlayFocusRestore = {
							status: "blocked",
							overlay: entry,
							blockedBy: restoreState.blockedBy,
							resume: { status: "focus-target", target: unfocusOptions.target },
						};
					} else {
						this.clearOverlayFocusRestore();
					}
					this.requestRender();
					return;
				}
				this.clearOverlayFocusRestoreFor(entry);
				if (isFocused || unfocusOptions) {
					const topVisible = this.getTopmostVisibleOverlay();
					const fallbackTarget = topVisible && topVisible !== entry ? topVisible.component : entry.preFocus;
					this.setFocus(unfocusOptions ? unfocusOptions.target : fallbackTarget);
				}
				this.requestRender();
			},
			isFocused: () => this.focusedComponent === component,
		};
	}

	/** Hide the topmost overlay and restore previous focus. */
	hideOverlay(): void {
		const overlay = this.overlayStack[this.overlayStack.length - 1];
		if (!overlay) return;
		this.removeOverlay(overlay);
	}

	/** Check if there are any visible overlays */
	hasOverlay(): boolean {
		return this.overlayStack.some((o) => this.isOverlayVisible(o));
	}

	/** True if overlay entry is visible (pass `ignoreFocusHide` to keep focus-blocked overlays tracked). */
	private isOverlayVisible(entry: OverlayStackEntry, ignoreFocusHide = false): boolean {
		if (entry.hidden || (!ignoreFocusHide && entry.hiddenByFocus)) return false;
		return entry.options?.visible ? entry.options.visible(this.terminal.columns, this.terminal.rows) : true;
	}

	/** Find the visual-frontmost visible capturing overlay, if any */
	private getTopmostVisibleOverlay(): OverlayStackEntry | undefined {
		let topmost: OverlayStackEntry | undefined;
		for (const overlay of this.overlayStack) {
			if (overlay.options?.nonCapturing || !this.isOverlayVisible(overlay)) continue;
			if (!topmost || overlay.focusOrder > topmost.focusOrder) {
				topmost = overlay;
			}
		}
		return topmost;
	}

	override invalidate(): void {
		super.invalidate();
		for (const overlay of this.overlayStack) overlay.component.invalidate?.();
	}

	start(): void {
		const restarting = this.hasStarted;
		this.hasStarted = true;
		this.stopped = false;
		if (this.terminal.inputOnly) {
			this.terminal.start(
				(data) => this.handleInput(data),
				() => {},
			);
			return;
		}
		this.terminal.start(
			(data) => this.handleInput(data),
			() => this.requestRender(),
		);
		this.terminal.hideCursor();
		if (restarting) {
			// The shell or an external editor owned the old cursor while we were stopped.
			this.invalidate();
			this.previousLines = [];
			this.previousViewportTop = 0;
			this.hardwareCursorRow = 0;
		}
		this.queryCellSize();
		this.queryAmbiguousWidth();
		this.requestRender(restarting);
	}

	addInputListener(listener: InputListener): () => void {
		this.inputListeners.add(listener);
		return () => {
			this.inputListeners.delete(listener);
		};
	}

	removeInputListener(listener: InputListener): void {
		this.inputListeners.delete(listener);
	}

	private sendTerminalQuery(query: TerminalQuery, sequence: string): void {
		// Arm before writing, since a terminal can answer synchronously.
		this[query] = setTimeout(() => {
			this[query] = undefined;
		}, TUI.TERMINAL_QUERY_RESPONSE_TIMEOUT_MS);
		this[query].unref?.();
		this.terminal.write(sequence);
	}

	private clearTerminalQuery(query: TerminalQuery): void {
		const timer = this[query];
		if (timer === undefined) return;
		clearTimeout(timer);
		this[query] = undefined;
	}

	private queryCellSize(): void {
		this.clearTerminalQuery("cellSizeQueryTimer");
		// Only query if terminal supports images (cell size is only used for image rendering)
		if (!getCapabilities().images) {
			return;
		}
		// Query terminal for cell size in pixels: CSI 16 t
		// Response format: CSI 6 ; height ; width t
		this.sendTerminalQuery("cellSizeQueryTimer", "\x1b[16t");
	}

	/**
	 * Detect whether the terminal renders East Asian ambiguous characters (·, …, ●, ...) as
	 * two columns, as CJK-locale consoles do. Guessing from locale env vars is unreliable
	 * (Windows consoles expose none), so measure the terminal's actual behavior: print an
	 * ambiguous character at column 1, ask where the cursor ended up (DSR 6n), and erase the
	 * probe. The CPR response is consumed in handleInput; until it arrives the narrow default
	 * stays active and a positive answer triggers a full re-render with corrected widths.
	 */
	private queryAmbiguousWidth(): void {
		this.clearTerminalQuery("ambiguousWidthProbeTimer");
		const override = process.env.PI_AMBIGUOUS_WIDTH;
		if (override === "wide" || override === "narrow") {
			this.applyAmbiguousWidthMode(override === "wide");
			return;
		}
		// CPR is byte-identical to modified-F3 input in some terminals, so this
		// consumer must remain bounded to the startup query window.
		// CPR reports the column after the probe glyph: 2 = narrow, 3 = wide.
		this.sendTerminalQuery("ambiguousWidthProbeTimer", "\r·\x1b[6n\r\x1b[2K");
	}

	private applyAmbiguousWidthMode(wide: boolean): void {
		if (wide === getAmbiguousWidthMode()) return;
		setAmbiguousWidthMode(wide);
		// Every cached width is now stale, including the widths of unchanged rows.
		this.invalidate();
		this.requestRender(this.previousWidth !== 0);
	}

	private consumeTerminalResponse(data: string, query: TerminalQuery): string {
		if (this[query] === undefined) return data;
		const cellSize = query === "cellSizeQueryTimer";
		const response = stripTerminalProtocolRange(data, cellSize ? /\x1b\[6;(\d+);(\d+)t/ : /\x1b\[(\d+);(\d+)R/);
		if (!response.match) return data;
		this.clearTerminalQuery(query);

		const column = parseInt(response.match[2], 10);
		if (cellSize) {
			const heightPx = parseInt(response.match[1], 10);
			if (heightPx > 0 && column > 0) {
				setCellDimensions({ widthPx: column, heightPx });
				this.invalidate();
				this.requestRender();
			}
		} else {
			// The cursor starts in column one before the probe character.
			this.applyAmbiguousWidthMode(column - 1 >= 2);
		}
		return response.data;
	}

	stop(): void {
		this.stopped = true;
		if (this.terminal.inputOnly) {
			this.terminal.stop();
			return;
		}
		this.clearTerminalQuery("cellSizeQueryTimer");
		this.clearTerminalQuery("ambiguousWidthProbeTimer");
		this.renderRequested = false;
		this.pendingFullRedraw = false;
		if (this.renderTimer) {
			clearTimeout(this.renderTimer);
			this.renderTimer = undefined;
		}
		// Move cursor to the end of the content to prevent overwriting/artifacts on exit
		if (this.previousLines.length > 0) {
			if (!this.terminal.alternateScreen) this.lineCache.preserveKittyImages(this.previousLines.length);
			// Replace the software-inverted cursor cell before restoring the hardware cursor.
			this.terminal.write(" ");
			const targetRow = this.previousLines.length; // Line after the last content
			const move = verticalCursorMove(targetRow - this.hardwareCursorRow);
			if (move) this.terminal.write(move);
			this.terminal.write("\r\n");
		}

		this.terminal.showCursor();
		this.terminal.stop();
	}

	getFocusedComponent(): Component | null {
		return this.focusedComponent;
	}

	/** Paste into the focused component when it accepts clipboard text. */
	pasteText(text: string): boolean {
		const focused = this.focusedComponent;
		if (!focused || typeof focused.pasteText !== "function") return false;
		focused.pasteText(text);
		this.requestRender();
		return true;
	}

	requestRender(force = false): void {
		if (force) {
			this.requestFullRender();
			return;
		}
		this._renderRequestRevision++;
		this.requestPresentationRender();
	}

	/** Changes even when multiple application update requests share one terminal frame. */
	get renderRequestRevision(): number {
		return this._renderRequestRevision;
	}

	/** Paints local UI state or a published view without requesting another application read. */
	requestPresentationRender(): void {
		if (this.renderRequested || this.terminal.inputOnly) return;
		this.renderRequested = true;
		process.nextTick(() => this.scheduleRender());
	}

	private requestFullRender(): void {
		if (this.terminal.inputOnly) return;
		this._renderRequestRevision++;
		// Keep the last painted positions until the repaint can replace our rows in place.
		this.pendingFullRedraw = true;
		if (this.renderTimer) {
			clearTimeout(this.renderTimer);
			this.renderTimer = undefined;
		}
		this.renderRequested = true;
		process.nextTick(() => {
			if (this.stopped || !this.renderRequested) {
				return;
			}
			this.renderRequested = false;
			this.lastRenderAt = performance.now();
			this.doRender();
		});
	}

	private scheduleRender(): void {
		if (this.stopped || this.renderTimer || !this.renderRequested) {
			return;
		}
		const elapsed = performance.now() - this.lastRenderAt;
		const delay = Math.max(0, TUI.MIN_RENDER_INTERVAL_MS - elapsed);
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			if (this.stopped || !this.renderRequested) {
				return;
			}
			this.renderRequested = false;
			this.lastRenderAt = performance.now();
			this.doRender();
			if (this.renderRequested) {
				this.scheduleRender();
			}
		}, delay);
	}

	private handleInput(data: string): void {
		// Terminal query responses are private protocol traffic. Remove them before
		// public listeners while preserving any unrelated bytes batched alongside them.
		if (data.length > 0) {
			data = this.consumeTerminalResponse(data, "cellSizeQueryTimer");
			data = this.consumeTerminalResponse(data, "ambiguousWidthProbeTimer");
			if (!data) return;
		}

		if (this.inputListeners.size > 0) {
			let current = data;
			for (const listener of [...this.inputListeners]) {
				const result = listener(current);
				if (result?.consume) {
					return;
				}
				if (result?.data !== undefined) {
					current = result.data;
				}
			}
			if (current.length === 0) {
				return;
			}
			data = current;
		}

		// Global debug key handler (Shift+Ctrl+D)
		if (matchesKey(data, "shift+ctrl+d") && this.onDebug) {
			this.onDebug();
			return;
		}

		// If focused component is an overlay, verify it's still visible
		// (visibility can change due to terminal resize or visible() callback)
		const focusedOverlay = this.overlayStack.find((o) => o.component === this.focusedComponent);
		if (focusedOverlay && !this.isOverlayVisible(focusedOverlay)) {
			// Focused overlay is no longer visible, redirect to topmost visible overlay
			const topVisible = this.getTopmostVisibleOverlay();
			if (topVisible) {
				this.setFocus(topVisible.component);
			} else {
				this.setFocusInternal(focusedOverlay.preFocus, "preserve");
			}
		}

		const focusIsOverlay = this.overlayStack.some((o) => o.component === this.focusedComponent);
		if (!focusIsOverlay) {
			const restoreState = this.getVisibleOverlayFocusRestore();
			if (restoreState.status === "eligible") {
				this.setFocus(restoreState.overlay.component);
			} else if (restoreState.status === "blocked" && restoreState.blockedBy !== this.focusedComponent) {
				if (restoreState.resume.status === "restore-overlay") {
					this.setFocus(restoreState.overlay.component);
				} else {
					this.clearOverlayFocusRestore();
					this.setFocus(restoreState.resume.target);
				}
			}
		}

		// Pass input to focused component (including Ctrl+C)
		// The focused component can decide how to handle Ctrl+C
		if (this.focusedComponent?.handleInput) {
			// Filter out key release events unless component opts in
			if (isKeyRelease(data) && !this.focusedComponent.wantsKeyRelease) {
				return;
			}
			this.focusedComponent.handleInput(data);
			this.requestPresentationRender();
		}
	}

	/**
	 * Resolve overlay layout from options.
	 * Returns { width, row, col, maxHeight } for rendering.
	 */
	private resolveOverlayLayout(
		options: OverlayOptions | undefined,
		overlayHeight: number,
		termWidth: number,
		termHeight: number,
	): { width: number; row: number; col: number; maxHeight: number; marginBottom: number } {
		const opt = options ?? {};

		// Parse margin (clamp to non-negative)
		const margin =
			typeof opt.margin === "number"
				? { top: opt.margin, right: opt.margin, bottom: opt.margin, left: opt.margin }
				: (opt.margin ?? {});
		const marginTop = Math.max(0, margin.top ?? 0);
		const marginRight = Math.max(0, margin.right ?? 0);
		const marginBottom = Math.max(0, margin.bottom ?? 0);
		const marginLeft = Math.max(0, margin.left ?? 0);

		// Available space after margins
		const availWidth = Math.max(1, termWidth - marginLeft - marginRight);
		const availHeight = Math.max(1, termHeight - marginTop - marginBottom);

		// === Resolve width ===
		let width = parseSizeValue(opt.width, termWidth) ?? Math.min(80, availWidth);
		// Apply minWidth
		if (opt.minWidth !== undefined) {
			width = Math.max(width, opt.minWidth);
		}
		// Clamp to available space
		width = Math.max(1, Math.min(width, availWidth));

		// Margins constrain the picker's choice count even without an explicit height limit.
		const maxHeight = Math.max(1, Math.min(parseSizeValue(opt.maxHeight, termHeight) ?? availHeight, availHeight));
		const effectiveHeight = Math.min(overlayHeight, maxHeight);

		let row = this.resolveOverlayPosition(opt, "row", effectiveHeight, availHeight, marginTop);
		let col = this.resolveOverlayPosition(opt, "col", width, availWidth, marginLeft);

		// Apply offsets
		if (opt.offsetY !== undefined) row += opt.offsetY;
		if (opt.offsetX !== undefined) col += opt.offsetX;

		// Clamp to terminal bounds (respecting margins)
		row = Math.max(marginTop, Math.min(row, termHeight - marginBottom - effectiveHeight));
		col = Math.max(marginLeft, Math.min(col, termWidth - marginRight - width));

		return { width, row, col, maxHeight, marginBottom };
	}

	private resolveOverlayPosition(
		options: OverlayOptions,
		axis: "row" | "col",
		size: number,
		available: number,
		margin: number,
	): number {
		const value = options[axis];
		if (value !== undefined) {
			if (typeof value !== "string") return value;
			const percent = parsePercentage(value);
			if (percent !== undefined) return margin + Math.floor(Math.max(0, available - size) * (percent / 100));
		}
		// A malformed percentage falls back to center even with an explicit anchor.
		const anchor = value === undefined ? (options.anchor ?? "center") : "center";
		return axis === "row"
			? this.resolveAnchorRow(anchor, size, available, margin)
			: this.resolveAnchorCol(anchor, size, available, margin);
	}

	private resolveAnchorRow(anchor: OverlayAnchor, height: number, availHeight: number, marginTop: number): number {
		switch (anchor) {
			case "top-left":
			case "top-center":
			case "top-right":
				return marginTop;
			case "bottom-left":
			case "bottom-center":
			case "bottom-right":
				return marginTop + availHeight - height;
			case "left-center":
			case "center":
			case "right-center":
				return marginTop + Math.floor((availHeight - height) / 2);
		}
	}

	private resolveAnchorCol(anchor: OverlayAnchor, width: number, availWidth: number, marginLeft: number): number {
		switch (anchor) {
			case "top-left":
			case "left-center":
			case "bottom-left":
				return marginLeft;
			case "top-right":
			case "right-center":
			case "bottom-right":
				return marginLeft + availWidth - width;
			case "top-center":
			case "center":
			case "bottom-center":
				return marginLeft + Math.floor((availWidth - width) / 2);
		}
	}

	/** Composite all overlays into content lines (sorted by focusOrder, higher = on top). */
	private compositeOverlays(lines: string[], termWidth: number, termHeight: number): string[] {
		if (this.overlayStack.length === 0) return lines;
		const result = [...lines];
		copyTrustedImageRows(lines, result);

		// Pre-render all visible overlays and calculate positions
		const rendered: { overlayLines: string[]; row: number; col: number; w: number }[] = [];
		let minLinesNeeded = result.length;

		const visibleEntries = this.overlayStack.filter((e) => this.isOverlayVisible(e));
		visibleEntries.sort((a, b) => a.focusOrder - b.focusOrder);
		for (const entry of visibleEntries) {
			const { component, options } = entry;

			const { width, maxHeight } = this.resolveOverlayLayout(options, 0, termWidth, termHeight);
			const content = fitDialog(component, component.render(width), width, maxHeight);
			let overlayLines = sliceOverlayRowsPreservingImageMeta(content, maxHeight);
			let { row, col, marginBottom } = this.resolveOverlayLayout(
				options,
				overlayLines.length,
				termWidth,
				termHeight,
			);
			const topCrop = Math.max(0, -row);
			row = Math.max(0, row);
			overlayLines = sliceOverlayRowsPreservingImageMeta(
				overlayLines,
				Math.max(0, termHeight - marginBottom - row),
				topCrop,
			);
			rendered.push({ overlayLines, row, col, w: width });
			minLinesNeeded = Math.max(minLinesNeeded, row + overlayLines.length);
		}

		// Pad to at least terminal height so overlays have screen-relative positions.
		const workingHeight = Math.max(result.length, termHeight, minLinesNeeded);
		while (result.length < workingHeight) result.push("");

		const viewportStart = Math.max(0, workingHeight - termHeight);
		compositeOverlayLayers(result, rendered, viewportStart, termWidth, (base, rowText, col, w) => {
			const sanitized = normalizeTerminalOutput(rowText, { preserveCursorMarker: true });
			const truncated = visibleWidth(sanitized) > w ? sliceByColumn(sanitized, 0, w, true) : sanitized;
			return this.compositeLineAt(base, truncated, col, w, termWidth);
		});

		return result;
	}

	private static readonly SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";

	/** Splice overlay content into a base line at a specific column. Single-pass optimized. */
	private compositeLineAt(
		baseLine: string,
		overlayLine: string,
		startCol: number,
		overlayWidth: number,
		totalWidth: number,
	): string {
		// Single pass through baseLine extracts both before and after segments
		const afterStart = startCol + overlayWidth;
		const base = extractSegments(baseLine, startCol, afterStart, totalWidth - afterStart, true);

		// Extract overlay with width tracking (strict=true to exclude wide chars at boundary)
		const overlay = sliceWithWidth(overlayLine, 0, overlayWidth, true);

		// Pad segments to target widths
		const beforePad = Math.max(0, startCol - base.beforeWidth);
		const overlayPad = Math.max(0, overlayWidth - overlay.width);
		const actualBeforeWidth = Math.max(startCol, base.beforeWidth);
		const actualOverlayWidth = Math.max(overlayWidth, overlay.width);
		const afterTarget = Math.max(0, totalWidth - actualBeforeWidth - actualOverlayWidth);
		const afterPad = Math.max(0, afterTarget - base.afterWidth);

		// Compose result
		const r = TUI.SEGMENT_RESET;
		const result =
			base.before +
			" ".repeat(beforePad) +
			r +
			overlay.text +
			" ".repeat(overlayPad) +
			r +
			base.after +
			" ".repeat(afterPad);

		// CRITICAL: Always verify and truncate to terminal width.
		// This is the final safeguard against width overflow which would crash the TUI.
		// Width tracking can drift from actual visible width due to:
		// - Complex ANSI/OSC sequences (hyperlinks, colors)
		// - Wide characters at segment boundaries
		// - Edge cases in segment extraction
		const resultWidth = visibleWidth(result);
		if (resultWidth <= totalWidth) {
			return result;
		}
		// Truncate with strict=true to ensure we don't exceed totalWidth
		return sliceByColumn(result, 0, totalWidth, true);
	}

	/** Find the cursor marker in rendered lines and calculate its position. */
	private findCursorMarker(lines: string[], height: number): CursorMarkerPosition | null {
		// Only scan the bottom `height` lines (visible viewport)
		const viewportTop = Math.max(0, lines.length - height);
		for (let row = lines.length - 1; row >= viewportTop; row--) {
			const line = lines[row];
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				// Calculate visual column (width of text before marker)
				const col = visibleWidth(line.slice(0, markerIndex));
				return { row, col, markerIndex };
			}
		}
		return null;
	}

	private doRender(): void {
		if (this.stopped || this.terminal.inputOnly) return;
		this.syncMouseSuspension();
		const force = this.pendingFullRedraw;
		this.pendingFullRedraw = false;
		const width = this.terminal.columns;
		const height = this.terminal.rows;
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		let prevViewportTop = this.previousViewportTop;
		let viewportTop = prevViewportTop;
		let hardwareCursorRow = this.hardwareCursorRow;
		const computeLineDiff = (targetRow: number): number => {
			const currentScreenRow = hardwareCursorRow - prevViewportTop;
			const targetScreenRow = targetRow - viewportTop;
			return targetScreenRow - currentScreenRow;
		};

		const hasOverlay = this.overlayStack.length > 0;
		const single = this.children.length === 1 ? this.children[0] : undefined;
		const content = fitDialog(single, this.render(width), width, height);
		let newLines = this.lineCache.normalizeRows(content, hasOverlay);

		// Composite overlays into the rendered lines (before differential compare)
		if (hasOverlay) {
			newLines = this.compositeOverlays(newLines, width, height);
		}
		// The alternate screen has no scrollback. Never scroll a tall dialog through it to reach its tail.
		if (this.terminal.alternateScreen && newLines.length > height) {
			newLines = sliceOverlayRowsPreservingImageMeta(newLines, height, newLines.length - height);
		}

		// Find the cursor marker before applying line resets (marker must be found first).
		// `newLines` may be a Container render cache reused across ticks, so neither step
		// mutates it in place - see findCursorMarker/applyLineResets.
		const cursorPos = this.findCursorMarker(newLines, height);

		newLines = this.lineCache.applyLineResets(
			newLines,
			this.previousLines,
			cursorPos?.row ?? -1,
			cursorPos?.markerIndex ?? -1,
			TUI.SEGMENT_RESET,
			hasOverlay,
		);

		const lastRow = Math.max(0, newLines.length - 1);
		const commitRows = (startRow: number): void => {
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.previousLines = newLines;
			if (this.lineCache.rowWidths.length > newLines.length) this.lineCache.rowWidths.length = newLines.length;
			this.lineCache.commitKittyImageIds(newLines, startRow);
			this.previousWidth = width;
			this.previousHeight = height;
		};

		const writeFrame = (buffer: string, startRow: number, finalRow: number, top: number, full = false): void => {
			this.terminal.write(buffer);
			// Track the end of the content separately from the actual terminal cursor.
			this.cursorRow = lastRow;
			this.hardwareCursorRow = finalRow;
			this.maxLinesRendered = full ? newLines.length : Math.max(this.maxLinesRendered, newLines.length);
			this.previousViewportTop = top;
			commitRows(startRow);
		};

		// First inline paint can create scrollback. Reflow and forced paints replace only the visible frame.
		const fullRender = (): void => {
			this.fullRedrawCount += 1;
			const repaint = this.previousWidth !== 0;
			const top = Math.max(0, newLines.length - height);
			const start = repaint ? top : 0;
			const visible = sliceOverlayRowsPreservingImageMeta(newLines, undefined, start);
			const rowWidths = this.lineCache.rowWidths;
			const reflow =
				!this.terminal.alternateScreen &&
				width < this.previousWidth &&
				this.previousLines.length > 0 &&
				rowWidths.slice(prevViewportTop).some((cells) => cells < 0 || cells > width);
			const previousCount = reflow ? 0 : Math.min(height, this.previousLines.length);
			let buffer = "\x1b[?2026h"; // Begin synchronized output
			if (reflow) {
				// A rewrapped inline frame has no reliable origin. Preserve it above the new bounded tail.
				this.lineCache.preserveKittyImages(this.previousLines.length);
				buffer += `${verticalCursorMove(height)}\r\n`;
			} else if (repaint) {
				const oldTop = this.previousLines.length - previousCount;
				const first = Math.max(prevViewportTop, oldTop);
				if (previousCount)
					buffer += this.lineCache.kittyRepaint(first, this.previousLines.length - 1, first).cleanup;
				const up = Math.max(0, hardwareCursorRow - oldTop);
				buffer += this.terminal.alternateScreen ? "\x1b[H" : `\r${verticalCursorMove(-up)}`;
			}
			// Reflow invalidates old cell widths. Clear the tail only after writing each replacement row.
			rowWidths.length = newLines.length;
			const visibleWidths = start ? [] : rowWidths;
			buffer += paintChangedTerminalRows(
				[],
				visible,
				0,
				visible.length - 1,
				width,
				false,
				repaint ? Array<number>(visible.length).fill(width) : undefined,
				visibleWidths,
			);
			if (start) {
				for (let i = 0; i < visibleWidths.length; i++) rowWidths[start + i] = visibleWidths[i]!;
			}
			buffer += eraseVacatedRows(previousCount, visible.length);
			buffer += "\x1b[?2026l"; // End synchronized output
			writeFrame(buffer, 0, lastRow, top, true);
		};

		const logRedraw = (reason: string): void => {
			if (this.redrawCapture?.acceptsEntry) {
				this.redrawCapture.write(
					`[${new Date().toISOString()}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${newLines.length}, height=${height})\n`,
				);
			}
		};

		if (force || this.previousLines.length === 0) {
			logRedraw(force ? "forced repaint" : "first render");
			fullRender();
			return;
		}

		// Width changes always need a full re-render because wrapping changes.
		if (widthChanged) {
			logRedraw(`terminal width changed (${this.previousWidth} -> ${width})`);
			fullRender();
			return;
		}

		// Even a software keyboard resize only repaints the new viewport, never the saved history.
		if (heightChanged) {
			logRedraw(`terminal height changed (${this.previousHeight} -> ${height})`);
			fullRender();
			return;
		}

		// A shrinking buffer may expose rows that were above the last visible frame.
		if (newLines.length < this.previousLines.length && prevViewportTop > 0) {
			logRedraw("viewport moved up");
			fullRender();
			return;
		}
		if (this.clearOnShrink && newLines.length < this.maxLinesRendered && this.overlayStack.length === 0) {
			logRedraw(`clearOnShrink (maxLinesRendered=${this.maxLinesRendered})`);
			fullRender();
			return;
		}

		const [firstChanged, changedThrough] = changedTerminalRows(this.previousLines, newLines);
		const appendedLines = newLines.length > this.previousLines.length;
		const appendStart = appendedLines && firstChanged === this.previousLines.length && firstChanged > 0;

		// No changes - but still need to update hardware cursor position if it moved
		if (firstChanged === -1) {
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.previousViewportTop = prevViewportTop;
			this.previousHeight = height;
			return;
		}

		// Differential rendering can only touch what was actually visible.
		// If the first changed line is above the previous viewport, we need a full redraw.
		if (firstChanged < prevViewportTop) {
			logRedraw(`firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`);
			fullRender();
			return;
		}

		// Build the update as one synchronized write, including removed rows.
		const images = this.lineCache.kittyRepaint(firstChanged, changedThrough, prevViewportTop);
		let buffer = `\x1b[?2026h${images.cleanup}`;
		const prevViewportBottom = prevViewportTop + height - 1;
		const deletedOnly = firstChanged >= newLines.length;
		const moveTargetRow = deletedOnly ? lastRow : appendStart ? firstChanged - 1 : firstChanged;
		if (moveTargetRow > prevViewportBottom) {
			const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
			const moveToBottom = height - 1 - currentScreenRow;
			if (moveToBottom > 0) {
				buffer += `\x1b[${moveToBottom}B`;
			}
			const scroll = moveTargetRow - prevViewportBottom;
			buffer += "\r\n".repeat(scroll);
			prevViewportTop += scroll;
			viewportTop += scroll;
			hardwareCursorRow = moveTargetRow;
		}

		// Move cursor to first changed line (use hardwareCursorRow for actual position)
		const lineDiff = computeLineDiff(moveTargetRow);
		buffer += verticalCursorMove(lineDiff);

		buffer += appendStart ? "\r\n" : "\r"; // Move to column 0

		const renderEnd = Math.min(images.through, lastRow);
		if (!deletedOnly) {
			buffer += this.lineCache.paintChangedRows(
				this.previousLines,
				newLines,
				firstChanged,
				renderEnd,
				width,
				renderEnd <= prevViewportBottom,
			);
		}

		let finalCursorRow = renderEnd;
		if (this.previousLines.length > newLines.length) {
			buffer += verticalCursorMove(lastRow - renderEnd);
			buffer += eraseVacatedRows(this.previousLines.length, newLines.length);
			finalCursorRow = lastRow;
		}

		buffer += "\x1b[?2026l"; // End synchronized output

		if (this.frameCapture?.acceptsEntry) {
			this.frameCapture.write(
				`${JSON.stringify({
					at: new Date().toISOString(),
					pid: process.pid,
					firstChanged,
					viewportTop,
					cursorRow: this.cursorRow,
					height,
					lineDiff,
					hardwareCursorRow,
					renderEnd,
					finalCursorRow,
					cursorPos,
					newLineCount: newLines.length,
					previousLineCount: this.previousLines.length,
					newRows: frameRowSample(newLines),
					previousRows: frameRowSample(this.previousLines),
					outputPrefix: buffer.slice(0, 8192),
				})}\n`,
			);
		}

		writeFrame(buffer, firstChanged, finalCursorRow, Math.max(prevViewportTop, finalCursorRow - height + 1));
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
		if (!cursorPos || totalLines <= 0) {
			this.terminal.hideCursor();
			return;
		}

		// Clamp cursor position to valid range
		const targetRow = Math.max(0, Math.min(cursorPos.row, totalLines - 1));
		const targetCol = Math.max(0, cursorPos.col);

		// Move cursor from current position to target
		const move = verticalCursorMove(targetRow - this.hardwareCursorRow);
		this.terminal.write(`${move}\x1b[${targetCol + 1}G`);
		this.hardwareCursorRow = targetRow;
		if (this.showHardwareCursor) {
			this.terminal.showCursor();
		} else {
			this.terminal.hideCursor();
		}
	}
}
