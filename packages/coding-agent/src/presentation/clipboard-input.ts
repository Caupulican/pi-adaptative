/**
 * Clipboard-image paste and user-input assembly extracted from interactive-mode.
 *
 * `handleClipboardImagePaste` reads an image off the clipboard, labels it, and
 * queues it for the next submission; `takeClipboardImagesForText` drains the
 * queued images whose labels survive in the submitted text; and
 * `buildUserInputSubmission` pairs the text with those images. They mutate the
 * pending-image queue/counter through a `ClipboardInputHost` seam;
 * interactive-mode keeps thin wrappers.
 */

import type { ImageContent } from "@caupulican/pi-ai";
import { carryTextRanges, type EditorComponent, pasteIntoEditor, type TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../core/language/interface-text.ts";
import type { OwnerWords } from "../core/learning/owner-evidence-ledger.ts";
import { type SessionImageStore, sessionImageContent } from "../core/storage/session-image-store.ts";
import { readClipboardText } from "../utils/clipboard.ts";
import { readClipboardImage } from "../utils/clipboard-image.ts";
import { formatDimensionNote, resizeImage } from "../utils/image-resize.ts";

export type UserInputSubmission = OwnerWords & {
	/** An addressed message or explicit follow-up cannot turn into an extension command. */
	processSlashCommands?: false;
	expandPromptTemplates?: false;
	images?: ImageContent[];
};

export type PendingClipboardImage = {
	label: string;
	content: ImageContent;
};

export interface ClipboardQueueState {
	pendingClipboardImages: PendingClipboardImage[];
	clipboardImageCounter: number;
}

export interface ClipboardQueueHost extends ClipboardQueueState {
	readonly clipboardImageStore?: Pick<SessionImageStore, "resolveReferences">;
}

export interface ClipboardInputHost extends ClipboardQueueHost {
	/** The originating session and input still own this paste. */
	isCurrent(): boolean;
	readonly editor: Pick<EditorComponent, "handleInput" | "insertTextAtCursor" | "pasteText">;
	readonly ui: Pick<TUI, "requestRender" | "pasteText">;
	readonly autoResizeImages: boolean;
	readonly blockImages: boolean;
	readonly blockImagesReason?: string;
	readonly imageStore?: Pick<SessionImageStore, "write">;
	showStatus(message: string): void;
	showWarning(message: string): void;
}

export interface BuildSubmissionHost {
	takeClipboardImagesForText(text: string): ImageContent[] | undefined;
}

export function bindClipboardQueue(
	state: ClipboardQueueState,
	controls: Omit<ClipboardInputHost, keyof ClipboardQueueHost>,
): ClipboardInputHost;
export function bindClipboardQueue<TControls extends object>(
	state: ClipboardQueueState,
	controls: TControls,
): ClipboardQueueHost & TControls;
export function bindClipboardQueue<TControls extends object>(
	state: ClipboardQueueState,
	controls: TControls,
): ClipboardQueueHost & TControls {
	return {
		...controls,
		get pendingClipboardImages() {
			return state.pendingClipboardImages;
		},
		set pendingClipboardImages(value) {
			state.pendingClipboardImages = value;
		},
		get clipboardImageCounter() {
			return state.clipboardImageCounter;
		},
		set clipboardImageCounter(value) {
			state.clipboardImageCounter = value;
		},
	};
}

export async function handleClipboardImagePaste(host: ClipboardInputHost): Promise<void> {
	try {
		const image = await readClipboardImage();
		if (!host.isCurrent()) return;
		if (!image) {
			const text = await readClipboardText();
			if (!host.isCurrent()) return;
			if (text) {
				if (typeof host.ui.pasteText !== "function" || !host.ui.pasteText(text)) {
					pasteIntoEditor(host.editor, text);
				}
				host.ui.requestRender();
			}
			return;
		}
		if (host.blockImages) {
			host.showWarning(host.blockImagesReason ?? interfaceText().labels.paste.blocked);
			return;
		}

		let bytes = image.bytes;
		let mimeType = image.mimeType.split(";")[0]?.trim().toLowerCase() || image.mimeType;
		let dimensionNote: string | undefined;
		if (host.autoResizeImages) {
			const resized = await resizeImage(bytes, mimeType);
			if (!host.isCurrent()) return;
			if (!resized) {
				host.showWarning(interfaceText().labels.paste.notResizable);
				return;
			}
			bytes = Buffer.from(resized.data, "base64");
			mimeType = resized.mimeType;
			dimensionNote = formatDimensionNote(resized);
		}

		let storedSequence: number | undefined;
		try {
			storedSequence = host.imageStore?.write(bytes, mimeType).sequence;
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			host.showWarning(interfaceText().labels.paste.storeFailed(message));
		}
		const label = storedSequence === undefined ? nextClipboardImageLabel(host) : `[Image #${storedSequence}]`;
		if (storedSequence !== undefined) host.clipboardImageCounter = storedSequence;
		host.pendingClipboardImages.push({ label, content: sessionImageContent({ bytes, mimeType }) });

		host.editor.insertTextAtCursor?.(`${label}${dimensionNote ? ` ${dimensionNote}` : ""} `);
		const sizeKiB = Math.max(1, Math.ceil(bytes.byteLength / 1024));
		host.showStatus(
			interfaceText().labels.paste.attached(label, mimeType.slice("image/".length).toUpperCase(), sizeKiB),
		);
		host.ui.requestRender();
	} catch (error: unknown) {
		if (!host.isCurrent()) return;
		const message = error instanceof Error ? error.message : String(error);
		host.showWarning(interfaceText().labels.paste.failed(message));
	}
}

function nextClipboardImageLabel(host: ClipboardQueueHost): string {
	if (host.pendingClipboardImages.length === 0) {
		host.clipboardImageCounter = 0;
	}
	host.clipboardImageCounter += 1;
	return `[Attachment #${host.clipboardImageCounter}]`;
}

export function takeClipboardImagesForText(host: ClipboardQueueHost, text: string): ImageContent[] | undefined {
	if (host.pendingClipboardImages.length === 0 && !host.clipboardImageStore) {
		return undefined;
	}

	const matched = host.pendingClipboardImages.filter((image) => text.includes(image.label));
	const images = matched.map((image) => image.content);
	// A pending label owns its bytes. Do not resolve it a second time through durable sequence lookup.
	const remainingText = matched.reduce((remaining, image) => remaining.split(image.label).join(""), text);
	for (const stored of host.clipboardImageStore?.resolveReferences(remainingText, {
		allowLatest: matched.length === 0,
	}) ?? []) {
		if (!images.some((image) => image.mimeType === stored.mimeType && image.data === stored.data))
			images.push(stored);
	}
	host.pendingClipboardImages = [];
	host.clipboardImageCounter = 0;
	return images.length > 0 ? images : undefined;
}

const IMAGE_LABEL = /\[(?:Image|Attachment) #(\d+)\]/g;

function imageLabelNumber(label: string): number {
	return Number(/\[(?:Image|Attachment) #(\d+)\]/.exec(label)?.[1] ?? 0);
}

function sameImage(stored: { mimeType: string; bytes: Uint8Array } | undefined, image: ImageContent): boolean {
	return (
		stored !== undefined &&
		stored.mimeType === image.mimeType &&
		Buffer.from(stored.bytes).equals(Buffer.from(image.data, "base64"))
	);
}

/** A queue host that can also give restored images a durable identity in the session image store. */
export interface ClipboardRestoreHost extends ClipboardQueueState {
	readonly clipboardImageStore?: Pick<SessionImageStore, "resolveReferences" | "retainContent" | "read">;
}

/**
 * `words` with every `from` replaced by `to`, one occurrence at a time so the pasted ranges follow each rename: a label
 * renamed inside pasted text stays pasted, one renamed in typed text stays typed.
 */
function renameCarrying(words: OwnerWords, from: string, to: string): OwnerWords {
	let { text, pasted } = words;
	for (let at = text.indexOf(from); at !== -1; at = text.indexOf(from, at + to.length)) {
		const next = `${text.slice(0, at)}${to}${text.slice(at + from.length)}`;
		if (pasted?.length) pasted = carryTextRanges(text, next, pasted, "pasted");
		text = next;
	}
	return pasted?.length ? { text, pasted } : { text };
}

/**
 * Hand restored inputs' images back to the pending clipboard queue, ahead of the editor's own
 * images (the restored text precedes the editor's text), under labels that resolve to exactly
 * those images when the text is submitted again. A label is kept when it already names these bytes
 * in the session image store, or names nothing yet; otherwise the store's own allocator gives the
 * image a sequence, and every reference to the old label in that input's text is renamed. The words
 * returned keep the ranges the owner pasted (`pasted`), carried through every rename.
 */
export function restoreClipboardImages(
	host: ClipboardRestoreHost,
	inputs: readonly UserInputSubmission[],
): OwnerWords[] {
	const store = host.clipboardImageStore;
	const restored: PendingClipboardImage[] = [];
	let storageUnavailable = false;
	const readStored = (label: string): ReturnType<SessionImageStore["read"]> => {
		if (!store || storageUnavailable || label.startsWith("[Attachment #")) return undefined;
		try {
			return store.read(imageLabelNumber(label));
		} catch {
			storageUnavailable = true;
			return undefined;
		}
	};
	const labelTaken = (label: string, image: ImageContent) =>
		[...restored, ...host.pendingClipboardImages].some(
			(pending) =>
				pending.label === label &&
				(pending.content.data !== image.data || pending.content.mimeType !== image.mimeType),
		) ||
		(label.startsWith("[Image #") &&
			((readStored(label) !== undefined && !sameImage(readStored(label), image)) || storageUnavailable));
	const localLabel = (): string =>
		`[Attachment #${
			Math.max(
				host.clipboardImageCounter,
				...[...restored, ...host.pendingClipboardImages].map((pending) => imageLabelNumber(pending.label)),
			) + 1
		}]`;
	const restoredWords = inputs.map((input) => {
		let words: OwnerWords = input.pasted?.length ? { text: input.text, pasted: input.pasted } : { text: input.text };
		const available = [...new Set([...words.text.matchAll(IMAGE_LABEL)].map((match) => match[0]))];
		for (const image of input.images ?? []) {
			let label =
				available.find((candidate) => sameImage(readStored(candidate), image) && !labelTaken(candidate, image)) ??
				available.find((candidate) => !labelTaken(candidate, image));
			if (label) {
				available.splice(available.indexOf(label), 1);
			} else {
				if (store && !storageUnavailable) {
					try {
						const candidate = `[Image #${store.retainContent(image).sequence}]`;
						if (!labelTaken(candidate, image)) label = candidate;
					} catch {
						storageUnavailable = true;
					}
				}
				// Local labels never alias the store's numeric references, even if storage is unavailable.
				label ??= localLabel();
				const replaced = available.shift();
				// A label appended after the text extends no pasted range: it is the host's, never pasted words.
				words = replaced ? renameCarrying(words, replaced, label) : { ...words, text: `${words.text} ${label}` };
			}
			restored.push({ label, content: image });
			host.clipboardImageCounter = Math.max(host.clipboardImageCounter, imageLabelNumber(label));
		}
		return words;
	});
	host.pendingClipboardImages = [...restored, ...host.pendingClipboardImages];
	return restoredWords;
}

export function buildUserInputSubmission(host: BuildSubmissionHost, text: string): UserInputSubmission {
	const images = host.takeClipboardImagesForText(text);
	return images ? { text, images } : { text };
}
