import { stripVTControlCharacters } from "node:util";
import { Container, CURSOR_MARKER, visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import { interfaceText } from "../src/core/language/interface-text.ts";
import {
	MIN_CONVERSATION_ROWS,
	WorkbenchComponent,
	type WorkbenchOptions,
} from "../src/modes/interactive/components/workbench.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => {
	initTheme("dark");
});

function lines(...rows: string[]) {
	return { invalidate() {}, render: () => rows };
}

function workbench(height: number, options: Partial<WorkbenchOptions> = {}) {
	const editor = new Container();
	editor.addChild(lines("input start", `draft${CURSOR_MARKER}`, "input end"));
	return new WorkbenchComponent({
		conversation: new Container(),
		editor,
		dock: [],
		operatorStatus: lines("Working"),
		brand: "Pi",
		title: () => "Active project",
		viewportRows: () => height,
		...options,
	});
}

it("gives the conversation the headline row while the title is empty", () => {
	const view = workbench(24, { title: () => "" });
	expect(view.render(100)).toHaveLength(24);
	const untitledHeight = view.conversationHeight;
	expect(view.conversationTop).toBe(1);
	view.setHeadline({ title: "Focused session" });
	const titled = view.render(100);
	expect(titled).toHaveLength(24);
	expect(stripVTControlCharacters(titled[0]!)).toContain("Focused session");
	expect(view.conversationTop).toBe(2);
	expect(view.conversationHeight).toBe(untitledHeight - 1);
	view.setHeadline({});
	view.render(100);
	expect(view.conversationHeight).toBe(untitledHeight);
});

it("keeps recovery clickable ahead of a long chat name, secondary controls and wide characters", () => {
	const conversation = new Container();
	conversation.addChild(lines(...Array.from({ length: 40 }, (_, i) => String(i))));
	const view = workbench(18, {
		conversation,
		conversationHeader: () => ({ title: "界".repeat(45), switchLabel: "Switch to another conversation" }),
	});
	view.setMouseMode(true);
	view.render(36);
	view.conversation.scroll(-2);
	const heading = stripVTControlCharacters(view.render(36)[view.conversationTop - 1]!);
	const label = interfaceText().panes.latest;
	expect(heading).toContain(label);
	expect(heading).not.toContain("Switch");
	expect(visibleWidth(heading)).toBe(36);
	const first = visibleWidth(heading.split(label)[0]!);
	expect(view.headerAction(first)).toBe("latest");
	expect(view.headerAction(first + visibleWidth(label) - 1)).toBe("latest");
	expect(view.headerAction(first - 2)).toBeUndefined();
});

it("keeps live output, the pending shell and six conversation rows ahead of tall widgets", () => {
	const widget = lines(...Array.from({ length: 30 }, (_, index) => `widget ${index}`));
	const below = { invalidate() {}, render: vi.fn(() => ["below"]) };
	const view = workbench(24, { dock: [lines("shell start", "shell end"), widget], dockBelow: [below] });
	view.setExecution(lines("Live output"));
	const frame = view.render(100);
	const rows = frame.map((row) => stripVTControlCharacters(row).trim());
	expect(rows).toHaveLength(24);
	expect(frame.every((row) => visibleWidth(row) === 100)).toBe(true);
	expect(view.conversationHeight).toBe(MIN_CONVERSATION_ROWS);
	expect(rows).toContain("Live output");
	const live = rows.indexOf("Working");
	expect(rows.slice(live, live + 3)).toEqual(["Working", "shell start", "shell end"]);
	expect(rows.at(-5)).toBe("widget 29");
	expect(frame.at(-3)).toContain(CURSOR_MARKER);
	expect(below.render).not.toHaveBeenCalled();
});

it("budgets both widget positions around the actual status and editor heights", () => {
	const view = workbench(16, {
		operatorStatus: lines("Working", "Progress"),
		dock: [lines("above")],
		dockBelow: [lines("below", "overflow")],
	});
	const rows = view.render(100).map((row) => stripVTControlCharacters(row.replace(CURSOR_MARKER, "")).trim());
	expect(rows).toHaveLength(16);
	expect(view.conversationHeight).toBe(MIN_CONVERSATION_ROWS);
	expect(rows.slice(-8, -1)).toEqual(["Working", "Progress", "above", "input start", "draft", "input end", "below"]);
});

it("keeps compact activity and the focused editor ahead of widgets and compatibility status", () => {
	const widget = { invalidate() {}, render: vi.fn(() => ["widget"]) };
	const view = workbench(4, {
		operatorStatus: lines(`Working${CURSOR_MARKER}`),
		nativeStatus: lines("fallback"),
		dock: [widget],
	});
	const frame = view.render(50);
	expect(frame).toHaveLength(4);
	expect(stripVTControlCharacters(frame[0]!).trim()).toBe("Working");
	expect(frame.filter((row) => row.includes(CURSOR_MARKER))).toEqual([frame[2]]);
	expect(frame[2]).toContain("draft");
	expect(widget.render).not.toHaveBeenCalled();
	view.setOperatorStatus(undefined);
	expect(stripVTControlCharacters(view.render(50)[0]!).trim()).toBe("fallback");
});

it.each([0, 6, 11])("keeps the cursor on row %i in a four-row terminal with an oversized dialog", (cursor) => {
	const editor = new Container();
	editor.addChild(
		lines(...Array.from({ length: 12 }, (_, i) => (i === cursor ? `focus${CURSOR_MARKER}` : String(i)))),
	);
	const frame = workbench(4, { editor }).render(24);
	expect(frame).toHaveLength(4);
	expect(frame.every((line) => visibleWidth(line) === 24)).toBe(true);
	expect(frame.filter((line) => line.includes(CURSOR_MARKER))).toHaveLength(1);
	expect(frame.join("")).toContain("focus");
});

it("gives a mounted selector the real viewport and releases it when another dialog takes focus", () => {
	const editor = new Container();
	const picker = {
		...lines(`find${CURSOR_MARKER}`, ...Array.from({ length: 20 }, (_, i) => String(i))),
		renderInViewport: vi.fn(() => [`find${CURSOR_MARKER}`, "chosen 19"]),
	};
	editor.addChild(picker);
	let height = 5;
	const view = workbench(height, { editor, viewportRows: () => height });
	expect(view.render(30).join("")).toContain("chosen 19");
	expect(picker.renderInViewport).toHaveBeenCalledWith(30, 5);
	height = 3;
	expect(view.render(24).join("")).toContain("chosen 19");
	expect(picker.renderInViewport).toHaveBeenLastCalledWith(24, 3);
	editor.clear();
	editor.addChild(lines("new dialog"));
	const next = view.render(24).join("");
	expect(next).toContain("new dialog");
	expect(next).not.toContain("chosen 19");
	expect(picker.renderInViewport).toHaveBeenCalledTimes(2);
});

it("borrows the empty work column for conversation and restores the saved split when work appears", () => {
	const view = workbench(24);
	view.toggleLayout();
	view.resizeConversation(0.6);
	const saved = view.geometry();
	view.setExecution(lines());
	view.render(120);
	expect(view.columnSplitStart).toBe(-1);
	expect(view.conversationWidth).toBe(118);
	const render = vi.fn((_width: number) => ["output"]);
	view.setExecution({ invalidate() {}, render });
	view.render(120);
	expect(view.columnSplitStart + 1).toBe(72);
	expect(render).toHaveBeenCalledExactlyOnceWith(44);
	view.setExecution(undefined);
	view.render(120);
	expect(view.conversationWidth).toBe(118);
	expect(view.hitTest(72, view.conversationTop)).toBe("conversation");
	view.setInspector([{ id: "plan", body: ["Plan"] }]);
	view.render(120);
	expect(view.columnSplitStart + 1).toBe(72);
	expect(view.geometry()).toEqual(saved);
});
