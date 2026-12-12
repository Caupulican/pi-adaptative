import { expect, it, vi } from "vitest";
import { wrapBracketedPaste } from "../src/bracketed-paste.ts";
import { Editor, type EditorOptions } from "../src/components/editor.ts";
import { Input } from "../src/components/input.ts";
import {
	decodeKittyPrintable,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "../src/keys.ts";
import type { TUI } from "../src/tui.ts";

it("rejects embedded C0, DEL and C1 in raw keys while accepting Unicode text", () => {
	const input = new Input();
	for (const control of ["\x00", "\x1f", "\x7f", "\x80", "\x9f"]) input.handleInput(`a${control}b`);
	input.handleInput("😀界");
	expect(input.getValue()).toBe("😀界");
});

function makeEditor(privateContent = false, options: EditorOptions = {}, requestRender = vi.fn()) {
	return new Editor(
		{ requestRender } as unknown as TUI,
		{
			borderColor: String,
			selectList: {
				selectedPrefix: String,
				selectedText: String,
				description: String,
				scrollInfo: String,
				noMatch: String,
			},
		},
		{ privateContent, ...options },
	);
}

it("uses the same editor dimensions at mount and on live changes without spurious redraws", () => {
	const redraw = vi.fn();
	const editor = makeEditor(false, { paddingX: 2.8, autocompleteMaxVisible: 25 }, redraw);
	expect([editor.getPaddingX(), editor.getAutocompleteMaxVisible()]).toEqual([2, 20]);
	editor.setPaddingX(2.1);
	editor.setAutocompleteMaxVisible(20);
	expect(redraw).not.toHaveBeenCalled();
	editor.setPaddingX(-1);
	editor.setAutocompleteMaxVisible(Number.NaN);
	expect([editor.getPaddingX(), editor.getAutocompleteMaxVisible()]).toEqual([0, 5]);
	expect(redraw).toHaveBeenCalledTimes(2);
});

it.each([false, true])("shares kill and yank bindings with private content set to %s", (sensitive) => {
	for (const widget of [new Input({ sensitive }), makeEditor(sensitive)]) {
		const value = () => (widget instanceof Input ? widget.getValue() : widget.getText());
		for (const key of ["a", "\x17", "b", "\x17"]) widget.handleInput(key);
		expect(value()).toBe("");
		widget.handleInput("\x19");
		expect(value()).toBe(sensitive ? "" : "b");
		widget.handleInput("\x1by");
		expect(value()).toBe(sensitive ? "" : "a");
		widget.handleInput("\x1b[D");
		widget.handleInput("\x1by");
		expect(value()).toBe(sensitive ? "" : "a");
	}
});

it("keeps Kitty event detection independent of key identity, shifted text and previous input", () => {
	const shifted = "\x1b[49:33:99;2:2u";
	expect(parseKey(shifted)).toBe("shift+1");
	expect(decodeKittyPrintable(shifted)).toBe("!");
	for (const ending of ["u", "~", "A", "B", "C", "D", "F", "H"]) {
		const release = `\x1b[1;5:3${ending}`;
		const repeat = `\x1b[1;5:2${ending}`;
		expect(isKeyRelease(release)).toBe(true);
		expect(isKeyRepeat(repeat)).toBe(true);
		expect(isKeyRelease(repeat)).toBe(false);
		expect(isKeyRepeat(release)).toBe(false);
		expect(isKeyRelease(wrapBracketedPaste(release))).toBe(false);
		expect(isKeyRepeat(wrapBracketedPaste(repeat))).toBe(false);
	}
});

it.each([
	["backward", "\x17", "two"],
	["forward", "\x1bd", "one"],
])("merges and restores a %s word kill across a line break", (direction, kill, remaining) => {
	for (const privateContent of [false, true]) {
		const editor = makeEditor(privateContent);
		editor.setText("one\ntwo");
		editor.handleInput("\x01");
		if (direction === "forward") editor.handleInput("\x1b[D");
		const changed = vi.fn();
		editor.onChange = changed;
		editor.handleInput(kill);
		expect(editor.getText()).toBe("onetwo");
		expect(changed).toHaveBeenCalledTimes(1);
		editor.handleInput(kill);
		editor.handleInput("\x19");
		expect(editor.getText()).toBe(privateContent ? remaining : "one\ntwo");
	}
});

it("keeps the same UTF-16 paste offsets after submitting and recalling a trimmed prompt", () => {
	const editor = makeEditor();
	const text = "  😀x  ";
	const ranges = [
		{ start: 0, end: 4 },
		{ start: 5, end: 7 },
	];
	editor.setText(text, ranges);
	const submit = vi.fn();
	editor.onSubmit = submit;
	editor.handleInput("\r");
	expect(submit).toHaveBeenCalledWith("😀x", [{ start: 0, end: 2 }]);
	editor.addToHistory(text, ranges);
	editor.handleInput("\x1b[A");
	expect(editor.getPastedRanges()).toEqual([{ start: 0, end: 2 }]);
});

it("uses the same grapheme boundaries for horizontal motion and deletion", () => {
	for (const widget of [new Input(), makeEditor()]) {
		const text = "a👩‍💻e\u0301z";
		if (widget instanceof Input) widget.setValue(text);
		else widget.setText(text);
		for (const key of ["\x05", "\x1b[D", "\x1b[D", "\x1b[3~", "\x7f"]) widget.handleInput(key);
		expect(widget instanceof Input ? widget.getValue() : widget.getText()).toBe("az");
	}
});

it("keeps legacy uppercase word motion distinct from Kitty input", () => {
	const original = isKittyProtocolActive();
	try {
		for (const kitty of [false, true]) {
			setKittyProtocolActive(kitty);
			expect(matchesKey("\x1bB", "alt+left")).toBe(!kitty);
			expect(parseKey("\x1bF")).toBe(kitty ? undefined : "alt+right");
			expect(matchesKey("\x1bb", "alt+left")).toBe(true);
		}
	} finally {
		setKittyProtocolActive(original);
	}
});

it.each([
	["\x1b[1~", "home", "end"],
	["\x1b[4~", "end", "home"],
	["\x1b[5$", "shift+pageUp", "pageUp"],
	["\x1b[6^", "ctrl+pageDown", "pageDown"],
	["\x1bOa", "ctrl+up", "up"],
	["\x1b[1;3D", "alt+left", "left"],
	["\x1b[1;5:2C", "ctrl+right", "right"],
	["\x1b[1;5:3H", "ctrl+home", "home"],
	["\x1b[1;5:2F", "ctrl+end", "end"],
	["\x1b[6;2:3~", "shift+pageDown", "pageDown"],
	["\x1b[3~", "delete", "insert"],
	["\x1b\x7f", "alt+backspace", "backspace"],
	["\x1b[27;5;127~", "ctrl+backspace", "backspace"],
	["\x1b[49::99;5u", "ctrl+1", "ctrl+c"],
	["\x1b[57400::99;5u", "ctrl+1", "ctrl+c"],
	["\x1b[57414::99;5u", "ctrl+enter", "ctrl+c"],
	["\x1b[47::91;5u", "ctrl+/", "ctrl+["],
	["\x1b[65::98;66u", "shift+a", "shift+b"],
	["\x1b[1089::99;5u", "ctrl+c", "ctrl+x"],
] as const)("parses and matches just one identity for %j", (sequence, expected, other) => {
	expect(parseKey(sequence)).toBe(expected);
	expect(matchesKey(sequence, expected)).toBe(true);
	expect(matchesKey(sequence, other)).toBe(false);
});
