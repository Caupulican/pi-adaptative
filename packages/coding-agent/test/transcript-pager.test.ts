/** Reading positions in the expanded live and archived transcript. */
import { stripVTControlCharacters } from "node:util";
import { type Component, Container, InputOnlyTerminal, TUI, visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { ActionTranscriptComponent } from "../src/modes/interactive/components/action-transcript.ts";
import { reflowAnchorRow } from "../src/modes/interactive/components/history-reader.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { openTranscriptOverlay } from "../src/modes/interactive/components/transcript-overlay.ts";
import {
	type TranscriptHistoryNavigation,
	TranscriptPager,
	type TranscriptPagerOptions,
} from "../src/modes/interactive/components/transcript-pager.ts";
import { bindWorkbenchInput } from "../src/modes/interactive/interactive-layout.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => initTheme("dark"));

function transcript(source: Component, options: Partial<TranscriptPagerOptions> = {}) {
	const pager = new TranscriptPager({
		source,
		viewportRows: () => 5,
		keybindings: new KeybindingsManager(),
		copy: vi.fn(async () => {}),
		requestRender: vi.fn(),
		onClose: vi.fn(),
		...options,
	});
	const read = (width = 80) =>
		pager
			.render(width)
			.slice(1, -1)
			.map((line) => stripVTControlCharacters(line).trimEnd());
	return { pager, read };
}

it.each([false, true])("holds position as a live tool grows above the reader (same action group %s)", (grouped) => {
	const root = new Container();
	const createTool = (id: string) =>
		new ToolExecutionComponent(
			"fixture",
			id,
			{},
			{},
			undefined,
			{ requestRender: vi.fn() } as unknown as TUI,
			process.cwd(),
		);
	const tool = createTool("call");
	const output = ["start", "running"];
	vi.spyOn(tool, "render").mockImplementation(() => output.slice());
	const actions = new ActionTranscriptComponent([tool]);
	root.addChild(actions);
	const body = vi.fn(() => ["first", "second", "reading", "next", "more", "last"]);
	if (grouped) {
		const completed = createTool("completed");
		vi.spyOn(completed, "isToolPartial").mockReturnValue(false);
		vi.spyOn(completed, "render").mockImplementation(body);
		actions.addAction(completed);
	} else {
		root.addChild({ renderRevision: 1, render: body, invalidate: vi.fn() });
	}
	actions.setTranscriptExpanded(true);
	expect(actions.renderRevision).toBeUndefined();
	const { pager, read } = transcript(root);
	expect(pager.pageRows(root, 1)).toBe(1);
	expect(body).not.toHaveBeenCalled();
	expect(read()).toEqual(["next", "more", "last"]);
	pager.handleInput("\x1b[A");
	output.push("more output");
	root.addChild({ render: () => ["new"], invalidate: vi.fn() });
	expect(read()).toEqual(["reading", "next", "more"]);
	if (grouped) expect([...pager.retainedComponents(root)]).toEqual([actions]);
	expect(body).toHaveBeenCalledTimes(1);
	pager.handleInput("\x1b[H");
	expect(read()).toEqual(["start", "running", "more output"]);
	output[1] = "still running";
	expect(read()[1]).toBe("still running");
	pager.handleInput("\x1b[F");
	expect(read()).toEqual(["more", "last", "new"]);
});

it("uses the last painted entries when archive pages change before a scroll key", () => {
	const archive = new Container();
	const live = new Container();
	const source = new Container();
	source.addChild(archive);
	source.addChild(live);
	archive.addChild({ render: () => ["earlier"], invalidate: vi.fn() });
	const growing = ["prefix"];
	live.addChild({ render: () => growing.slice(), invalidate: vi.fn() });
	live.addChild({ render: () => ["first", "second", "third", "fourth", "fifth", "last"], invalidate: vi.fn() });
	const { pager, read } = transcript(source);
	expect(read()).toEqual(["fourth", "fifth", "last"]);
	archive.addChild({ render: () => ["older", "history"], invalidate: vi.fn() });
	growing.push("continued");
	pager.invalidate();
	pager.handleInput("\x1b[5~");
	expect(read()).toEqual(["first", "second", "third"]);
	pager.handleInput("\x1b[A");
	expect(read()).toEqual(["continued", "first", "second"]);
});

it("tracks the same visible text across narrower and wider layouts", () => {
	const { pager, read } = transcript({
		render: (width) =>
			width >= 40
				? ["first line", "second line", "\x1b[33mreading here\x1b[0m", "next", "more", "tail"]
				: ["first", "line", "second", "line", "reading", "here", "next", "more", "tail"],
		invalidate: vi.fn(),
	});
	expect(read()).toEqual(["next", "more", "tail"]);
	pager.handleInput("\x1b[A");
	expect(read(12)).toEqual(["reading", "here", "next"]);
	expect(read()).toEqual(["reading here", "next", "more"]);
});

it("holds the first visible archive window when a scroll began on an empty projection", () => {
	const source = new Container();
	const { pager, read } = transcript(source);
	expect(read()).toEqual(["", "", ""]);
	pager.handleInput("\x1b[A");
	expect(pager.following).toBe(false);
	source.addChild({ render: () => ["earlier", "first", "second", "third"], invalidate: vi.fn() });
	pager.scroll(-1);
	expect(read()).toEqual(["first", "second", "third"]);
	source.addChild({ render: () => ["incoming"], invalidate: vi.fn() });
	expect(read()).toEqual(["first", "second", "third"]);
	pager.handleInput("\x1b[F");
	expect(pager.following).toBe(true);
	expect(read()).toEqual(["second", "third", "incoming"]);
});

it("prefers nearest exact text, skips decorations and bounds lazy resize reads", () => {
	expect(reflowAnchorRow(["repeat", "other", "repeat", "repeat extra"], 3, "│ repeat │")).toBe(2);
	expect(reflowAnchorRow(["first", "second", ""], 1, " ─── ")).toBe(1);
	expect(reflowAnchorRow(["hello", "now reading this line"], 0, "reading this line")).toBe(1);
	const at = vi.fn(() => "unrelated");
	expect(reflowAnchorRow({ length: 1_000_000, at }, 500_000, "missing line")).toBe(500_000);
	expect(at.mock.calls.length).toBeLessThanOrEqual(129);
});

it("keeps closing and the return to live output discoverable with remapped keys at narrow widths", () => {
	const onClose = vi.fn();
	const { pager } = transcript(
		{ render: () => ["first"], invalidate: vi.fn() },
		{
			keybindings: new KeybindingsManager({ "app.transcript.close": "f2", "app.transcript.bottom": "f3" }),
			onClose,
		},
	);
	const frame = pager.render(20);
	expect(frame.map(visibleWidth)).toEqual([20, 20, 20, 20, 20]);
	expect(stripVTControlCharacters(frame.at(-1)!)).toMatch(/F2 close\s+F3 latest/);
	expect(stripVTControlCharacters(frame[2]!).trim()).toBe("");
	expect(stripVTControlCharacters(pager.render(9).at(-1)!)).toMatch(/F2.*F3/);
	pager.handleInput("\x1b");
	expect(onClose).not.toHaveBeenCalled();
	pager.handleInput("\x1bOQ");
	expect(onClose).toHaveBeenCalledOnce();
});

it("routes wheel and page keys through the same saved-history seams, then follows the live tail", () => {
	const root = new Container();
	const liveRows = ["live-1", "live-2", "live-3", "live-4"];
	const live = { render: () => liveRows.slice(), invalidate: vi.fn() };
	root.addChild(live);
	const archive = new Container();
	const saved = { render: () => ["saved-1", "saved-2", "saved-3", "saved-4"], invalidate: vi.fn() };
	archive.addChild(saved);
	let segments = [root];
	let height = 5;
	const history: TranscriptHistoryNavigation = {
		segments: () => segments,
		scrolling: vi.fn(),
		cancel: vi.fn(),
		top: vi.fn(() => {
			segments = [archive];
		}),
		fillNewer: vi.fn(() => !segments.includes(root)),
		prepareOlder: vi.fn(),
		follow: vi.fn(() => {
			segments = [root];
		}),
		dispose: vi.fn(),
		move: vi.fn((direction) => direction < 0 || !segments.includes(root)),
	};
	const { pager, read } = transcript(root, { history: () => history, viewportRows: () => height });
	expect(read()).toEqual(["live-2", "live-3", "live-4"]);
	pager.handleInput("\x1b[<64;5;2M");
	expect(history.move).toHaveBeenCalledWith(-1, -2);
	expect([...pager.retainedComponents(root)]).toEqual([live]);
	segments = [archive, root];
	pager.scroll(-2);
	expect(read()).toEqual(["saved-3", "saved-4", "live-1"]);
	expect([...pager.retainedComponents(root)]).toEqual([saved, live]);
	pager.handleInput("\x1b[6~");
	expect(history.move).toHaveBeenLastCalledWith(1, 0);
	expect(pager.following).toBe(true);
	expect(read()).toEqual(["live-2", "live-3", "live-4"]);
	pager.handleInput("\x1b[H");
	expect(history.top).toHaveBeenCalledOnce();
	expect(read()).toEqual(["saved-1", "saved-2", "saved-3"]);
	pager.handleInput("\x1b[B");
	expect(history.move).toHaveBeenLastCalledWith(1, 0);
	expect(pager.following).toBe(false);
	height = 6;
	expect(read()).toEqual(["saved-2", "saved-3", "saved-4", ""]);
	expect(history.fillNewer).toHaveBeenCalledOnce();
	height = 5;
	expect(read()).toEqual(["saved-2", "saved-3", "saved-4"]);
	pager.handleInput("\x1b[<65;5;2M");
	expect(history.move).toHaveBeenLastCalledWith(1, 3);
	expect(pager.following).toBe(false);
	segments = [archive, root];
	pager.scroll(3);
	expect(read()).toEqual(["live-1", "live-2", "live-3"]);
	pager.handleInput("\x1b[F");
	expect(read()).toEqual(["live-2", "live-3", "live-4"]);
	expect(pager.following).toBe(true);
	pager.handleInput("\x1b[H");
	expect(read()).toEqual(["saved-1", "saved-2", "saved-3"]);
	liveRows.push("live-5", "live-6");
	pager.handleInput("\x1b[F");
	pager.handleInput("\x1b[A");
	expect(read()).toEqual(["live-3", "live-4", "live-5"]);
	pager.dispose();
	expect(history.dispose).toHaveBeenCalledOnce();
});

it("gives the wheel only to a focused transcript when the operator has enabled capture", () => {
	const terminal = Object.assign(new InputOnlyTerminal(), { setMouseSuspended: vi.fn() });
	const start = vi.spyOn(terminal, "start").mockImplementation(() => {});
	const ui = new TUI(terminal);
	const controller = { cancelPointerGesture: vi.fn(), handleInput: vi.fn(() => ({ consume: true as const })) };
	let enabled = true;
	const detach = bindWorkbenchInput(
		ui,
		controller,
		() => !ui.hasOverlay(),
		() => enabled,
	);
	const copy = vi.fn(async (_text: string) => {});
	const { pager, read } = transcript({ render: () => ["a", "b", "c", "d", "e", "f"], invalidate: vi.fn() }, { copy });
	ui.start();
	try {
		const dispatch = start.mock.calls[0]![0];
		const transcriptHandle = ui.showOverlay(pager);
		expect(controller.cancelPointerGesture).toHaveBeenCalled();
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(false);
		expect(read()).toEqual(["d", "e", "f"]);
		dispatch("\x1b[<64;1;2M");
		expect(controller.handleInput).not.toHaveBeenCalled();
		expect(read()).toEqual(["a", "b", "c"]);
		const modalInput = vi.fn();
		const modal = ui.showOverlay(Object.assign(new Container(), { handleInput: modalInput }));
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(true);
		dispatch("\x1b[<65;1;2M");
		expect(modalInput).not.toHaveBeenCalled();
		modal.hide();
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(false);
		expect(read()).toEqual(["a", "b", "c"]);
		dispatch("\x1b[<0;1;2M");
		dispatch("\x1b[<32;1;3M");
		enabled = false;
		ui.syncMouseSuspension();
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(true);
		dispatch("\x1b[<65;1;2M");
		expect(read()).toEqual(["a", "b", "c"]);
		enabled = true;
		ui.syncMouseSuspension();
		dispatch("\x1b[<0;1;3m");
		expect(copy).not.toHaveBeenCalled();
		expect(controller.handleInput).not.toHaveBeenCalled();
		transcriptHandle.hide();
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(false);
	} finally {
		detach();
		ui.stop();
	}
});

it("releases workbench gestures on focus change, disabled capture and detach without forwarding stale reports", () => {
	const terminal = Object.assign(new InputOnlyTerminal(), { setMouseSuspended: vi.fn(), setMouseTracking: vi.fn() });
	const start = vi.spyOn(terminal, "start").mockImplementation(() => {});
	const ui = new TUI(terminal);
	const editorInput = vi.fn();
	const editor = Object.assign(new Container(), { handleInput: editorInput });
	ui.setFocus(editor);
	const controller = { cancelPointerGesture: vi.fn(), handleInput: vi.fn(() => ({ consume: true as const })) };
	const cancelPaste = vi.fn();
	let enabled = true;
	const detach = bindWorkbenchInput(
		ui,
		controller,
		() => true,
		() => enabled,
		cancelPaste,
	);
	ui.start();
	try {
		const dispatch = start.mock.calls[0]![0];
		const down = "\x1b[<0;1;2M";
		dispatch(down);
		expect(controller.handleInput).toHaveBeenCalledExactlyOnceWith(down);
		ui.syncMouseSuspension();
		expect(controller.cancelPointerGesture).not.toHaveBeenCalled();
		ui.setFocus(Object.assign(new Container(), { handleInput: editorInput }));
		expect(controller.cancelPointerGesture).toHaveBeenCalledOnce();
		expect(cancelPaste).toHaveBeenCalledOnce();
		enabled = false;
		ui.syncMouseSuspension();
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(true);
		dispatch("\x1b[<0;1;2m");
		expect(controller.handleInput).toHaveBeenCalledOnce();
		expect(editorInput).not.toHaveBeenCalled();
		expect(controller.cancelPointerGesture).toHaveBeenCalledTimes(2);
		dispatch("\x1b[109;3:1u");
		expect(controller.handleInput).toHaveBeenLastCalledWith("\x1b[109;3:1u");
		enabled = true;
		ui.syncMouseSuspension();
		expect(terminal.setMouseSuspended).toHaveBeenLastCalledWith(false);
		dispatch(down);
		detach();
		expect(controller.cancelPointerGesture).toHaveBeenCalledTimes(3);
		expect(cancelPaste).toHaveBeenCalledTimes(3);
		expect(terminal.setMouseTracking).toHaveBeenLastCalledWith(false);
	} finally {
		detach();
		ui.stop();
	}
});

it("copies the frozen body on release and abandons a drag when a different overlay takes focus", async () => {
	const ui = new TUI(new InputOnlyTerminal());
	const editor = new Container();
	ui.addChild(editor);
	ui.setFocus(editor);
	const copy = vi.fn(async (_text: string) => {});
	const render = vi.fn();
	const setToolsExpanded = vi.fn();
	const setActionsExpanded = vi.fn();
	const rows = ["first", "second", "third"];
	const handle = openTranscriptOverlay({
		source: { render: () => rows.slice(), invalidate: vi.fn() },
		keybindings: new KeybindingsManager(),
		viewportRows: () => 5,
		copy,
		requestRender: render,
		getToolsExpanded: () => true,
		setToolsExpanded,
		getActionsExpanded: () => false,
		setActionsExpanded,
		showOverlay: (component, options) => ui.showOverlay(component, options),
	});
	const pager = ui.getFocusedComponent() as TranscriptPager;
	pager.render(80);
	pager.handleInput("\x1b[<0;1;2M");
	rows[0] = "new";
	pager.handleInput("\x1b[<32;6;2M");
	expect(stripVTControlCharacters(pager.render(80)[1]!).trim()).toBe("first");
	pager.handleInput("\x1b[<0;6;2m");
	expect(copy).toHaveBeenCalledExactlyOnceWith("first");
	pager.handleInput("\x1b[<65;1;2M");
	await Promise.resolve();
	expect(render).not.toHaveBeenCalled();
	expect(stripVTControlCharacters(pager.render(80)[1]!).trim()).toBe("new");
	pager.handleInput("\x1b[<0;1;3M");
	const modal = ui.showOverlay(new Container());
	modal.hide();
	pager.handleInput("\x1b[<0;6;3m");
	expect(copy).toHaveBeenCalledTimes(1);
	pager.handleInput("\x1b");
	handle.hide();
	expect(ui.getFocusedComponent()).toBe(editor);
	expect(setToolsExpanded.mock.calls).toEqual([[true], [true]]);
	expect(setActionsExpanded.mock.calls).toEqual([[true], [false]]);
});
