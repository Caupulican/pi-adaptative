import { expect, it, vi } from "vitest";
import { Text } from "../src/components/text.ts";
import { componentTerminalRows, joinTerminalRows, type TerminalRows } from "../src/terminal-rows.ts";
import { Container } from "../src/tui.ts";
import { getAmbiguousWidthMode, getGraphemeSegmenter, setAmbiguousWidthMode, visibleWidth } from "../src/utils.ts";

it("reads one requested row from a joined layout", () => {
	const read: number[] = [];
	const source: TerminalRows = {
		length: 10_000,
		at(index) {
			read.push(index);
			return String(index);
		},
	};
	const joined = joinTerminalRows([["header"], source, ["footer"]]);

	expect(joined.at(8_001)).toBe("8000");
	expect(read).toEqual([8_000]);
});

it("honors a Text subclass's full-render override", () => {
	class CustomText extends Text {
		override render(): string[] {
			return ["extension output"];
		}
	}
	expect(componentTerminalRows(new CustomText("base text"), 20).at(0)).toBe("extension output");
});

it("skips repaints for versioned children and propagates nested changes alongside live rows", () => {
	const root = new Container();
	const nested = new Container();
	let revision = 0;
	const render = vi.fn((width: number) => [`nested ${revision} at ${width}`]);
	nested.addChild({
		get renderRevision() {
			return revision;
		},
		invalidate() {},
		render,
	});
	const live = vi.fn(() => ["live"]);
	root.addChild(nested);
	root.addChild({ invalidate() {}, render: live });
	const result = root.render(20);
	result[0] = "edited by caller";
	expect(root.render(20)).toEqual(["nested 0 at 20", "live"]);
	expect(render).toHaveBeenCalledOnce();
	expect(live).toHaveBeenCalledTimes(2);
	revision++;
	expect(root.render(20)).toEqual(["nested 1 at 20", "live"]);
	expect(root.render(12)).toEqual(["nested 1 at 12", "live"]);
	expect(render).toHaveBeenCalledTimes(3);
});

it("keeps a frequently measured non-ASCII string when the width cache fills", () => {
	const mode = getAmbiguousWidthMode();
	setAmbiguousWidthMode(!mode);
	const measured = vi.spyOn(getGraphemeSegmenter(), "segment");
	try {
		visibleWidth("hot 春");
		for (let index = 0; index < 4095; index++) visibleWidth(`cold 春 ${index}`);
		visibleWidth("hot 春");
		visibleWidth("new 春");
		const count = measured.mock.calls.length;
		visibleWidth("hot 春");
		expect(measured.mock.calls).toHaveLength(count);
	} finally {
		measured.mockRestore();
		setAmbiguousWidthMode(mode);
	}
});
