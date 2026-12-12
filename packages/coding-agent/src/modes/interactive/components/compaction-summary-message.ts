import type { MarkdownTheme } from "@caupulican/pi-tui";
import type { CompactionSummaryMessage } from "../../../kernel/index.ts";
import { getMarkdownTheme } from "../../../presentation/theme-model.ts";
import { ExpandableMarkdownMessageComponent, summarySource } from "./expandable-markdown-message.ts";

/**
 * Component that renders a compaction message with collapsed/expanded state.
 * Uses same background color as custom messages for visual consistency.
 */
export class CompactionSummaryMessageComponent extends ExpandableMarkdownMessageComponent {
	override get renderRevision(): number {
		return this.revision;
	}

	constructor(message: CompactionSummaryMessage, markdownTheme: MarkdownTheme = getMarkdownTheme()) {
		super(summarySource(message), markdownTheme);
	}
}
