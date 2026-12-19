import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { CURSOR_MARKER, getKeybindings, setKeybindings, visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { shouldDisplayCustomMessageInChat } from "../src/core/bots/bot-notice-routing.ts";
import type { ExtensionRunner } from "../src/core/extensions/index.ts";
import { SessionTreeNavigator } from "../src/core/session-tree-navigator.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { Agent } from "../src/kernel/agent.ts";
import type { SessionTreeNode } from "../src/kernel/node.ts";
import {
	NO_ADDITIONAL_ANGLE_MARKER,
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
} from "../src/kernel/session/parent-input-custom-types.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { ConfigSelectorComponent } from "../src/modes/interactive/components/config-selector.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { getTuiHistoryMessageText } from "../src/modes/interactive/history-reload-math.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => {
	initTheme("dark");
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager({ "app.tree.editLabel": "ctrl+r" }));
	return () => setKeybindings(previous);
});

function draw(picker: TreeSelectorComponent | ConfigSelectorComponent, height: number) {
	// Both the workbench and standalone hosts measure the natural frame first.
	picker.render(32);
	const rows = picker.renderInViewport(32, height);
	expect(rows.length).toBeLessThanOrEqual(height);
	expect(rows.every((row) => visibleWidth(row) <= 32)).toBe(true);
	return rows;
}

it("pages the displayed tree and keeps the same target while filtering, editing a label and resizing", () => {
	const nodes = Array.from(
		{ length: 20 },
		(_, i): SessionTreeNode => ({
			entry: {
				id: String(i),
				parentId: null,
				type: "message",
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: `turn-${i}`, timestamp: i },
			},
			children: [],
		}),
	);
	const select = vi.fn();
	const label = vi.fn();
	const tree = new TreeSelectorComponent(nodes, null, 60, select, vi.fn(), label, "3");
	tree.focused = true;
	const selected = (height: number) =>
		draw(tree, height)
			.map(stripVTControlCharacters)
			.find((line) => line.includes("›"));
	expect(selected(4)).toContain("turn-3");
	tree.handleInput("\x1b[6~");
	expect(selected(2)).toContain("turn-5");
	tree.handleInput("\x1b[6~");
	expect(selected(1)).toContain("turn-6");
	for (const letter of "turn-6") tree.handleInput(letter);
	const filtered = draw(tree, 2).map(stripVTControlCharacters);
	expect(filtered[0]).toContain("turn-6");
	expect(filtered[1]).toContain("turn-6");
	tree.handleInput("\x12");
	for (const letter of "note") tree.handleInput(letter);
	expect(draw(tree, 1)[0]).toContain(CURSOR_MARKER);
	const editing = draw(tree, 2);
	expect(editing[0]).toContain("turn-6");
	expect(editing[1]).toContain("note");
	tree.handleInput("\r");
	expect(label).toHaveBeenCalledExactlyOnceWith("6", "note");
	expect(selected(8)).toContain("turn-6");
	tree.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith("6");
});

it("keeps typed nudges out of live chat, history, tree search and copy while preserving owner text", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const owner = "[proactive-angle] my own text";
	const userId = manager.appendMessage({ role: "user", content: owner, timestamp: 1 });
	const legacy = manager.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "privateprompt", true);
	const message = {
		role: "custom" as const,
		customType: PROACTIVE_ANGLE_CUSTOM_TYPE,
		content: "privateprompt",
		display: true,
		timestamp: 2,
	};
	manager.appendMessage(message);
	manager.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "privateprompt", false);
	const noteId = manager.appendCustomMessageEntry("notice", "Visible note", true);

	expect(shouldDisplayCustomMessageInChat(message, true)).toBe(false);
	expect(shouldDisplayCustomMessageInChat(message, false)).toBe(false);
	expect(getTuiHistoryMessageText(message)).toBe("");
	expect(getTuiHistoryMessageText({ ...message, customType: PARENT_INPUT_WAKE_CUSTOM_TYPE })).toBe("");
	expect((await manager.readHistoryPage()).records.map(({ id }) => id)).toEqual([userId, noteId]);
	const tree = new TreeSelectorComponent(manager.getTree(), noteId, 24, vi.fn(), vi.fn(), undefined, legacy, "all");
	const screen = stripVTControlCharacters(tree.render(100).join("\n"));
	expect(screen).not.toContain("privateprompt");
	expect(screen).toContain("Visible note");
	expect(tree.getSelectedCopyText()).toBe(owner);
	tree.handleInput("privateprompt");
	expect(tree.getSelectedCopyText()).toBeUndefined();
	expect(manager.getEntry(legacy)).toMatchObject({ content: "privateprompt", display: true });
});

it("hides only proven internal declines when the tree shows all entries", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const owner = manager.appendMessage({ role: "user", content: "Review this", timestamp: 1 });
	const addReply = (timestamp: number) =>
		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "fixture",
			model: "fixture",
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp,
			content: [{ type: "text", text: NO_ADDITIONAL_ANGLE_MARKER }],
		});
	const decline = addReply(2);
	const ordinary = addReply(3);
	const tree = new TreeSelectorComponent(
		manager.getTree(),
		ordinary,
		30,
		vi.fn(),
		vi.fn(),
		undefined,
		decline,
		"all",
		(id) => id === decline,
	);
	expect(tree.getSelectedCopyText()).toBe("Review this");
	tree.handleInput(NO_ADDITIONAL_ANGLE_MARKER);
	expect(tree.getSelectedCopyText()).toBe(NO_ADDITIONAL_ANGLE_MARKER);
	expect(stripVTControlCharacters(tree.render(100).join("\n"))).toContain("1/1");
	expect(manager.getEntry(decline)?.parentId).toBe(owner);
});

it("never restores a nudge into the editor when navigation targets its ID directly", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const owner = manager.appendMessage({ role: "user", content: "owner", timestamp: 1 });
	const nudge = manager.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "model instructions", true);
	const notice = manager.appendCustomMessageEntry("notice", [{ type: "text", text: "Visible note" }], true);
	const agent = new Agent();
	const navigator = new SessionTreeNavigator({
		getSessionManager: () => manager,
		getExtensionRunner: () => ({ hasHandlers: () => false, emit: vi.fn() }) as unknown as ExtensionRunner,
		getAgent: () => agent,
		beginHistoryRewrite: () => vi.fn(),
		onBranchChanged: vi.fn(),
		getModel: vi.fn(),
		getSettingsManager: vi.fn(),
		getRequiredRequestAuth: vi.fn(),
		addSpawnedUsage: vi.fn(),
	});

	expect((await navigator.navigateTree(nudge)).editorText).toBeUndefined();
	expect(manager.getLeafId()).toBe(owner);
	expect((await navigator.navigateTree(notice)).editorText).toBe("Visible note");
});

it("counts only visible resources for config paging and toggles the displayed target across group headings", () => {
	const settings = {
		getGlobalSettings: () => ({}),
		getProjectSettings: () => ({}),
		setExtensionPaths: vi.fn(),
		setPackages: vi.fn(),
		setProjectExtensionPaths: vi.fn(),
		setProjectPackages: vi.fn(),
		setProjectPromptTemplatePaths: vi.fn(),
		setProjectSkillPaths: vi.fn(),
		setProjectThemePaths: vi.fn(),
		setPromptTemplatePaths: vi.fn(),
		setSkillPaths: vi.fn(),
		setThemePaths: vi.fn(),
	};
	const metadata = { source: "auto", scope: "user", origin: "top-level", baseDir: "resources" } as const;
	const resource = (name: string) => ({ path: join(metadata.baseDir, name), enabled: true, metadata });
	const config = new ConfigSelectorComponent(
		{
			extensions: [],
			prompts: [],
			skills: Array.from({ length: 5 }, (_, i) => resource(`item-${i}.md`)),
			themes: [resource("theme.json")],
		},
		settings,
		"project",
		"resources",
		vi.fn(),
		vi.fn(),
		vi.fn(),
		60,
	);
	const list = config.getResourceList();
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager({ "tui.select.cancel": "x" }));
	onTestFinished(() => setKeybindings(previous));
	expect(stripVTControlCharacters(config.render(90).join("\n"))).toContain("x close");
	list.focused = true;
	const selected = (height: number) => {
		const frame = draw(config, height);
		if (height >= 2) expect(frame.filter((line) => line.includes(CURSOR_MARKER))).toHaveLength(1);
		return frame.map(stripVTControlCharacters).find((line) => line.startsWith("→ ") && line.includes("["));
	};
	expect(selected(2)).toContain("item-0.md");
	list.handleInput("\x1b[6~");
	expect(selected(7)).toContain("item-1.md");
	list.handleInput("\x1b[6~");
	expect(selected(1)).toContain("item-4.md");
	list.handleInput("\x1b[6~");
	expect(selected(2)).toContain("theme.json");
	list.handleInput("\r");
	expect(settings.setThemePaths).toHaveBeenCalledExactlyOnceWith(["-theme.json"]);
	for (const letter of "item-3") list.handleInput(letter);
	expect(selected(3)).toContain("item-3.md");
	list.handleInput(" ");
	expect(settings.setSkillPaths).toHaveBeenCalledExactlyOnceWith(["-item-3.md"]);
});
