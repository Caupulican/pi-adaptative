import { expect, it, vi } from "vitest";
import { wrapBracketedPaste } from "../src/bracketed-paste.ts";
import { Input } from "../src/components/input.ts";
import { parseMouseSequence } from "../src/mouse.ts";
import { InputOnlyTerminal } from "../src/terminal.ts";
import { Container, TUI } from "../src/tui.ts";
import { TerminalViewportMode } from "../src/viewport-mode.ts";

it("decodes modified SGR reports without losing the original button bits", () => {
	for (const modifier of [0, 4, 8, 16, 28]) {
		for (const [base, suffix, action, button] of [
			[0, "M", "down", "left"],
			[1, "M", "down", "middle"],
			[2, "M", "down", "right"],
			[32, "M", "drag", "left"],
			[33, "M", "drag", "middle"],
			[34, "M", "drag", "right"],
			[64, "M", "scroll", "wheelUp"],
			[65, "M", "scroll", "wheelDown"],
			[0, "m", "up", "left"],
		] as const) {
			const rawButton = base | modifier;
			expect(parseMouseSequence(`\x1b[<${rawButton};4;7${suffix}`)).toEqual({
				rawButton,
				action,
				button,
				column: 3,
				row: 6,
			});
		}
	}
});

it("preserves the chosen mouse mode through suspension and viewport restarts", () => {
	const writes: string[] = [];
	const mode = new TerminalViewportMode((data) => writes.push(data), { mouse: true });
	mode.setMouseSuspended(true);
	mode.enter();
	mode.setMouseTracking(true);
	mode.setMouseSuspended(false);
	mode.setMouseSuspended(false);
	mode.setMouseSuspended(true);
	mode.setMouseTracking(false);
	mode.leave();
	mode.enter();
	mode.setMouseSuspended(false);
	expect(mode.mouseTracking).toBe(false);
	mode.setMouseTracking(true);
	mode.leave();
	expect(writes).toEqual([
		"\x1b[?1049h\x1b[H",
		"\x1b[?1002h\x1b[?1006h",
		"\x1b[?1002l\x1b[?1006l",
		"\x1b[?1049l",
		"\x1b[?1049h\x1b[H",
		"\x1b[?1002h\x1b[?1006h",
		"\x1b[?1002l\x1b[?1006l",
		"\x1b[?1049l",
	]);
});

it("keeps mouse suspension until the last visible overlay is gone", () => {
	const setMouseSuspended = vi.fn();
	const ui = new TUI(Object.assign(new InputOnlyTerminal(), { setMouseSuspended }));
	ui.setMouseSuspendedPredicate(() => ui.hasOverlay());
	expect(setMouseSuspended).toHaveBeenLastCalledWith(false);
	const overlay = ui.showOverlay(new Container(), { nonCapturing: true });
	expect(setMouseSuspended).toHaveBeenLastCalledWith(true);
	overlay.setHidden(true);
	expect(setMouseSuspended).toHaveBeenLastCalledWith(false);
	overlay.setHidden(false);
	expect(setMouseSuspended).toHaveBeenLastCalledWith(true);
	ui.showOverlay(new Container());
	ui.hideOverlay();
	expect(setMouseSuspended).toHaveBeenLastCalledWith(true);
	overlay.hide();
	expect(setMouseSuspended).toHaveBeenLastCalledWith(false);
});

it("delivers a split bracketed paste once and returns trailing input to the component", () => {
	const input = new Input();
	const paste = vi.spyOn(input, "pasteText");
	const frame = wrapBracketedPaste("abc");
	input.handleInput(frame.slice(0, -2));
	expect(input.getValue()).toBe("");
	input.handleInput(`${frame.slice(-2)}x`);
	expect(paste).toHaveBeenCalledExactlyOnceWith("abc");
	expect(input.getValue()).toBe("abcx");
});

it("reports the current paste target as an overlay takes and returns focus", () => {
	const ui = new TUI(new InputOnlyTerminal());
	const editor = new Container();
	expect(ui.getFocusedComponent()).toBeNull();
	ui.addChild(editor);
	ui.setFocus(editor);
	expect(ui.getFocusedComponent()).toBe(editor);
	const dialog = new Container();
	const overlay = ui.showOverlay(dialog);
	expect(ui.getFocusedComponent()).toBe(dialog);
	overlay.hide();
	expect(ui.getFocusedComponent()).toBe(editor);
});

it("restores the front capturing overlay and retargets focus after its predecessor is removed", () => {
	const ui = new TUI(new InputOnlyTerminal());
	const editor = new Container();
	ui.addChild(editor);
	ui.setFocus(editor);
	const first = ui.showOverlay(new Container());
	const second = ui.showOverlay(new Container());
	const passive = ui.showOverlay(new Container(), { nonCapturing: true });
	first.focus();
	first.setHidden(true);
	expect(second.isFocused()).toBe(true);
	first.setHidden(false);
	expect(first.isFocused()).toBe(true);
	passive.focus();
	expect(passive.isFocused()).toBe(true);
	passive.setHidden(true);
	passive.setHidden(false);
	expect(first.isFocused()).toBe(true);
	first.hide();
	expect(second.isFocused()).toBe(true);
	second.hide();
	expect(ui.getFocusedComponent()).toBe(editor);
	passive.hide();
});
