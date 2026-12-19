/** Main and extension buffers share the same terminal handoff as direct file edits. */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { carryTextRanges, type EditorComponent, type TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../../core/language/interface-text.ts";
import { getAgentDir } from "../../core/storage/runtime-config.ts";
import { runExternalEditor } from "../../utils/external-editor-command.ts";
import { waitForStdinEvent } from "../../utils/stdin-events.ts";
import { getProcessWorkRun } from "../../utils/work-directory.ts";
import { editorWords } from "./components/custom-editor.ts";

export interface ExternalEditorHost {
	readonly editor: EditorComponent;
	readonly ui: Pick<TUI, "stop" | "start" | "requestRender">;
	readonly signal?: AbortSignal;
	showWarning?(message: string): void;
}

export function resolveEditorCommand(): string | undefined {
	return process.env.VISUAL || process.env.EDITOR;
}

async function withEditorTerminal<T>(ui: ExternalEditorHost["ui"], edit: () => Promise<T>): Promise<T> {
	try {
		ui.stop();
		return await edit();
	} finally {
		ui.start();
		ui.requestRender(true);
	}
}

export async function openExternalEditor(host: ExternalEditorHost): Promise<void> {
	const { editor, ui, signal } = host;
	if (signal?.aborted) return;
	const command = resolveEditorCommand();
	if (!command) {
		host.showWarning?.(interfaceText().queue.noEditor);
		return;
	}

	// Collapsed paste markers lose their backing text when setText replaces the buffer.
	const { text: original, pasted = [] } = editorWords(editor);
	await withEditorTerminal(ui, async () => {
		const tmpFile = path.join(
			getProcessWorkRun(getAgentDir(), "editors", "external").path,
			`pi-editor-${randomUUID()}.pi.md`,
		);
		let content: string;
		try {
			fs.writeFileSync(tmpFile, original, "utf-8");
			process.stdout.write(interfaceText().queue.launching(command));
			if ((await runExternalEditor(command, tmpFile)) !== 0 || signal?.aborted) return;
			content = fs.readFileSync(tmpFile, "utf-8").replace(/\n$/, "");
		} finally {
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Cleanup is best effort.
			}
		}
		editor.setText(content, carryTextRanges(original, content, pasted, "pasted"));
	});
}

export async function openEditorForPath(host: ExternalEditorHost, filePath: string): Promise<boolean> {
	const configured = resolveEditorCommand();
	const command = configured || "vi";
	return withEditorTerminal(host.ui, async () => {
		process.stdout.write(interfaceText().queue.launching(`${command} ${filePath}`));
		const status = await runExternalEditor(command, filePath);
		if (status === null) {
			const text = interfaceText().queue;
			process.stdout.write(configured ? text.launchFailed(command) : text.launchFailedFallback(command));
			process.stdout.write(`${text.setEditorVariable}\n`);
			process.stdout.write(text.absolutePath(filePath));
			// Closing stdin during shutdown also ends the wait.
			await waitForStdinEvent();
		}
		return status === 0;
	});
}
