import { stripVTControlCharacters } from "node:util";
import { Container, getKeybindings, setKeybindings, type TUI, visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { interfaceLanguage, interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { MissingSessionCwdError } from "../src/core/session-cwd.ts";
import { KEYBINDINGS, type Keybinding, KeybindingsManager } from "../src/core/util/keybindings.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { CardFrame } from "../src/modes/interactive/components/card-frame.ts";
import { type ShortcutSection, ShortcutsWindow } from "../src/modes/interactive/components/shortcuts-window.ts";
import {
	compactStartupHints,
	expandedStartupHints,
	startupHelpLine,
} from "../src/modes/interactive/components/startup-header.ts";
import { composeEditorPlaceholder } from "../src/modes/interactive/editor-placeholder.ts";
import { handleHotkeysCommand } from "../src/modes/interactive/report-commands.ts";
import { type BashCommandHost, handleBashCommand } from "../src/modes/interactive/resource-shell-commands.ts";
import { replaceSession } from "../src/modes/interactive/session-replacement-errors.ts";
import { SlashCommandController, type SlashCommandHost } from "../src/modes/interactive/slash-command-controller.ts";
import { handleVerificationCommand } from "../src/modes/interactive/verification-commands.ts";
import { handleVerifyCommand } from "../src/modes/interactive/verify-commands.ts";
import { keyDisplayText } from "../src/presentation/keybinding-hints.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => {
	initTheme("dark");
});

it("renders both editor and app shortcuts from the same live bindings", () => {
	const keybindings = new KeybindingsManager({ "tui.editor.cursorUp": ["ctrl+u", "x"], "app.interrupt": "ctrl+h" });
	const showShortcuts = vi.fn<(sections: readonly ShortcutSection[]) => void>();
	const host = {
		keybindings,
		showShortcuts,
		extensionRunner: { getShortcuts: () => new Map() },
	};
	handleHotkeysCommand(host);
	const [first] = showShortcuts.mock.calls[0]!;
	const { bindings } = interfaceText().keys;
	const listed = first.flatMap((section) => section.rows);
	expect(listed).toContainEqual({ keys: "Ctrl+U/X", action: bindings["tui.editor.cursorUp"] });
	expect(listed).toContainEqual({ keys: "Ctrl+H", action: bindings["app.interrupt"] });
	expect(first[0]!.rows.map((row) => row.action)).toEqual(
		expect.arrayContaining([
			bindings["app.conversation.latest"],
			bindings["app.transcript.open"],
			bindings["app.execution.pageUp"],
		]),
	);
	for (const id of Object.keys(KEYBINDINGS) as Keybinding[]) {
		const keys = keyDisplayText(id, keybindings);
		if (keys) expect(listed, id).toContainEqual({ keys, action: bindings[id] });
	}
	keybindings.setUserBindings({ "tui.editor.cursorUp": "y", "app.interrupt": [] });
	handleHotkeysCommand(host);
	const [next] = showShortcuts.mock.calls[1]!;
	const revised = next.flatMap((section) => section.rows);
	expect(revised).toContainEqual({ keys: "Y", action: bindings["tui.editor.cursorUp"] });
	expect(revised.some((row) => !row.keys || row.action === bindings["app.interrupt"])).toBe(false);
});

it("offers one effective help key in the prompt and a reachable command when unbound", async () => {
	const original = getKeybindings();
	const language = interfaceLanguage();
	onTestFinished(() => {
		setKeybindings(original);
		return setInterfaceLanguage(language);
	});
	const bindings = new KeybindingsManager({ "app.shortcuts.show": ["ctrl+h", "?"] });
	setKeybindings(bindings);
	await setInterfaceLanguage("en");
	expect(composeEditorPlaceholder(undefined)).toBe("Ask anything · ctrl+h shortcuts · / commands · @ files · ! bash");
	bindings.setUserBindings({
		"app.shortcuts.show": [],
		"app.chat.switch": [],
		"app.tools.expand": [],
		"app.message.followUp": [],
		"app.clear": [],
		"tui.editor.cursorUp": "ctrl+k",
		"app.conversation.latest": "f7",
	});
	await setInterfaceLanguage("pt-BR");
	expect(composeEditorPlaceholder(undefined)).toContain("Pergunte · /hotkeys atalhos");
	expect(composeEditorPlaceholder("Atlas")).toBe("Fale com Atlas · /chat root · @bot");
	expect(stripVTControlCharacters(startupHelpLine())).toBe("/hotkeys atalhos");
	const compact = stripVTControlCharacters(compactStartupHints());
	expect(compact).toContain("f7 ir ao fim");
	expect(compact).toContain(">> follow-up");
	const expanded = stripVTControlCharacters(expandedStartupHints());
	expect(expanded).toContain(`ctrl+k ${interfaceText().keys.bindings["tui.editor.cursorUp"]}`);
	expect(expanded).not.toContain(interfaceText().keys.bindings["app.clear"]);
	expect(expanded).not.toContain("twice");
});

it("keeps the top shortcut and a working exit hint across a narrow reflow", () => {
	const original = getKeybindings();
	onTestFinished(() => setKeybindings(original));
	setKeybindings(new KeybindingsManager({ "tui.select.down": "j", "tui.select.cancel": "q" }));
	const onClose = vi.fn();
	const window = new ShortcutsWindow({
		sections: [
			{
				title: "History",
				rows: [
					{ keys: "Ctrl+PageDown", action: "Read the next page of output" },
					...Array.from({ length: 10 }, (_, index) => ({ keys: `F${index + 1}`, action: `Action ${index + 1}` })),
				],
			},
		],
		viewportRows: () => 10,
		closeLabel: "",
		isCloseKey: () => false,
		requestRender: vi.fn(),
		onClose,
	});
	const read = (width: number) => window.render(width).map(stripVTControlCharacters);
	const narrow = read(28);
	expect(narrow.some((line) => line.includes("Ctrl+PageDown"))).toBe(true);
	expect(narrow.some((line) => line.includes("output"))).toBe(true);
	expect(narrow.every((line) => visibleWidth(line) <= 28)).toBe(true);
	expect(narrow.at(-1)).toContain(`q ${interfaceText().keys.window.close}`);
	read(72);
	window.handleInput("j");
	window.handleInput("j");
	expect(read(72)[1]).toContain("F1");
	expect(read(28)[1]).toContain("F1");
	window.handleInput("q");
	expect(onClose).toHaveBeenCalledOnce();
});

it("names only the new session after a clone commits", async () => {
	const old = { setSessionNameAsync: vi.fn() };
	const forked = { setSessionNameAsync: vi.fn() };
	let session = old;
	const controller = new SlashCommandController({
		get session() {
			return session;
		},
		sessionManager: { getLeafId: () => "leaf" },
		runtimeHost: {
			fork: async () => {
				session = forked;
				return { cancelled: false };
			},
		},
		renderCurrentSessionState: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
	} as unknown as SlashCommandHost);
	await controller.handleCloneCommand("branch");
	expect(forked.setSessionNameAsync).toHaveBeenCalledWith("branch");
	expect(old.setSessionNameAsync).not.toHaveBeenCalled();
});

it("allows one directory retry and never replays a committed replacement", async () => {
	const missing = new MissingSessionCwdError({ sessionCwd: "/missing", fallbackCwd: "/here" });
	const host = {
		loadingAnimation: { stop: vi.fn() },
		statusContainer: { clear: vi.fn() },
		renderCurrentSessionState: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		promptForMissingSessionCwd: vi.fn(async () => "/here"),
		handleFatalRuntimeError: async (_prefix: string, error: unknown): Promise<never> => {
			throw error;
		},
	};
	const request = {
		replace: vi.fn(async (cwd?: string) => {
			if (!cwd) throw missing;
			return { cancelled: false };
		}),
		committed: vi.fn(),
		failed: "failed",
		cwdCancelled: "cancelled",
	};
	await replaceSession(host, request);
	expect(request.replace.mock.calls).toEqual([[undefined], ["/here"]]);
	expect(request.committed).toHaveBeenCalledWith("/here");
	expect(host.statusContainer.clear).toHaveBeenCalledTimes(1);
	request.replace.mockResolvedValueOnce({ cancelled: false });
	request.committed.mockImplementationOnce(() => {
		throw missing;
	});
	await expect(replaceSession(host, request)).rejects.toBe(missing);
	expect(request.replace).toHaveBeenCalledTimes(3);
	expect(host.promptForMissingSessionCwd).toHaveBeenCalledTimes(1);
});

it("routes overlapping shell output to the component for its own command", async () => {
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const host: BashCommandHost = {
		session: {
			isStreaming: false,
			recordBashResult: vi.fn(),
			executeBash: async (command, append) => {
				if (command === "first") {
					started.resolve();
					await finish.promise;
				}
				append?.(command);
				return { output: command, exitCode: 0, truncated: false, cancelled: false };
			},
		},
		extensionRunner: { emitUserBash: async () => undefined },
		sessionManager: { getCwd: () => "/" },
		ui: { requestRender: vi.fn() } as unknown as TUI,
		chatContainer: new Container(),
		pendingMessagesContainer: new Container(),
		pendingBashComponents: [],
		showError: vi.fn(),
	};
	const first = handleBashCommand(host, "first");
	await started.promise;
	await handleBashCommand(host, "second");
	finish.resolve();
	await first;
	expect(
		host.chatContainer.children.map((child) => child instanceof BashExecutionComponent && child.getOutput()),
	).toEqual(["first", "second"]);
});

it("refreshes retained checks only after /verify dismiss records a dismissal", async () => {
	const saved = Promise.withResolvers<string[]>();
	const dismiss = vi.fn(() => saved.promise);
	const refresh = vi.fn();
	const showError = vi.fn();
	const controller = new SlashCommandController({
		session: {
			getVerificationObligations: () => [{ id: "failed" }],
			dismissVerificationObligations: dismiss,
		},
		refreshActivityLane: refresh,
		showStatus: vi.fn(),
		showError,
	} as unknown as SlashCommandHost);
	const host = controller.verifyHost();
	const pending = handleVerifyCommand(host, "/verify dismiss failed offline");
	expect(refresh).not.toHaveBeenCalled();
	saved.resolve(["failed"]);
	await pending;
	expect(dismiss).toHaveBeenCalledWith(["failed"], "offline");
	expect(refresh).toHaveBeenCalledTimes(1);
	dismiss.mockResolvedValueOnce([]);
	await handleVerifyCommand(host, "/verify dismiss all");
	expect(showError).toHaveBeenCalledTimes(1);
	dismiss.mockRejectedValueOnce(new Error("not saved"));
	await expect(handleVerifyCommand(host, "/verify dismiss all")).rejects.toThrow("not saved");
	expect(refresh).toHaveBeenCalledTimes(1);
});

it("refreshes activity immediately only when /verification waive closes findings", async () => {
	const finding = { id: "finding-1" };
	let listed = [finding];
	let closed = [finding];
	const waive = vi.fn((_ids: readonly string[] | "all", _note: string) => closed);
	const refresh = vi.fn();
	const showStatus = vi.fn();
	const showError = vi.fn();
	const showText = vi.fn();
	const controller = new SlashCommandController({
		session: {
			listVerificationFindings: () => listed,
			waiveVerificationFindings: waive,
		},
		refreshActivityLane: refresh,
		showStatus,
		showError,
		showText,
	} as unknown as SlashCommandHost);
	const host = controller.verificationHost();
	const pending = handleVerificationCommand(host, "/verification waive finding-1 Reviewed manually");
	expect(refresh, "a successful waiver refreshes activity before the command settles").toHaveBeenCalledTimes(1);
	await pending;
	expect(waive).toHaveBeenCalledWith(["finding-1"], "Reviewed manually");
	expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("finding-1"));
	expect(refresh).toHaveBeenCalledTimes(1);

	refresh.mockClear();
	waive.mockClear();
	showStatus.mockClear();
	listed = [finding];
	closed = [];
	await handleVerificationCommand(host, "/verification waive all No open finding matched");
	expect(waive).toHaveBeenCalledWith("all", "No open finding matched");
	expect(refresh, "an empty waiver result does not refresh").not.toHaveBeenCalled();
	expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("nothing was waived"));

	refresh.mockClear();
	waive.mockClear();
	showError.mockClear();
	listed = [finding];
	closed = [finding];
	await handleVerificationCommand(host, "/verification waive finding-1");
	expect(waive, "a waiver without a reason does not run").not.toHaveBeenCalled();
	expect(refresh, "a failed waiver command does not refresh").not.toHaveBeenCalled();
	expect(showError).toHaveBeenCalledWith(expect.stringContaining("A waiver needs a reason"));
});

it("scrolls only the card body and clamps its position when the list shrinks", () => {
	const frame = new CardFrame();
	const content = { title: "Commands", pinned: ["fixed"], rows: ["one", "two"], bodyRows: 1, hints: "close" };
	frame.render(23, content);
	expect(frame.scroll("j", false)).toBe(false);
	expect(frame.scroll("j", true)).toBe(true);
	const lines = frame.render(23, content);
	expect(lines[1]).toContain("fixed");
	expect(lines[3]).toContain("two");
	expect(lines.every((line) => visibleWidth(line) <= 23)).toBe(true);
	expect(frame.render(23, { ...content, rows: ["one"] })[3]).toContain("one");
});
