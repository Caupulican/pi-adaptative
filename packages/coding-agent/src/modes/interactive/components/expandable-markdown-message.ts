import { Box, Markdown, type MarkdownTheme, Spacer, Text } from "@caupulican/pi-tui";
import { interfaceLanguage, interfaceText } from "../../../core/language/interface-text.ts";
import type { BranchSummaryMessage, CompactionSummaryMessage } from "../../../kernel/index.ts";
import { keyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { renderTitleBadge, type TitleBadgeSegment } from "../../../presentation/tool-title.ts";

export function beginNotice(box: Box, label: string, separateBody: boolean, details?: TitleBadgeSegment[]): void {
	box.clear();
	box.addChild(new Text(renderTitleBadge(theme, { label, details }), 0, 0));
	if (details === undefined && separateBody) box.addChild(new Spacer(1));
}

export function noticeMarkdown(body: string, markdownTheme: MarkdownTheme): Markdown {
	return new Markdown(body, 0, 0, markdownTheme, { color: (text) => theme.fg("customMessageText", text) });
}

export interface ExpandableMarkdownMessageOptions {
	label: string;
	expandedMarkdown: () => string;
	collapsedSegments?: TitleBadgeSegment[];
	collapsedDetails?: TitleBadgeSegment[];
	separateBody: boolean;
}

/** How a notice draws: its badge label, its expanded body and its collapsed line, read again at every draw. */
export type ExpandableMarkdownMessageSource = () => ExpandableMarkdownMessageOptions;

export function summarySource(
	message: BranchSummaryMessage | CompactionSummaryMessage,
): ExpandableMarkdownMessageSource {
	const tokens = message.role === "compactionSummary" ? message.tokensBefore.toLocaleString() : undefined;
	return () => {
		const text = interfaceText().conversation;
		return {
			label: tokens === undefined ? text.branchLabel : text.compactionLabel,
			expandedMarkdown: () => {
				const title = tokens === undefined ? text.branchSummaryTitle : text.compactedFrom(tokens);
				return [`**${title}**\n\n`, message.summary].join("");
			},
			collapsedSegments: [
				{
					text: tokens === undefined ? text.branchSummaryOpen : text.compactedFromOpen(tokens),
					color: "customMessageText",
				},
				{ text: keyText("app.tools.expand"), color: "dim" },
				{ text: text.toExpandParen, color: "customMessageText" },
			],
			separateBody: true,
		};
	};
}

/** Shared expansion, invalidation, and themed rendering lifecycle for transcript markdown notices. */
export class ExpandableMarkdownMessageComponent extends Box {
	private expanded = false;
	private expandedMarkdown?: { language: string; body: string };
	private readonly markdownTheme: MarkdownTheme;
	private readonly options: ExpandableMarkdownMessageSource;
	protected revision = 0;

	constructor(options: ExpandableMarkdownMessageSource, markdownTheme: MarkdownTheme) {
		super(1, 1, (text) => theme.bg("customMessageBg", text));
		this.options = options;
		this.markdownTheme = markdownTheme;
		this.updateDisplay();
	}

	get renderRevision(): number {
		return this.revision;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded !== expanded) {
			this.expanded = expanded;
			this.revision++;
			this.updateDisplay();
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.revision++;
		this.updateDisplay();
	}

	private updateDisplay(): void {
		const options = this.options();
		const details = this.expanded ? undefined : options.collapsedDetails;
		beginNotice(this, options.label, options.separateBody, details);
		if (details !== undefined) return;

		if (this.expanded) {
			const language = interfaceLanguage();
			if (this.expandedMarkdown?.language !== language)
				this.expandedMarkdown = { language, body: options.expandedMarkdown() };
			this.addChild(noticeMarkdown(this.expandedMarkdown.body, this.markdownTheme));
			return;
		}

		if (options.collapsedSegments !== undefined) {
			const text = options.collapsedSegments
				.map((segment) => {
					const raw = String(segment.text ?? "");
					return segment.color === undefined ? raw : theme.fg(segment.color, raw);
				})
				.join("");
			this.addChild(new Text(text, 0, 0));
		}
	}
}
