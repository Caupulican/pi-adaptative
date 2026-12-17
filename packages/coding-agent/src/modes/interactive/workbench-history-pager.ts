/** Keeps enough projected rows to cross a saved-history boundary without dropping the reading window. */
import { type Component, Container } from "@caupulican/pi-tui";
import type { SessionManager } from "../../kernel/node.ts";
import type { SessionHistoryPage, SessionHistoryPageOptions } from "../../kernel/session/session-history-page.ts";

interface Position {
	start: string;
	stopBefore?: string;
}

interface Page {
	position: Position;
	older: string | null;
	container: Container;
}

interface HistoryBranch {
	readonly session: HistorySession;
	assertCurrent(): void;
}

type PageEdge = { readonly branch: HistoryBranch } & (
	| { readonly direction: -1; readonly adjacent?: Position; readonly start: string }
	| { readonly direction: 1; readonly adjacent: Position; readonly liveOlder: string | null }
);

interface PageRequest {
	readonly kind: "loading";
	readonly edge: PageEdge;
	readonly controller: AbortController;
	residual: number;
	readonly seekStart: boolean;
}

type PageRead =
	| { readonly kind: "idle" }
	| {
			readonly kind: "prefetch";
			readonly edge: PageEdge;
			readonly controller: AbortController;
			readonly page: Promise<SessionHistoryPage | undefined>;
	  }
	| PageRequest
	| { readonly kind: "failed" | "exhausted"; readonly edge: PageEdge };

function sameEdge(a: PageEdge, b: PageEdge): boolean {
	if (a.branch !== b.branch || a.adjacent !== b.adjacent) return false;
	return a.direction === -1
		? b.direction === -1 && a.start === b.start
		: b.direction === 1 && a.liveOlder === b.liveOlder;
}

const MAX_SEAMS = 128;
const PAGES_PER_TICK = 8;

type HistorySession = Pick<SessionManager, "captureBranchContext" | "readHistoryPage">;

export interface HistoryViewport {
	readonly pageHeight: number;
	readonly following: boolean;
	pageRows(segment: Container, limit: number): number;
	scroll(delta: number): void;
	retainedComponents(container: Container): Iterable<Component>;
	isReading?(container: Container): boolean;
}

interface WorkbenchHistoryPort {
	root: Container;
	isRootActive(): boolean;
	session(): HistorySession;
	render(page: SessionHistoryPage): Container;
	conversation(): HistoryViewport | undefined;
	repaint(): void;
	report(error: unknown): void;
}

export class WorkbenchHistoryPager {
	private readonly port: WorkbenchHistoryPort;
	private pages: readonly Page[] = [];
	private readonly newer = new Map<string, Position>();
	private bound?: HistoryBranch;
	private liveOlder: string | null = null;
	private liveVisible = true;
	private readState: PageRead = { kind: "idle" };
	private consecutiveReads = 0;
	private refresh?: () => void;
	private transcript?: WorkbenchHistoryPager;
	private onDispose?: () => void;
	private mounted: readonly Container[];

	constructor(port: WorkbenchHistoryPort) {
		this.port = port;
		this.mounted = [port.root];
	}

	reset(older: string | null = null): void {
		const session = this.port.session();
		this.bound = { session, assertCurrent: session.captureBranchContext() };
		this.liveOlder = older;
		this.refresh = undefined;
		this.transcript?.reset(older);
		this.close();
	}

	private close(): void {
		this.resetRead();
		this.newer.clear();
		this.mount([], true);
	}

	/** Re-apply a compaction only once the operator has finished reading this branch. */
	deferRefresh(refresh: () => void): boolean {
		if (!this.hasCurrentBranch() || (!this.transcript && !this.port.conversation()?.isReading?.(this.port.root)))
			return false;
		this.refresh = refresh;
		return true;
	}

	private resumeRefresh(): void {
		const refresh = this.refresh;
		if (!refresh || this.deferRefresh(refresh)) return;
		this.refresh = undefined;
		if (this.hasCurrentBranch()) refresh();
	}

	/** Prefix eviction changes the seam between the saved pages and the live transcript. */
	setLiveBoundary(older: string, evicted: readonly Component[]): boolean {
		if (!this.hasCurrentBranch()) return false;
		if (this.liveOlder === older) return true;
		const previous = this.liveOlder;
		this.liveOlder = older;
		this.transcript?.setLiveBoundary(older, evicted);
		if (!this.liveVisible) {
			// A newer read reconstructs the path from the live boundary. Restart it at the new one.
			const active = this.readState;
			if (active.kind === "loading" && active.edge.direction === 1) {
				this.cancel();
				this.start(1, active.residual);
			}
			return true;
		}
		this.cancel();
		const reading = new Set(this.port.conversation()?.retainedComponents(this.port.root));
		const newest = this.pages.at(-1);
		if (evicted.some((component) => reading.has(component))) {
			const container = new Container();
			for (const component of evicted) container.addChild(component);
			const position = { start: older, stopBefore: previous ?? undefined };
			if (newest?.position.start === previous) this.remember(newest.position.start, position);
			const page = { position, older: previous, container };
			this.mount([...this.pages, page], true);
		} else if (newest) {
			const inArchive = this.pages.some((page) => page.container.children.some((child) => reading.has(child)));
			const inLive = this.port.root.children.some((component) => reading.has(component));
			this.mount(inArchive ? this.pages : [], !inArchive || inLive);
		}
		return true;
	}

	segments(): readonly Container[] {
		return this.mounted;
	}

	get loading(): boolean {
		return this.readState.kind === "loading" && this.port.isRootActive() && this.hasCurrentBranch();
	}

	showHeader(): boolean {
		return this.liveOlder === null && this.pages.length === 0;
	}

	*visibleArchive(): Iterable<Container> {
		for (const page of this.pages) yield page.container;
		if (this.transcript) yield* this.transcript.visibleArchive();
	}

	/** Expanded actions and conversation prose project different pages from the same branch. */
	openTranscript(viewport: HistoryViewport): WorkbenchHistoryPager | undefined {
		if (!this.port.isRootActive() || !this.hasCurrentBranch()) return undefined;
		this.transcript?.dispose();
		const cursor = new WorkbenchHistoryPager({ ...this.port, conversation: () => viewport });
		cursor.reset(this.liveOlder);
		this.transcript = cursor;
		cursor.onDispose = () => {
			this.transcript = undefined;
			this.resumeRefresh();
		};
		return cursor;
	}

	dispose(): void {
		this.refresh = undefined;
		this.transcript?.dispose();
		this.close();
		this.bound = undefined;
		this.onDispose?.();
		this.onDispose = undefined;
	}

	follow(): void {
		if (!this.port.isRootActive()) return;
		this.cancel();
		if (this.liveVisible) this.keepTail();
		else this.close();
		this.resumeRefresh();
	}

	private keepTail(): void {
		const view = this.port.conversation();
		if (!view || !this.pages.length) return;
		let need = view.pageHeight - view.pageRows(this.port.root, view.pageHeight);
		let index = this.pages.length;
		while (need > 0 && index > 0) need -= view.pageRows(this.pages[--index]!.container, need);
		this.mount(this.pages.slice(index), true);
	}

	private hasCurrentBranch(): boolean {
		if (this.bound?.session !== this.port.session()) return false;
		try {
			this.bound.assertCurrent();
			return true;
		} catch {
			return false;
		}
	}

	private async read(
		branch: HistoryBranch,
		start: string,
		options: SessionHistoryPageOptions,
	): Promise<SessionHistoryPage> {
		// A branch held in memory can resolve every page in microtasks. Let wheel reversals and Escape run.
		if (++this.consecutiveReads > PAGES_PER_TICK) {
			this.consecutiveReads = 1;
			await new Promise<void>((resolve) => setImmediate(resolve));
			options.signal?.throwIfAborted();
		}
		branch.assertCurrent();
		return branch.session.readHistoryPage(start, options);
	}

	private resetRead(): void {
		const previous = this.readState;
		this.readState = { kind: "idle" };
		if (previous.kind === "loading" || previous.kind === "prefetch") previous.controller.abort();
	}

	cancel(): void {
		if (this.readState.kind === "loading" || this.readState.kind === "prefetch") this.resetRead();
	}

	projectionChanged(): void {
		this.resetRead();
		this.transcript?.projectionChanged();
		// A previously invisible page between two mounted segments can now contain readable rows.
		// Keep the anchor itself and let normal paging project the intervening records again.
		const skipped = this.pages.some((page, index) => {
			const next = this.pages[index + 1];
			return next ? next.older !== page.position.start : this.liveVisible && this.liveOlder !== page.position.start;
		});
		if (!skipped) return;
		const reading = new Set(this.port.conversation()?.retainedComponents(this.port.root));
		const anchor = this.pages.find((page) => page.container.children.some((child) => reading.has(child)));
		this.mount(anchor ? [anchor] : [], !anchor);
	}

	scrolling(delta: number): void {
		const active = this.readState;
		if (
			(active.kind === "loading" && active.seekStart) ||
			((active.kind === "loading" || active.kind === "prefetch") && Math.sign(delta) !== active.edge.direction)
		)
			this.cancel();
	}

	prepareOlder(): void {
		const state = this.readState;
		if (state.kind === "loading") return;
		const edge = this.edge(-1);
		if (edge?.direction !== -1 || (state.kind !== "idle" && sameEdge(state.edge, edge))) return;
		this.cancel();
		const controller = new AbortController();
		const page = this.read(edge.branch, edge.start, { signal: controller.signal }).catch(() => undefined);
		this.readState = { kind: "prefetch", edge, controller, page };
	}

	move(direction: -1 | 1, residual: number): boolean {
		if (direction > 0 && residual === 0) return this.edge(1) !== undefined;
		return this.start(direction, residual);
	}

	private edge(direction: -1 | 1): PageEdge | undefined {
		const branch = this.bound;
		if (!branch || !this.port.isRootActive() || !this.hasCurrentBranch()) return undefined;
		if (direction === 1) {
			const adjacent = this.pages.at(-1)?.position;
			return !this.liveVisible && adjacent ? { branch, direction, adjacent, liveOlder: this.liveOlder } : undefined;
		}
		const first = this.pages[0];
		const start = first ? first.older : this.liveOlder;
		return start === null ? undefined : { branch, direction, adjacent: first?.position, start };
	}

	fillNewer(): boolean {
		return this.start(1, 0);
	}

	top(): void {
		this.cancel();
		this.start(-1, 0, true);
	}

	private start(direction: -1 | 1, residual: number, seekStart = false): boolean {
		const edge = this.edge(direction);
		if (!edge) return false;
		const state = this.readState;
		const same = state.kind !== "idle" && sameEdge(state.edge, edge);
		if (state.kind === "loading") {
			if (!residual && !seekStart) return true;
			if (same && !state.seekStart && !seekStart) {
				state.residual = direction * Math.min(2048, Math.abs(state.residual + residual));
				return true;
			}
		}
		// An automatic fill can retry only after the boundary changes or the reader explicitly travels.
		if (same && state.kind === "exhausted") return false;
		if (same && state.kind === "failed" && !residual && !seekStart) return true;
		const warm = same && !seekStart && state.kind === "prefetch" ? state : undefined;
		if (!warm) this.cancel();
		const request: PageRequest = {
			kind: "loading",
			edge,
			residual,
			controller: warm?.controller ?? new AbortController(),
			seekStart,
		};
		this.readState = request;
		void this.load(request, warm?.page);
		return true;
	}

	private owns(request: PageRequest): boolean {
		if (this.readState !== request) return false;
		const edge = this.edge(request.edge.direction);
		return edge !== undefined && sameEdge(request.edge, edge);
	}

	/** Retain the old edge until an entire viewport of its rows is covered, plus the incoming page. */
	private extend(request: PageRequest, next: Page | undefined, view: HistoryViewport): boolean {
		const { direction } = request.edge;
		let need = Math.max(1, view.pageHeight);
		let kept = 0;
		const pages = this.pages;
		while (need > 0 && kept < pages.length) {
			const page = pages.at(direction < 0 ? kept : -1 - kept)!;
			need -= view.pageRows(page.container, need);
			kept++;
		}
		if (!this.owns(request)) return false;
		if (direction < 0 && next) this.mount([next, ...pages.slice(0, kept)], this.liveVisible && need > 0);
		else {
			const previous = pages.slice(pages.length - kept);
			this.mount(next ? [...previous, next] : previous, !next);
		}
		return true;
	}

	private async load(request: PageRequest, warm?: Promise<SessionHistoryPage | undefined>): Promise<void> {
		const { edge } = request;
		const signal = request.controller.signal;
		let resume: HistoryViewport | undefined;
		try {
			let position =
				edge.direction === 1
					? await this.nextNewer(edge.adjacent, request)
					: request.seekStart
						? await this.walkPositions(edge.start, request)
						: { start: edge.start };
			const view = this.port.conversation();
			if (!view || !this.owns(request)) return;
			let previous = edge.adjacent;
			let next: Page | undefined;
			while (position) {
				const prepared = warm ? await warm : undefined;
				if (warm && !this.owns(request)) return;
				warm = undefined;
				const result =
					prepared ?? (await this.read(edge.branch, position.start, { signal, stopBefore: position.stopBefore }));
				if (!this.owns(request)) return;
				const container = this.port.render(result);
				const visible = view.pageRows(container, 1);
				if (!this.owns(request)) return;
				if (edge.direction < 0 && !request.seekStart && previous) this.remember(position.start, previous);
				if (visible) {
					next = { position, older: result.older, container };
					break;
				}
				// Only the address of an invisible page survives the next read.
				previous = position;
				position =
					edge.direction < 0 && !request.seekStart
						? result.older
							? { start: result.older }
							: undefined
						: await this.nextNewer(position, request);
				if (!this.owns(request)) return;
			}
			if (!next && edge.direction < 0) {
				this.readState = { kind: "exhausted", edge };
			} else {
				if (request.seekStart && next) this.mount([next], false);
				else if (!this.extend(request, next, view)) return;
				this.readState = { kind: "idle" };
				resume = view;
			}
		} catch (error) {
			if (!this.owns(request)) return;
			const failure = { kind: "failed", edge } as const;
			this.readState = failure;
			this.port.report(error);
			if (this.readState !== failure) return;
		} finally {
			if (this.readState === request) this.readState = { kind: "idle" };
		}
		// A failed projection cannot roll back a mounted page or cancel a new read started by scroll.
		try {
			if (request.residual) resume?.scroll(request.residual);
			this.port.repaint();
		} catch (error) {
			if (this.bound === edge.branch && this.port.isRootActive() && this.hasCurrentBranch()) this.port.report(error);
		}
	}

	private remember(start: string, next: Position): void {
		if (this.newer.size >= MAX_SEAMS) this.newer.delete(this.newer.keys().next().value!);
		this.newer.set(start, next);
	}

	/** Walk addresses only. Home seeks the oldest page. Forward travel rebuilds the seam at stopBefore. */
	private async walkPositions(
		start: string,
		request: PageRequest,
		stopBefore?: string,
	): Promise<Position | undefined> {
		if (request.edge.direction === -1 && request.edge.adjacent) this.remember(start, request.edge.adjacent);
		for (;;) {
			const page = await this.read(request.edge.branch, start, {
				signal: request.controller.signal,
				stopBefore,
				positionsOnly: true,
			});
			if (!this.owns(request)) return undefined;
			if (page.older === null) {
				if (stopBefore !== undefined) throw new Error("The saved history no longer meets the live transcript.");
				return { start };
			}
			const newer = stopBefore === undefined ? { start } : { start, stopBefore: page.older };
			this.remember(page.older, newer);
			if (page.older === stopBefore) return newer;
			start = page.older;
		}
	}

	/** Reconstruct discarded addresses or a seam moved by live eviction without buffering a second branch. */
	private async nextNewer(position: Position, request: PageRequest): Promise<Position | undefined> {
		const known = this.newer.get(position.start);
		if (known) return known;
		const start = this.liveOlder;
		if (start === position.start || start === null) return undefined;
		return this.walkPositions(start, request, position.start);
	}

	private mount(pages: readonly Page[], liveVisible: boolean): void {
		this.pages = pages;
		this.liveVisible = liveVisible;
		const segments = pages.map((page) => page.container);
		if (liveVisible) segments.push(this.port.root);
		this.mounted = segments;
	}
}
