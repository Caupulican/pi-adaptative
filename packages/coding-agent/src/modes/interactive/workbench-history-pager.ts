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

interface PageRequest {
	direction: -1 | 1;
	controller: AbortController;
	residual: number;
	seekStart?: boolean;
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
	private bound?: { session: HistorySession; assertCurrent(): void };
	private liveOlder: string | null = null;
	private liveVisible = true;
	private exhausted?: string;
	private failedFill?: -1 | 1;
	private consecutiveReads = 0;
	private refresh?: () => void;
	private transcript?: WorkbenchHistoryPager;
	private onDispose?: () => void;
	private request?: PageRequest;
	private prefetched?: { start: string; controller: AbortController; page: Promise<SessionHistoryPage | undefined> };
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
		this.cancel();
		this.newer.clear();
		this.exhausted = undefined;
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
		if (!this.liveVisible) return true;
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
		return this.request !== undefined && this.port.isRootActive();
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

	private async read(start: string, options: SessionHistoryPageOptions): Promise<SessionHistoryPage> {
		// A branch held in memory can resolve every page in microtasks. Let wheel reversals and Escape run.
		if (++this.consecutiveReads > PAGES_PER_TICK) {
			this.consecutiveReads = 1;
			await new Promise<void>((resolve) => setImmediate(resolve));
			options.signal?.throwIfAborted();
		}
		this.bound!.assertCurrent();
		return this.bound!.session.readHistoryPage(start, options);
	}

	cancel(): void {
		this.request?.controller.abort();
		this.request = undefined;
		this.prefetched?.controller.abort();
		this.prefetched = undefined;
	}

	projectionChanged(): void {
		this.cancel();
		this.exhausted = undefined;
		this.failedFill = undefined;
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
		if (this.request && (this.request.seekStart || Math.sign(delta) !== this.request.direction)) this.cancel();
	}

	prepareOlder(): void {
		if (this.request || this.failedFill === -1 || !this.port.isRootActive() || !this.hasCurrentBranch()) return;
		const boundary = this.pages[0];
		const start = boundary ? boundary.older : this.liveOlder;
		if (start === null || this.exhausted === start || this.prefetched?.start === start) return;
		this.prefetched?.controller.abort();
		const controller = new AbortController();
		const page = this.read(start, { signal: controller.signal }).catch(() => undefined);
		this.prefetched = { start, controller, page };
	}

	move(direction: -1 | 1, residual: number): boolean {
		if (direction > 0 && residual === 0) return this.hasNewer();
		return this.start(direction, residual);
	}

	private hasNewer(): boolean {
		return this.port.isRootActive() && this.hasCurrentBranch() && !this.liveVisible && this.pages.length > 0;
	}

	fillNewer(): boolean {
		if (!this.hasNewer()) return false;
		return this.request !== undefined || this.start(1, 0);
	}

	top(): void {
		this.cancel();
		this.start(-1, 0, true);
	}

	private start(direction: -1 | 1, residual: number, seekStart = false): boolean {
		if (!this.port.isRootActive() || !this.hasCurrentBranch()) return false;
		const boundary = direction < 0 ? this.pages[0] : this.pages.at(-1);
		const older = boundary ? boundary.older : this.liveOlder;
		if (direction < 0 ? older === null || this.exhausted === older : this.liveVisible || !boundary) return false;
		// Showing the read error schedules another frame. Retry on explicit travel or a new boundary only.
		if (!residual && !seekStart && this.failedFill === direction) return true;
		if (this.request) {
			if (!residual) return true;
			this.request.residual = direction * Math.min(2048, Math.abs(this.request.residual + residual));
			return true;
		}

		const request = { direction, residual, controller: new AbortController(), seekStart };
		this.request = request;
		void this.load(request, boundary, older);
		return true;
	}

	/** Retain the old edge until an entire viewport of its rows is covered, plus the incoming page. */
	private extend(direction: -1 | 1, next: Page | undefined, view: HistoryViewport): void {
		let need = Math.max(1, view.pageHeight);
		let kept = 0;
		while (need > 0 && kept < this.pages.length) {
			const page = this.pages.at(direction < 0 ? kept : -1 - kept)!;
			need -= view.pageRows(page.container, need);
			kept++;
		}
		if (direction < 0 && next) this.mount([next, ...this.pages.slice(0, kept)], this.liveVisible && need > 0);
		else {
			const previous = this.pages.slice(this.pages.length - kept);
			this.mount(next ? [...previous, next] : previous, !next);
		}
	}

	private async load(request: PageRequest, boundary: Page | undefined, older: string | null): Promise<void> {
		const signal = request.controller.signal;
		try {
			let position = request.seekStart
				? await this.firstPosition(older!, boundary?.position, signal)
				: request.direction < 0
					? { start: older! }
					: await this.nextNewer(boundary!.position, signal);
			signal.throwIfAborted();
			const view = this.port.conversation();
			if (!view || !this.port.isRootActive() || !this.hasCurrentBranch()) return;
			let previous = boundary?.position;
			let next: Page | undefined;
			while (position) {
				const prefetched = this.prefetched;
				const match = !position.stopBefore && prefetched?.start === position.start;
				if (!match) prefetched?.controller.abort();
				const prepared = match ? await prefetched?.page : undefined;
				signal.throwIfAborted();
				this.prefetched = undefined;
				const result = prepared ?? (await this.read(position.start, { signal, stopBefore: position.stopBefore }));
				signal.throwIfAborted();
				if (!this.port.isRootActive() || !this.hasCurrentBranch()) return;
				const container = this.port.render(result);
				if (request.direction < 0 && !request.seekStart && previous) this.remember(position.start, previous);
				if (view.pageRows(container, 1)) {
					next = { position, older: result.older, container };
					break;
				}
				// Only the address of an invisible page survives the next read.
				previous = position;
				position =
					request.direction < 0 && !request.seekStart
						? result.older
							? { start: result.older }
							: undefined
						: await this.nextNewer(position, signal);
				signal.throwIfAborted();
				if (!this.port.isRootActive() || !this.hasCurrentBranch()) return;
			}
			if (!next && request.direction < 0) {
				this.exhausted = older!;
				return;
			}
			if (request.seekStart && next) this.mount([next], false);
			else this.extend(request.direction, next, view);
			this.request = undefined;
			if (request.residual) view.scroll(request.residual);
			this.port.repaint();
		} catch (error) {
			if (!signal.aborted && this.port.isRootActive() && this.hasCurrentBranch()) {
				this.failedFill = request.direction;
				this.port.report(error);
			}
		} finally {
			if (this.request === request) {
				this.request = undefined;
				if (this.port.isRootActive() && this.hasCurrentBranch()) this.port.repaint();
			}
		}
	}

	private remember(start: string, next: Position): void {
		if (this.newer.size >= MAX_SEAMS) this.newer.delete(this.newer.keys().next().value!);
		this.newer.set(start, next);
	}

	/** Home walks addresses only. Never materialize the entire transcript to locate its beginning. */
	private async firstPosition(start: string, boundary: Position | undefined, signal: AbortSignal): Promise<Position> {
		let position = { start };
		if (boundary) this.remember(start, boundary);
		for (;;) {
			const page = await this.read(position.start, { signal, positionsOnly: true });
			signal.throwIfAborted();
			if (page.older === null) return position;
			this.remember(page.older, position);
			position = { start: page.older };
		}
	}

	/** Reconstruct discarded addresses or a seam moved by live eviction without buffering a second branch. */
	private async nextNewer(position: Position, signal: AbortSignal): Promise<Position | undefined> {
		const known = this.newer.get(position.start);
		if (known) return known;
		let start = this.liveOlder;
		if (start === position.start || start === null) return undefined;
		while (start !== position.start && start !== null) {
			const page = await this.read(start, { signal, stopBefore: position.start, positionsOnly: true });
			signal.throwIfAborted();
			if (page.older) this.remember(page.older, { start, stopBefore: page.older });
			start = page.older;
		}
		if (start !== position.start) throw new Error("The saved history no longer meets the live transcript.");
		return this.newer.get(position.start);
	}

	private mount(pages: readonly Page[], liveVisible: boolean): void {
		this.failedFill = undefined;
		this.pages = pages;
		this.liveVisible = liveVisible;
		const segments = pages.map((page) => page.container);
		if (liveVisible) segments.push(this.port.root);
		this.mounted = segments;
	}
}
