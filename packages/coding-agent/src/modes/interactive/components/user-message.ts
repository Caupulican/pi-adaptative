import {
	Container,
	collectTerminalRows,
	componentTerminalRows,
	isImageLine,
	joinTerminalRows,
	Markdown,
	type MarkdownTheme,
	type TerminalRows,
	visibleWidth,
} from "@caupulican/pi-tui";
import { getMarkdownTheme, theme } from "../../../presentation/theme-model.ts";
import { applyMarkdownTransform, type MarkdownTransformFn, type MarkdownTransformSlot } from "./markdown-transform.ts";
import { markPromptZone } from "./prompt-zone-rows.ts";

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	private transformMarkdown?: MarkdownTransformFn;
	private markdownSlot: MarkdownTransformSlot;
	private revision = 0;

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		transformMarkdown?: MarkdownTransformFn,
	) {
		super();
		this.transformMarkdown = transformMarkdown;
		const markdown = new Markdown(
			text,
			0,
			0,
			markdownTheme,
			{
				color: (content: string) => theme.fg("userMessageText", content),
			},
			{ preserveOrderedListMarkers: true },
		);
		this.markdownSlot = { component: markdown, rawText: text, messageType: "user" };
		this.addChild(markdown);
	}

	get renderRevision(): number {
		return this.revision;
	}

	override invalidate(): void {
		super.invalidate();
		this.revision++;
	}

	override render(width: number): string[] {
		return collectTerminalRows(this.renderRows(width));
	}

	renderRows(width: number): TerminalRows {
		if (this.transformMarkdown) {
			applyMarkdownTransform(this.markdownSlot, this.transformMarkdown, false, width);
		}
		// The host separates turns. Use the same inset as a reply, without spending two rows on padding.
		const inset = width >= 3;
		const inner = inset ? width - 2 : width;
		const rows = joinTerminalRows(this.children.map((child) => componentTerminalRows(child, inner)));
		const mark = inset ? theme.fg("accent", visibleWidth("▎") === 1 ? "▎" : ">") : "";
		return markPromptZone({
			length: rows.length,
			at(index) {
				const line = rows.at(index);
				if (line === undefined || isImageLine(line)) return line;
				return theme.bg("userMessageBg", inset ? `${index === 0 ? mark : " "}${line} ` : line);
			},
		});
	}
}
