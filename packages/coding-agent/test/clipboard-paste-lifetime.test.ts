import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { SessionImageStore } from "../src/core/storage/session-image-store.ts";
import { AskQuestionDialog } from "../src/core/tools/ask-question.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { type EditorSubmitHost, EditorSubmitRouter } from "../src/modes/interactive/editor-submit-router.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { QueuedMessageController } from "../src/modes/interactive/queued-message-controller.ts";
import type { SlashCommandController } from "../src/modes/interactive/slash-command-controller.ts";
import {
	bindClipboardQueue,
	type ClipboardQueueState,
	handleClipboardImagePaste,
	takeClipboardImagesForText,
} from "../src/presentation/clipboard-input.ts";
import { theme } from "../src/presentation/theme-model.ts";
import { readClipboardText } from "../src/utils/clipboard.ts";
import { type ClipboardImage, readClipboardImage } from "../src/utils/clipboard-image.ts";
import { resizeImage } from "../src/utils/image-resize.ts";

vi.mock("../src/utils/clipboard-image.ts", () => ({ readClipboardImage: vi.fn() }));
vi.mock("../src/utils/clipboard.ts", () => ({ readClipboardText: vi.fn() }));
vi.mock("../src/utils/image-resize.ts", () => ({ resizeImage: vi.fn(), formatDimensionNote: vi.fn() }));

const image = { bytes: Uint8Array.of(1), mimeType: "image/png" };

function pasteHost(queue: ClipboardQueueState, isCurrent: () => boolean, autoResizeImages = false) {
	return bindClipboardQueue(queue, {
		isCurrent,
		editor: { handleInput: vi.fn(), insertTextAtCursor: vi.fn(), pasteText: vi.fn() },
		ui: { requestRender: vi.fn(), pasteText: vi.fn(() => true) },
		autoResizeImages,
		blockImages: false,
		imageStore: {
			write: vi.fn((bytes: Uint8Array, mimeType: string) => ({ bytes, mimeType, sequence: 1, path: "image.png" })),
		},
		showStatus: vi.fn(),
		showWarning: vi.fn(),
	});
}

it.each([
	"submit",
	"streaming submit",
	"compacting submit",
	"streaming follow-up",
	"compacting follow-up",
	"rebind",
	"overlay",
])("drops a delayed read after %s while accepting the next draft's image in the same editor", async (transition) => {
	const queue = { pendingClipboardImages: [], clipboardImageCounter: 0 };
	const text = "!send this";
	const pasted = [{ start: 1, end: 5 }];
	const editor = {
		insertTextAtCursor: vi.fn(),
		setText: vi.fn(),
		addToHistory: vi.fn(),
		getText: () => text,
		getPastedRanges: () => pasted,
	};
	const target = { kind: "root" };
	const session = {
		isStreaming: transition.startsWith("streaming"),
		isCompacting: transition.startsWith("compacting"),
		getSessionWorkState: () => ({ foregroundBusy: true }),
		keepQueuedInput: vi.fn(),
		prompt: vi.fn(),
	};
	const settingsManager = { getImageAutoResize: () => false, getBlockImages: () => false };
	const store = { write: vi.fn(() => ({ sequence: 1 })), resolveReferences: () => [] };
	// Exercise the mode's actual paste and submit callbacks without starting a terminal or a session.
	const mode = Object.create(InteractiveMode.prototype) as {
		setupEditorSubmitHandler: InteractiveMode["setupEditorSubmitHandler"];
		handleClipboardImagePaste: InteractiveMode["handleClipboardImagePaste"];
		handleFollowUp: InteractiveMode["handleFollowUp"];
		defaultEditor: InteractiveMode["defaultEditor"];
		subscriptionGeneration: number;
		overlayHost: { generation: number };
	};
	const host = mode as unknown as EditorSubmitHost;
	const queuedMessages = new QueuedMessageController(host);
	const display = vi.spyOn(queuedMessages, "updatePendingMessagesDisplay").mockImplementation(() => {});
	Object.assign(mode, {
		defaultEditor: editor,
		editor,
		ui: { getFocusedComponent: () => editor, requestRender: vi.fn() },
		overlayHost: { generation: 0 },
		signals: { isShuttingDown: false },
		runtimeHost: { session, services: { settingsManager } },
		botTeamChat: { getActiveTarget: () => target },
		clipboardQueue: queue,
		clipboardImageStore: store,
		subscriptionGeneration: 1,
		draftGeneration: 0,
		submitRouter:
			transition === "submit"
				? { route: vi.fn() }
				: new EditorSubmitRouter(host, {} as SlashCommandController, queuedMessages),
		queuedMessages,
		compactionQueuedMessages: [],
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		refreshAutonomyFooterStatus: vi.fn(),
	});
	mode.setupEditorSubmitHandler();
	const pending = Promise.withResolvers<ClipboardImage | null>();
	vi.mocked(readClipboardImage).mockReturnValueOnce(pending.promise);
	const paste = mode.handleClipboardImagePaste();
	if (transition.endsWith("submit")) await mode.defaultEditor.onSubmit?.(text, pasted);
	else if (transition === "rebind") mode.subscriptionGeneration++;
	else if (transition === "overlay") mode.overlayHost.generation++;
	else await mode.handleFollowUp();
	if (session.isStreaming || session.isCompacting) {
		const followUp = transition.endsWith("follow-up");
		const behavior = followUp ? "followUp" : "steer";
		expect(editor.addToHistory).toHaveBeenCalledExactlyOnceWith(text, pasted);
		expect(editor.setText).toHaveBeenCalledExactlyOnceWith("");
		if (session.isCompacting) {
			expect(session.keepQueuedInput).toHaveBeenCalledExactlyOnceWith(behavior, text, undefined, undefined, pasted);
			expect(display).toHaveBeenCalledOnce();
			expect(session.prompt).not.toHaveBeenCalled();
		} else {
			expect(session.prompt).toHaveBeenCalledExactlyOnceWith(text, {
				streamingBehavior: behavior,
				images: undefined,
				pasted,
				...(followUp ? {} : { processSlashCommands: false }),
			});
			expect(display).toHaveBeenCalledTimes(2);
		}
	}
	vi.mocked(readClipboardImage).mockResolvedValueOnce({ ...image, bytes: Uint8Array.of(2) });
	await mode.handleClipboardImagePaste();
	pending.resolve(image);
	await paste;

	expect(store.write).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(2), image.mimeType);
	expect(editor.insertTextAtCursor).toHaveBeenCalledExactlyOnceWith("[Image #1] ");
	expect(takeClipboardImagesForText(queue, "[Image #1]")).toEqual([
		{ type: "image", data: "Ag==", mimeType: image.mimeType },
	]);
	expect(takeClipboardImagesForText(queue, "[Image #1]")).toBeUndefined();
});

it("runs a direct Alt+Enter extension before compaction and keeps its pasted argument in history", async () => {
	const session = { isCompacting: true, prompt: vi.fn(), keepQueuedInput: vi.fn() };
	const pasted = [{ start: 9, end: 13 }];
	const editor = {
		getText: () => "/example text",
		getPastedRanges: () => pasted,
		addToHistory: vi.fn(),
		setText: vi.fn(),
	};
	const mode = Object.create(InteractiveMode.prototype) as { handleFollowUp: InteractiveMode["handleFollowUp"] };
	const host = { session, editor, extensionRunner: { getCommand: (name: string) => name === "example" } };
	Object.assign(mode, {
		runtimeHost: { session },
		editor,
		draftGeneration: 0,
		queuedMessages: new QueuedMessageController(host as unknown as EditorSubmitHost),
		refreshAutonomyFooterStatus: vi.fn(),
	});
	await mode.handleFollowUp();
	expect(session.prompt).toHaveBeenCalledExactlyOnceWith("/example text");
	expect(session.keepQueuedInput).not.toHaveBeenCalled();
	expect(editor.addToHistory).toHaveBeenCalledExactlyOnceWith("/example text", pasted);
});

it.each(["text", "resize", "failure"])("discards stale %s results without touching the next input", async (step) => {
	let current = true;
	const host = pasteHost({ pendingClipboardImages: [], clipboardImageCounter: 0 }, () => current, true);
	if (step === "text") {
		vi.mocked(readClipboardImage).mockResolvedValueOnce(null);
		vi.mocked(readClipboardText).mockImplementationOnce(async () => {
			current = false;
			return "old text";
		});
	} else if (step === "resize") {
		vi.mocked(readClipboardImage).mockResolvedValueOnce(image);
		vi.mocked(resizeImage).mockImplementationOnce(async () => {
			current = false;
			return null;
		});
	} else {
		vi.mocked(readClipboardImage).mockImplementationOnce(async () => {
			current = false;
			throw new Error("clipboard unavailable");
		});
	}
	await handleClipboardImagePaste(host);
	expect(current).toBe(false);
	expect(host.ui.pasteText).not.toHaveBeenCalled();
	expect(host.ui.requestRender).not.toHaveBeenCalled();
	expect(host.showWarning).not.toHaveBeenCalled();
	expect(host.imageStore?.write).not.toHaveBeenCalled();
	expect(host.pendingClipboardImages).toEqual([]);
});

it("leaves the reopened custom answer's paste and queued submit intact when an abandoned read settles", async () => {
	const first = Promise.withResolvers<ClipboardImage | null>();
	const second = Promise.withResolvers<ClipboardImage | null>();
	vi.mocked(readClipboardImage).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
	const pastes: Promise<void>[] = [];
	const finish = vi.fn();
	const dialog = new AskQuestionDialog({
		questions: [
			{
				id: "where",
				header: "Where",
				question: "Where is it?",
				options: [
					{ label: "Left", description: "West" },
					{ label: "Right", description: "East" },
				],
			},
		],
		theme,
		keybindings: new KeybindingsManager({
			"tui.select.down": "d",
			"tui.select.confirm": "c",
			"app.clipboard.pasteImage": "p",
			"tui.select.cancel": "x",
			"tui.input.submit": "s",
		}),
		requestRender: vi.fn(),
		finish,
		clipboard: { blockImages: false, autoResizeImages: false },
		pasteClipboardImage: (host) => {
			const paste = handleClipboardImagePaste(host);
			pastes.push(paste);
			return paste;
		},
	});
	// Choose Other, paste and cancel. Reopen Other, paste again and submit before either read settles.
	for (const key of "ddcpxcps") dialog.handleInput(key);
	expect(pastes).toHaveLength(2);
	first.resolve(image);
	await pastes[0];
	expect(finish).not.toHaveBeenCalled();
	second.resolve({ ...image, bytes: Uint8Array.of(2) });
	await pastes[1];
	expect(finish).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			answers: [expect.objectContaining({ custom: "[Attachment #1]" })],
			imageContents: [{ type: "image", data: "Ag==", mimeType: image.mimeType }],
		}),
	);
});

it("resolves unique references in mention order and skips a damaged latest image within the session", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-reference-"));
	try {
		const context = { agentDir: directory, cwd: directory, directory };
		const store = new SessionImageStore({ ...context, sessionId: "current" });
		store.write(Uint8Array.of(1), "image/png");
		const second = store.write(Uint8Array.of(2), "image/png");
		new SessionImageStore({ ...context, sessionId: "other" }).write(Uint8Array.of(3), "image/png");
		expect(store.resolveReferences("image #2, image #1, image #2").map((image) => image.data)).toEqual([
			"Ag==",
			"AQ==",
		]);
		writeFileSync(second.path, Uint8Array.of(4));
		expect(store.read(2)).toBeUndefined();
		expect(store.readLatest()?.sequence).toBe(1);
		expect(store.resolveReferences("the latest image")[0]?.data).toBe("AQ==");
		truncateSync(second.path, 50 * 1024 * 1024 + 1);
		expect(store.read(2, undefined, basename(second.path))).toBeUndefined();
		expect(store.readLatest()?.sequence).toBe(1);
		expect(() => store.write(Uint8Array.of(4), "image/bmp")).toThrow("Unsupported image MIME type");
		const jpeg = store.write(Uint8Array.of(4), "IMAGE/JPEG; profile=RGB");
		expect(jpeg.path.endsWith(".jpg")).toBe(true);
		expect(store.read(jpeg.sequence)?.mimeType).toBe("image/jpeg");
		expect(store.retainContent({ type: "image", data: "BA==", mimeType: "image/jpeg" }, jpeg.sequence).sequence).toBe(
			jpeg.sequence,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
