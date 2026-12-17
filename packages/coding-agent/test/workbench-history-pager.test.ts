/** A disk page is a group of records. Only projected rows count towards filling the viewport. */
import { setImmediate } from "node:timers/promises";
import { type Component, Container } from "@caupulican/pi-tui";
import { expect, it, vi } from "vitest";
import type { SessionHistoryPage, SessionHistoryPageOptions } from "../src/kernel/session/session-history-page.ts";
import {
	type ConversationWindow,
	createRootConversationWindow,
} from "../src/modes/interactive/components/conversation-window.ts";
import { WorkbenchHistoryPager } from "../src/modes/interactive/workbench-history-pager.ts";

const lines = (name: string, count: number) => Array.from({ length: count }, (_, n) => name + (n + 1));
const block = (rows: string[]): Component => ({ render: () => rows, invalidate() {} });

function reader(tail: string[], archive: string[][], height = 12) {
	const root = new Container();
	root.addChild(block(tail));
	let active = root;
	let revision = 0;
	const records = archive.map((_, index) => ({
		records: [{ id: String(index) }],
		older: index + 1 < archive.length ? String(index + 1) : null,
	}));
	const session = {
		captureBranchContext: () => {
			const generation = revision;
			return () => {
				if (generation !== revision) throw new Error("branch changed");
			};
		},
		readHistoryPage: vi.fn(
			async (start?: string | null, _options?: SessionHistoryPageOptions): Promise<SessionHistoryPage> => {
				const page = records[Number(start)];
				if (!page) throw new Error("unavailable page");
				return page;
			},
		),
	};
	const errors = vi.fn();
	let view: ConversationWindow;
	const paint = () => view.render(80, height);
	const repaint = vi.fn(paint);
	const history = new WorkbenchHistoryPager({
		root,
		session: () => session,
		isRootActive: () => active === root,
		conversation: () => view,
		render: (page) => {
			const container = new Container();
			container.addChild(block(archive[Number(page.records[0]!.id)]!));
			return container;
		},
		repaint,
		report: errors,
	});
	view = createRootConversationWindow({ conversation: root, activeConversation: () => active, history }, () => "");
	history.reset(archive.length ? "0" : null);
	paint();
	return {
		root,
		history,
		view,
		errors,
		repaint,
		paint,
		records,
		session,
		resize: (rows: number) => {
			height = rows;
			return paint();
		},
		switchTo: (container: Container) => {
			active = container;
			return paint();
		},
		changeBranch: () => revision++,
		scroll: async (delta: number) => {
			view.scroll(delta);
			await vi.waitFor(() => expect(history.loading).toBe(false));
			expect(errors).not.toHaveBeenCalled();
			return paint();
		},
	};
}

it("keeps all twelve rows across a three-row wheel step over hidden tools and two lines of prose", async () => {
	const tail = lines("live", 12);
	const older = lines("older", 12);
	const sparse = lines("short", 2);
	const r = reader(tail, [[], sparse, [], [], older]);
	expect(await r.scroll(-3)).toEqual(["older12", ...sparse, ...tail.slice(0, 9)]);
	expect(r.history.segments()).toHaveLength(3);
	expect(await r.scroll(1)).toEqual([...sparse, ...tail.slice(0, 10)]);
	expect(await r.scroll(2)).toEqual(tail);
	expect(r.view.following).toBe(true);
	expect(r.history.segments()).toEqual([r.root]);
	r.history.setLiveBoundary("newer", []);
	r.root.addChild(block(["appended"]));
	expect(r.paint().at(-1)).toBe("appended");
});

it("pages both ways by projected rows and retains a bounded window of one-line pages", async () => {
	const archive = Array.from({ length: 30 }, (_, n) => [String(30 - n)]);
	const r = reader(["31", "32", "33", "34"], archive, 4);
	expect(await r.scroll(-28)).toEqual(["3", "4", "5", "6"]);
	expect(r.history.segments().length).toBeLessThanOrEqual(5);
	expect(await r.scroll(19)).toEqual(["22", "23", "24", "25"]);
	expect(r.history.segments().length).toBeLessThanOrEqual(5);
	expect(await r.scroll(9)).toEqual(["31", "32", "33", "34"]);
	expect(r.view.following).toBe(true);
});

it("fills a sparse live tail and stops at an all-hidden prefix without losing the newest line", async () => {
	const r = reader(["now"], [[], ["before"], ["first"], [], []], 4);
	await setImmediate();
	expect(r.paint()).toEqual(["", "first", "before", "now"]);
	expect(r.view.following).toBe(true);
	const reads = r.session.readHistoryPage.mock.calls.length;
	expect(await r.scroll(-3)).toEqual(["", "first", "before", "now"]);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(reads);
	expect(await r.scroll(3)).toEqual(["", "first", "before", "now"]);
});

it("reports a broken seam once across redraws and allows an explicit scroll to retry it", async () => {
	const r = reader(lines("live", 4), [lines("old", 4)], 4);
	const failure = new Error("archive unavailable");
	r.session.readHistoryPage.mockRejectedValueOnce(failure);
	r.resize(6);
	expect(r.history.loading).toBe(true);
	await setImmediate();
	expect(r.history.loading).toBe(false);
	expect(r.errors).toHaveBeenCalledExactlyOnceWith(failure);
	for (const height of [5, 8, 6]) expect(r.resize(height).slice(-4)).toEqual(lines("live", 4));
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(1);
	r.errors.mockClear();
	expect(await r.scroll(-2)).toEqual(["old3", "old4", ...lines("live", 4)]);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(2);
});

it("retries automatic fill at a different live boundary after an unavailable prefix", async () => {
	const tail = lines("live", 4);
	const replacement = lines("available", 2);
	const r = reader(tail, [[], replacement], 4);
	r.session.readHistoryPage.mockRejectedValueOnce(new Error("missing prefix"));
	r.resize(6);
	await setImmediate();
	expect(r.errors).toHaveBeenCalledOnce();
	r.resize(5);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(1);
	expect(r.history.setLiveBoundary("1", [])).toBe(true);
	r.resize(6);
	await setImmediate();
	expect(r.paint()).toEqual([...replacement, ...tail]);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(2);
	expect(r.view.following).toBe(true);
});

it("fills below the same anchor after a height increase exposes unmounted newer rows", async () => {
	const r = reader(lines("live", 8), [lines("recent", 4), lines("early", 4)], 4);
	expect(await r.scroll(-10)).toEqual(["early3", "early4", "recent1", "recent2"]);
	expect(r.history.segments()).not.toContain(r.root);
	expect(r.resize(9).slice(0, 2)).toEqual(["early3", "early4"]);
	await setImmediate();
	expect(r.paint()).toEqual(["early3", "early4", ...lines("recent", 4), ...lines("live", 3)]);
	expect(r.view.following).toBe(false);
});

it("restarts a newer fill if eviction moves the live boundary before that fill can mount", async () => {
	const recent = lines("recent", 4);
	const evicted = lines("evicted", 4);
	const r = reader(lines("live", 8), [recent, lines("early", 4), evicted], 4);
	r.records[1]!.older = null;
	r.records[2]!.older = "0";
	expect(await r.scroll(-10)).toEqual(["early3", "early4", "recent1", "recent2"]);
	r.resize(9);
	expect(r.history.loading).toBe(true);
	expect(r.history.setLiveBoundary("2", [])).toBe(true);
	await vi.waitFor(() => expect(r.history.loading).toBe(false));
	expect(r.paint()).toEqual(["early3", "early4", ...recent, ...evicted.slice(0, 3)]);
	expect(r.errors).not.toHaveBeenCalled();
});

it("starts an immediate scroll after Latest from the live end even before another paint", async () => {
	const r = reader(lines("live", 8), [lines("recent", 4), lines("early", 4)], 4);
	await r.scroll(-10);
	expect(r.history.segments()).not.toContain(r.root);
	r.view.latest();
	r.view.scroll(-1);
	expect(r.paint()).toEqual(["live4", "live5", "live6", "live7"]);
	expect(r.view.following).toBe(false);
});

it("keeps the same sentence at the top when a preceding paragraph unwraps", async () => {
	const r = reader([], [], 3);
	r.root.addChild({
		render: (width) => [...lines("prefix", width >= 100 ? 1 : 4), "reading this sentence", ...lines("tail", 4)],
		invalidate() {},
	});
	r.paint();
	expect((await r.scroll(-2))[0]).toBe("reading this sentence");
	expect(r.view.render(100, 3)).toEqual(["reading this sentence", "tail1", "tail2"]);
});

it("revisits a previously invisible prefix when the display projection changes", async () => {
	const earlier: string[] = [];
	const r = reader(lines("shown", 4), [earlier], 4);
	expect(await r.scroll(-1)).toEqual(lines("shown", 4));
	earlier.push("revealed");
	r.history.projectionChanged();
	expect(await r.scroll(-1)).toEqual(["revealed", ...lines("shown", 3)]);
});

it("reprojects hidden records between a retained reading position and the live transcript", async () => {
	const hidden: string[] = [];
	const r = reader(lines("live", 3), [hidden, ["before"]], 3);
	expect(await r.scroll(-1)).toEqual(["before", "live1", "live2"]);
	hidden.push("now visible");
	r.history.projectionChanged();
	expect(r.paint()[0]).toBe("before");
	await vi.waitFor(() => expect(r.history.loading).toBe(false));
	expect(r.paint()).toEqual(["before", "now visible", "live1"]);
	expect(r.view.following).toBe(false);
});

it("seeks the transcript start by address, skips empty leading pages and leaves conversation alone", async () => {
	const archive = Array.from({ length: 150 }, (_, n) => [String(150 - n)]);
	archive.push([]);
	const r = reader(lines("live", 4), archive, 4);
	const overlay = r.history.openTranscript(r.view)!;
	overlay.top();
	await vi.waitFor(() => expect(overlay.loading).toBe(false));
	expect(overlay.segments().flatMap((segment) => segment.render(80))).toEqual(["1"]);
	expect(r.session.readHistoryPage.mock.calls.filter(([, opts]) => !opts?.positionsOnly)).toHaveLength(2);
	expect(r.history.segments()).toEqual([r.root]);
	expect(r.paint()).toEqual(lines("live", 4));
	expect(r.errors).not.toHaveBeenCalled();
	overlay.dispose();
});

it("lets the operator cancel Home while an entirely hot branch is still being walked", async () => {
	const r = reader(
		lines("live", 4),
		Array.from({ length: 150 }, () => ["earlier"]),
		4,
	);
	const overlay = r.history.openTranscript(r.view)!;
	overlay.top();
	await setImmediate();
	expect(overlay.loading).toBe(true);
	overlay.dispose();
	await setImmediate();
	expect(r.session.readHistoryPage.mock.calls.length).toBeLessThan(150);
	expect(r.repaint).not.toHaveBeenCalled();
	expect(r.errors).not.toHaveBeenCalled();
});

it("bounds concurrent wheel travel while a read is pending and resumes from its exact edge", async () => {
	const r = reader(lines("live", 4), [lines("old", 10)], 4);
	const pending = Promise.withResolvers<SessionHistoryPage>();
	r.session.readHistoryPage.mockReturnValueOnce(pending.promise);
	r.view.scroll(-2);
	r.view.scroll(-3);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(1);
	expect(r.paint()).toEqual(lines("live", 4));
	pending.resolve(r.records[0]!);
	await setImmediate();
	expect(r.paint()).toEqual(["old6", "old7", "old8", "old9"]);
});

it("transfers an in-flight prefetch to the scroll and aborts that same read on Latest", async () => {
	const tail = lines("live", 6);
	const r = reader(tail, [lines("old", 4)], 4);
	const pending = Promise.withResolvers<SessionHistoryPage>();
	r.session.readHistoryPage.mockReturnValueOnce(pending.promise);
	r.view.scroll(-1);
	const signal = r.session.readHistoryPage.mock.calls[0]?.[1]?.signal;
	expect(r.history.loading).toBe(false);
	r.view.scroll(-2);
	expect(r.history.loading).toBe(true);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(1);
	r.view.latest();
	expect(signal?.aborted).toBe(true);
	pending.resolve(r.records[0]!);
	await setImmediate();
	expect(r.paint()).toEqual(tail.slice(-4));
	expect(r.history.segments()).toEqual([r.root]);
	expect(r.repaint).not.toHaveBeenCalled();
});

it("ignores a stale read after switching away and back to the same Root boundary", async () => {
	const r = reader(lines("live", 4), [lines("old", 4)], 4);
	const stale = Promise.withResolvers<SessionHistoryPage>();
	const current = Promise.withResolvers<SessionHistoryPage>();
	r.session.readHistoryPage.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
	r.view.scroll(-2);
	r.switchTo(new Container());
	expect(r.view.following).toBe(true);
	expect(r.session.readHistoryPage.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	r.switchTo(r.root);
	expect(r.view.following).toBe(false);
	r.view.scroll(-1);
	stale.reject(new Error("obsolete read"));
	await setImmediate();
	expect(r.errors).not.toHaveBeenCalled();
	expect(r.history.loading).toBe(true);
	current.resolve(r.records[0]!);
	await setImmediate();
	expect(r.paint()).toEqual(["old4", "live1", "live2", "live3"]);
});

it("retains a mounted page if projecting the remaining scroll fails", async () => {
	const r = reader(lines("live", 4), [lines("old", 4)], 4);
	const failure = new Error("projection failed");
	r.view.scroll(-1);
	vi.spyOn(r.view, "scroll").mockImplementationOnce(() => {
		throw failure;
	});
	await setImmediate();
	expect(r.errors).toHaveBeenCalledExactlyOnceWith(failure);
	expect(r.history.loading).toBe(false);
	r.errors.mockClear();
	expect(await r.scroll(-1)).toEqual(["old4", "live1", "live2", "live3"]);
	expect(r.session.readHistoryPage).toHaveBeenCalledTimes(1);
});

it("abandons stale pages on a direction change or branch change, even if storage ignores cancellation", async () => {
	const tail = lines("live", 12);
	for (const change of ["reverse", "branch", "latest"] as const) {
		const r = reader(tail, [lines("old", 12)]);
		const pending = Promise.withResolvers<SessionHistoryPage>();
		r.session.readHistoryPage.mockReturnValueOnce(pending.promise);
		r.view.scroll(-3);
		if (change === "branch") r.changeBranch();
		else if (change === "latest") r.view.latest();
		else r.view.scroll(3);
		pending.resolve(r.records[0]!);
		await setImmediate();
		expect(r.history.segments()).toEqual([r.root]);
		expect(r.paint()).toEqual(tail);
		expect(r.repaint).not.toHaveBeenCalled();
		expect(r.errors).not.toHaveBeenCalled();
	}
});

it("preserves the saved root reading position while a different chat is on screen during live eviction", async () => {
	const r = reader(lines("saved", 6), [lines("archive", 8)], 4);
	r.root.addChild(block(lines("kept", 4)));
	r.paint();
	const expected = await r.scroll(-8);
	expect(expected).toEqual(["archive7", "archive8", "saved1", "saved2"]);
	const bot = new Container();
	bot.addChild(block(["bot"]));
	r.switchTo(bot);
	const removed = r.root.children[0]!;
	expect(r.history.setLiveBoundary("newer", [removed])).toBe(true);
	r.root.removeChild(removed);
	expect(r.switchTo(r.root)).toEqual(expected);
	r.view.latest();
	expect(r.paint()).toEqual(lines("kept", 4));
});

it("defers the most recent same-branch compaction until both the reader and overlay release their anchors", async () => {
	const r = reader(lines("live", 12), [lines("older", 12)]);
	await r.scroll(-3);
	const obsolete = vi.fn();
	const refresh = vi.fn();
	expect(r.history.deferRefresh(obsolete)).toBe(true);
	const overlay = r.history.openTranscript(r.view)!;
	expect(r.history.deferRefresh(refresh)).toBe(true);
	r.view.latest();
	expect(refresh).not.toHaveBeenCalled();
	overlay.dispose();
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(obsolete).not.toHaveBeenCalled();
	r.view.latest();
	expect(refresh).toHaveBeenCalledTimes(1);
});

it("cancels a pending overlay load and drops deferred refreshes when the host closes", async () => {
	const r = reader(lines("live", 12), [lines("old", 12)]);
	const pending = Promise.withResolvers<SessionHistoryPage>();
	r.session.readHistoryPage.mockReturnValueOnce(pending.promise);
	const overlay = r.history.openTranscript(r.view)!;
	const refresh = vi.fn();
	expect(r.history.deferRefresh(refresh)).toBe(true);
	overlay.move(-1, -2);
	const signal = r.session.readHistoryPage.mock.calls[0]?.[1]?.signal;
	r.history.dispose();
	expect(signal?.aborted).toBe(true);
	pending.resolve(r.records[0]!);
	await setImmediate();
	expect(refresh).not.toHaveBeenCalled();
	expect(r.repaint).not.toHaveBeenCalled();
	expect(r.errors).not.toHaveBeenCalled();
});
