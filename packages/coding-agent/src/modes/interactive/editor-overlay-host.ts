import type { Component, Container } from "@caupulican/pi-tui";

export type SelectorFactory = (done: () => void) => {
	component: Component & { dispose?(): void };
	focus: Component;
	onSuperseded?: () => void;
};

/** The same selector can live in the editor or in a floating window. Only removal without done supersedes it. */
export function prepareSelector(create: SelectorFactory, close: () => void) {
	let settled = false;
	let mounted = false;
	const selector = create(() => {
		if (settled) return;
		settled = true;
		if (mounted) close();
	});
	const onUnmount = () => {
		const superseded = !settled;
		settled = true;
		try {
			selector.component.dispose?.();
		} catch {
			// A cleanup failure cannot prevent settlement.
		}
		if (superseded) selector.onSuperseded?.();
	};
	// Creation can finish synchronously, before there is a window to close.
	if (settled) {
		onUnmount();
		return undefined;
	}
	mounted = true;
	return { component: selector.component, focus: selector.focus, onUnmount };
}

/** Focus operation the host performs after mounting a component. */
export type EditorOverlayFocusMode = "set" | "restore";

/** How the host requests a render after swapping the mounted component. */
export type EditorOverlayRenderMode = "default" | "sync" | "none";

/** The subset of the TUI the host drives. */
export interface EditorOverlayUi {
	setFocus(component: Component | null): void;
	restoreFocus(component: Component | null): void;
	requestRender(force?: boolean): void;
}

export interface EditorOverlaySwapOptions {
	/** Component to focus after mounting. Defaults to the mounted component. */
	focus?: Component;
	/** Called exactly once when a later swap or explicit unmount replaces this component. */
	onUnmount?: () => void;
	/**
	 * Whether to `setFocus` the target (default) or `restoreFocus` it. The latter
	 * prefers the topmost visible overlay and is used when returning to the editor
	 * from a selector.
	 */
	focusMode?: EditorOverlayFocusMode;
	/**
	 * Render request issued after the swap:
	 * - `"default"` (default): `requestRender()`
	 * - `"sync"`: `requestRender(true)` — force an immediate paint
	 * - `"none"`: leave rendering to the caller
	 */
	render?: EditorOverlayRenderMode;
}

/**
 * Owns the single-slot editor container and performs the recurring
 * "clear → mount one component → focus a target → request a render" swap that
 * interactive mode uses to show overlays (selectors, dialogs, loaders) in place
 * of the editor and to restore the editor afterwards.
 *
 * A generation identifies the mounted content even if a later swap restores
 * the very same editor while a selector is loading.
 */
export class EditorOverlayHost {
	private readonly container: Container;
	private readonly ui: EditorOverlayUi;
	private revision = 0;

	/** Changes whenever the mounted editor content is replaced. */
	get generation(): number {
		return this.revision;
	}

	private mountedOnUnmount: (() => void) | undefined;

	constructor(container: Container, ui: EditorOverlayUi) {
		this.container = container;
		this.ui = ui;
	}

	private notifyMountedUnmount(): void {
		// Unmount callbacks may synchronously mount another overlay. Drain those nested generations
		// before the caller installs its replacement so no reentrant component is displaced silently.
		while (this.mountedOnUnmount) {
			const onUnmount = this.mountedOnUnmount;
			this.mountedOnUnmount = undefined;
			try {
				onUnmount();
			} catch {
				// A defective overlay cleanup must not strand the UI on the displaced component.
			}
		}
	}

	/**
	 * Replace whatever the editor container currently holds with `component`,
	 * focus a target, and (by default) request a render.
	 */
	swap(component: Component, options: EditorOverlaySwapOptions = {}): void {
		this.revision++;
		this.notifyMountedUnmount();
		this.container.clear();
		this.container.addChild(component);
		this.mountedOnUnmount = options.onUnmount;
		const target = options.focus ?? component;
		if (options.focusMode === "restore") {
			this.ui.restoreFocus(target);
		} else {
			this.ui.setFocus(target);
		}
		switch (options.render ?? "default") {
			case "default":
				this.ui.requestRender();
				break;
			case "sync":
				this.ui.requestRender(true);
				break;
			case "none":
				break;
		}
	}

	/** Mount a callback-driven selector and settle it if another overlay supersedes it. */
	showSelector(getRestoreComponent: () => Component, create: SelectorFactory): void {
		const mounted = prepareSelector(create, () => {
			this.swap(getRestoreComponent(), { focusMode: "restore", render: "none" });
		});
		if (mounted) this.swap(mounted.component, { focus: mounted.focus, onUnmount: mounted.onUnmount });
	}

	/** Settle and remove the currently mounted component without mounting a replacement. */
	unmount(): void {
		this.revision++;
		this.notifyMountedUnmount();
		this.container.clear();
	}
}
