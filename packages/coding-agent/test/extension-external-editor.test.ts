import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Container, Editor, type TUI } from "@caupulican/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.ts";
import { EditorOverlayHost } from "../src/modes/interactive/editor-overlay-host.ts";
import { ExtensionUiHost, type ExtensionUiHostDeps } from "../src/modes/interactive/extension-ui-host.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { runExternalEditor } from "../src/utils/external-editor-command.ts";

vi.mock("../src/utils/external-editor-command.ts", () => ({ runExternalEditor: vi.fn() }));
vi.mock("../src/utils/work-directory.ts", async (load) => ({
	...(await load<typeof import("../src/utils/work-directory.ts")>()),
	getProcessWorkRun: () => ({ path: tmpdir() }),
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.clearAllMocks();
});

function createHost() {
	initTheme("dark");
	const slot = new Container();
	const above = new Container();
	const below = new Container();
	const editor = Object.assign(new Container(), { getText: () => "draft", setText: vi.fn() });
	const tui = { setFocus: vi.fn(), restoreFocus: vi.fn(), requestRender: vi.fn(), hideOverlay: vi.fn() };
	const overlayHost = new EditorOverlayHost(slot, tui);
	const host = new ExtensionUiHost({
		ui: {
			tui,
			overlayHost,
			keybindings: new KeybindingsManager(),
			widgetContainerAbove: above,
			widgetContainerBelow: below,
			defaultEditor: editor,
			getEditor: () => editor,
			setEditor: vi.fn(),
			getWorkbenchView: () => undefined,
			getBuiltInHeader: () => undefined,
			footer: { invalidate: vi.fn() },
			footerDataProvider: { clearExtensionStatuses: vi.fn() },
			resetAutocompleteProviderWrappers: vi.fn(),
			setupAutocompleteProvider: vi.fn(),
			updateTerminalTitle: vi.fn(),
			resetWorkingIndicators: vi.fn(),
			getClipboardImageStore: () => undefined,
		},
		getSettingsManager: () => ({ getImageAutoResize: () => true, getBlockImages: () => false }),
	} as unknown as ExtensionUiHostDeps);
	return { host, slot, editor, above, below, tui };
}

it("spaces only mounted above-editor widgets and disposes widgets on relocation, removal and reset", () => {
	const { host, above, below, tui } = createHost();
	const ui = host.createExtensionUIContext();
	host.renderWidgets();
	expect(above.render(40)).toEqual([]);
	expect(below.render(40)).toEqual([]);
	const widget = (label: string) => ({ render: () => [label], invalidate() {}, dispose: vi.fn() });
	const first = widget("first");
	const moved = widget("moved");
	const last = widget("last");
	ui.setWidget("one", () => first);
	ui.setWidget("two", () => last);
	expect(above.render(40)).toEqual(["", "first", "last"]);
	ui.setWidget("one", () => moved, { placement: "belowEditor" });
	expect(first.dispose).toHaveBeenCalledOnce();
	expect(above.render(40)).toEqual(["", "last"]);
	expect(below.render(40)).toEqual(["moved"]);
	ui.setWidget("two", undefined);
	expect(last.dispose).toHaveBeenCalledOnce();
	expect(above.render(40)).toEqual([]);
	expect(below.render(40)).toEqual(["moved"]);
	expect(tui.setFocus).not.toHaveBeenCalled();
	expect(tui.restoreFocus).not.toHaveBeenCalled();
	host.resetExtensionUI();
	expect(moved.dispose).toHaveBeenCalledOnce();
	expect(below.render(40)).toEqual([]);
	expect(above.render(40)).toEqual([]);
});

it("honors an abort between requesting questions and mounting the dialog", async () => {
	const { host, slot, editor } = createHost();
	const controller = new AbortController();
	const options = ["Yes", "No"].map((label) => ({ label, description: label }));
	const ui = host.createExtensionUIContext();
	const pending = ui.askQuestions(
		{
			requestId: "q",
			questions: [{ id: "q", header: "Choice", question: "Continue?", options }],
			acceptsImages: false,
		},
		{ signal: controller.signal },
	);
	controller.abort();
	await expect(pending).resolves.toMatchObject({ cancelled: true, reason: "interrupted", answers: [{ id: "q" }] });
	expect(slot.children[0]).toBe(editor);
});

it("rejects a custom dialog when its replacement editor cannot restore the saved draft", async () => {
	const { host, editor } = createHost();
	editor.setText.mockImplementation(() => {
		throw new Error("restore failed");
	});
	const pending = host.createExtensionUIContext().custom<string>((_tui, _theme, _keys, done) => {
		done("value");
		return new Container();
	});
	await expect(pending).rejects.toThrow("restore failed");
});

it("settles a displaced extension editor without letting late cancellation replace the new selector", async () => {
	const { host, slot, editor } = createHost();
	const controller = new AbortController();
	const editing = host.showExtensionEditor("Edit", "draft", { signal: controller.signal });
	const dialog = slot.children[0] as ExtensionEditorComponent;
	const dispose = vi.spyOn(dialog, "dispose");
	await expect(host.showExtensionEditor("Aborted", "", { signal: AbortSignal.abort() })).resolves.toBeUndefined();
	expect(slot.children[0]).toBe(dialog);
	const selection = host.showExtensionSelector("Choose", ["A"]);
	await expect(editing).resolves.toBeUndefined();
	controller.abort();
	expect(dispose).toHaveBeenCalledOnce();
	expect(dialog.children.find((child) => child instanceof Editor)?.getExpandedText()).toBe("");
	slot.children[0]!.handleInput?.("\r");
	await expect(selection).resolves.toBe("A");
	expect(slot.children[0]).toBe(editor);
});

it.each(["apply", "abort", "dispose"])("handles a collapsed paste through external editing (%s)", async (outcome) => {
	initTheme("dark");
	vi.stubEnv("VISUAL", "fixture-editor");
	const controller = new AbortController();
	const restarted = Promise.withResolvers<void>();
	const ui = { stop: vi.fn(), start: restarted.resolve, requestRender: vi.fn() };
	const dialog = new ExtensionEditorComponent(
		ui as unknown as TUI,
		new KeybindingsManager(),
		"Edit",
		undefined,
		vi.fn(),
		vi.fn(),
		{ signal: controller.signal },
	);
	const editor = dialog.children.find((child) => child instanceof Editor)!;
	const paste = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n");
	editor.pasteText(paste);
	expect(editor.getText()).toContain("[paste #1");
	let input = "";
	vi.mocked(runExternalEditor).mockImplementationOnce(async (_, file) => {
		input = readFileSync(file, "utf8");
		writeFileSync(file, `${input} tail\n`);
		if (outcome === "abort") controller.abort();
		if (outcome === "dispose") dialog.dispose();
		return 0;
	});

	dialog.handleInput("\x07");
	expect(runExternalEditor).toHaveBeenCalledTimes(1);
	await restarted.promise;
	expect(input).toBe(paste);
	expect(editor.getExpandedText()).toBe(outcome === "dispose" ? "" : outcome === "abort" ? paste : `${paste} tail`);
	expect(editor.getPastedRanges()).toEqual(outcome === "dispose" ? [] : [{ start: 0, end: paste.length }]);
	expect(existsSync(vi.mocked(runExternalEditor).mock.calls[0]![1])).toBe(false);
	expect(ui.requestRender).toHaveBeenCalledWith(true);
	dialog.dispose();
});
