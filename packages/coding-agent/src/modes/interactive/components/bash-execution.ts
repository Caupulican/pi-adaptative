/**
 * Component for displaying bash command execution with streaming output.
 */

import { Container, Loader, Spacer, Text, type TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { formatCollapsedToolOutputHint } from "../../../core/tools/render-utils.ts";
import type { BashResult } from "../../../core/tools/schemas/bash.ts";
import { type TruncationResult, truncateTail } from "../../../kernel/node.ts";
import { keyHint, keyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { DynamicBorder } from "./dynamic-border.ts";

export class BashExecutionComponent extends Container {
	private readonly command: string;
	private readonly commandColor: (text: string) => string;
	private output = "";
	private endedWithCR = false;
	private omittedNewline = false;
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private loader: Loader;
	private truncated = false;
	private fullOutputPath?: string;
	private expanded = false;
	private contentContainer: Container;
	private workbenchPreview?: Text;

	constructor(command: string, ui: TUI, excludeFromContext = false) {
		super();
		this.command = command;

		// Use dim border for excluded-from-context commands (!! prefix)
		const colorKey = excludeFromContext ? "dim" : "bashMode";
		this.commandColor = (str) => theme.fg(colorKey, str);

		// Add spacer
		this.addChild(new Spacer(1));

		// Top border
		this.addChild(new DynamicBorder(this.commandColor));

		// Content container (holds dynamic content between borders)
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		// Loader
		this.loader = new Loader(
			ui,
			this.commandColor,
			(text) => theme.fg("muted", text),
			interfaceText().conversation.bashRunning(keyText("tui.select.cancel")), // Plain text for loader
		);
		this.updateDisplay();

		// Bottom border
		this.addChild(new DynamicBorder(this.commandColor));
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	appendOutput(chunk: string): void {
		const clean = stripAnsi(chunk);
		if (!clean) return;
		const next = this.endedWithCR && clean.startsWith("\n") ? clean.slice(1) : clean;
		this.endedWithCR = clean.endsWith("\r");
		if (!next) return;
		// A truncated tail omits the final newline. Restore it only when another chunk follows.
		const text = this.output + (this.omittedNewline ? "\n" : "") + next.replace(/\r\n?/g, "\n");
		const retained = truncateTail(text);
		this.output = retained.content;
		this.omittedNewline = retained.truncated && text.endsWith("\n");
		this.truncated ||= retained.truncated;
		this.updateDisplay();
	}

	setComplete(
		exitCode: number | undefined,
		cancelled: boolean,
		truncationResult?: TruncationResult | BashResult,
		fullOutputPath?: string,
	): void {
		this.exitCode = exitCode;
		this.status = cancelled
			? "cancelled"
			: exitCode !== 0 && exitCode !== undefined && exitCode !== null
				? "error"
				: "complete";
		this.truncated ||= truncationResult?.truncated ?? false;
		this.fullOutputPath = fullOutputPath;

		// Stop loader
		this.loader.stop();

		this.updateDisplay();
	}

	private updateDisplay(): void {
		this.workbenchPreview = undefined;
		this.contentContainer.clear();

		// Command header
		const header = new Text(this.commandColor(theme.bold(`$ ${this.command}`)), 1, 0);
		this.contentContainer.addChild(header);

		// Output
		if (this.output) {
			if (this.expanded) {
				// Show all lines
				const displayText = this.output
					.split("\n")
					.map((line) => theme.fg("muted", line))
					.join("\n");
				this.contentContainer.addChild(new Text(`\n${displayText}`, 1, 0));
			} else {
				this.contentContainer.addChild(new Text(formatCollapsedToolOutputHint(theme), 1, 0));
			}
		}

		// Loader or status
		if (this.status === "running") {
			this.contentContainer.addChild(this.loader);
		} else {
			const statusParts: string[] = [];

			if (this.expanded && this.output) {
				statusParts.push(`(${keyHint("app.tools.expand", interfaceText().conversation.toCollapse)})`);
			}

			if (this.status === "cancelled") {
				statusParts.push(theme.fg("warning", interfaceText().conversation.bashCancelled));
			} else if (this.status === "error") {
				statusParts.push(theme.fg("error", interfaceText().conversation.bashExit(this.exitCode as number)));
			}

			// Add truncation warning (context truncation, not preview truncation)
			if (this.truncated && this.fullOutputPath) {
				statusParts.push(
					theme.fg("warning", interfaceText().conversation.bashOutputTruncated(this.fullOutputPath)),
				);
			}

			if (statusParts.length > 0) {
				this.contentContainer.addChild(new Text(`\n${statusParts.join("\n")}`, 1, 0));
			}
		}
	}

	/**
	 * Get the bounded output tail retained for display and BashExecutionMessage rendering.
	 * The execution controller owns any full-output artifact path.
	 */
	getOutput(): string {
		return this.output;
	}

	/** Independent bounded view of the same command; does not toggle the full transcript. */
	getWorkbenchPreview(): Text {
		const text = interfaceText().conversation;
		this.workbenchPreview ??= new Text(
			this.commandColor(`$ ${this.command}`) +
				"\n" +
				this.output.split("\n").slice(-12).join("\n") +
				"\n" +
				theme.fg(
					this.status === "error" ? "error" : "muted",
					this.status === "running"
						? text.bashRunningState
						: this.status === "cancelled"
							? text.bashCancelledState
							: text.bashExitState(this.exitCode),
				),
			0,
			0,
		);
		return this.workbenchPreview;
	}

	/**
	 * Get the command that was executed.
	 */
	getCommand(): string {
		return this.command;
	}
}
