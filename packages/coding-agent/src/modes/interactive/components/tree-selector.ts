import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	Input,
	listNavigationIndex,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@caupulican/pi-tui";
import {
	buildActivePathIds,
	buildTreePrefix,
	extractTextContent,
	type FlatSessionTreeNode,
	flattenSessionTree,
	formatTreeToolCall,
	hasTextContent,
	recalculateVisibleTreeLayout,
} from "../../../core/export-html/session-tree-foundations.mjs";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { type TreeFilterMode as FilterMode, TREE_FILTER_MODES } from "../../../core/settings/settings-schema.ts";
import { isProactiveDeclineText } from "../../../kernel/message-phase.ts";
import { isSessionLifecycleEntry, type SessionTreeNode } from "../../../kernel/node.ts";
import { isInternalParentPrompt } from "../../../kernel/session/parent-input-custom-types.ts";
import { keyHint, keyText } from "../../../presentation/keybinding-hints.ts";
import { isModelFacingText, plainLabel } from "../../../presentation/plain-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { renderTitleBadge } from "../../../presentation/tool-title.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { finishHistorySelector, getCenteredVisibleRange, historyChoicePrefix } from "./selector-list.ts";

type FlatNode = FlatSessionTreeNode<SessionTreeNode>;

function shortenTreePath(path: string): string {
	const home = process.env.HOME || process.env.USERPROFILE || "";
	return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

export type { FilterMode };

const FILTER_KEYS = {
	default: "app.tree.filter.default",
	"no-tools": "app.tree.filter.noTools",
	"user-only": "app.tree.filter.userOnly",
	"labeled-only": "app.tree.filter.labeledOnly",
	all: "app.tree.filter.all",
} as const;

/**
 * Tree list component with selection and ASCII art visualization
 */
/** Tool call info for lookup */
interface ToolCallInfo {
	name: string;
	arguments: Record<string, unknown>;
}

class TreeList implements Component {
	private flatNodes: FlatNode[] = [];
	private filteredNodes: FlatNode[] = [];
	private selectedIndex = 0;
	private currentLeafId: string | null;
	private readonly maxVisibleLines: number;
	private pageRows: number;
	private filterMode: FilterMode = "default";
	private searchQuery = "";
	private toolCallMap: Map<string, ToolCallInfo> = new Map();
	private readonly internalReplies = new Set<string>();
	private showLabelTimestamps = false;
	private activePathIds: Set<string> = new Set();
	private visibleParentMap: Map<string, string | null> = new Map();
	private visibleChildrenMap: Map<string | null, string[]> = new Map();
	private lastSelectedId: string | null = null;
	private foldedNodes: Set<string> = new Set();

	public onSelect?: (entryId: string) => void;
	public onCancel?: () => void;
	public onLabelEdit?: (entryId: string, currentLabel: string | undefined) => void;

	constructor(
		tree: SessionTreeNode[],
		currentLeafId: string | null,
		maxVisibleLines: number,
		initialSelectedId?: string,
		initialFilterMode?: FilterMode,
		isProactiveEntry?: (entryId: string) => boolean,
	) {
		this.currentLeafId = currentLeafId;
		this.maxVisibleLines = maxVisibleLines;
		this.pageRows = maxVisibleLines;
		this.filterMode = initialFilterMode ?? "default";
		this.flatNodes = flattenSessionTree(tree, currentLeafId ? new Set([currentLeafId]) : new Set());
		this.indexMessages(isProactiveEntry);
		this.buildActivePath();
		this.applyFilter();

		// Start with initialSelectedId if provided, otherwise current leaf
		const targetId = initialSelectedId ?? currentLeafId;
		this.selectedIndex = this.findNearestVisibleIndex(targetId);
		this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? null;
	}

	/**
	 * Find the index of the nearest visible entry, walking up the parent chain if needed.
	 * Returns the index in filteredNodes, or the last index as fallback.
	 */
	private findNearestVisibleIndex(entryId: string | null): number {
		if (this.filteredNodes.length === 0) return 0;

		// Build a map for parent lookup
		const entryMap = new Map<string, FlatNode>();
		for (const flatNode of this.flatNodes) {
			entryMap.set(flatNode.node.entry.id, flatNode);
		}

		// Build a map of visible entry IDs to their indices in filteredNodes
		const visibleIdToIndex = new Map<string, number>(this.filteredNodes.map((node, i) => [node.node.entry.id, i]));

		// Walk from entryId up to root, looking for a visible entry
		let currentId = entryId;
		while (currentId !== null) {
			const index = visibleIdToIndex.get(currentId);
			if (index !== undefined) return index;
			const node = entryMap.get(currentId);
			if (!node) break;
			currentId = node.node.entry.parentId ?? null;
		}

		// Fallback: last visible entry
		return this.filteredNodes.length - 1;
	}

	/** Build the set of entry IDs on the path from root to current leaf */
	private buildActivePath(): void {
		const entryById = new Map<string, SessionTreeNode["entry"]>();
		for (const flatNode of this.flatNodes) {
			entryById.set(flatNode.node.entry.id, flatNode.node.entry);
		}
		this.activePathIds = this.currentLeafId ? buildActivePathIds(entryById, this.currentLeafId) : new Set();
	}

	private indexMessages(isProactiveEntry?: (entryId: string) => boolean): void {
		this.toolCallMap.clear();
		for (const flatNode of this.flatNodes) {
			const entry = flatNode.node.entry;
			if (entry.type === "message" && entry.message.role === "assistant") {
				if (isProactiveDeclineText(entry.message) && isProactiveEntry?.(entry.id))
					this.internalReplies.add(entry.id);
				const content = (entry.message as { content?: unknown }).content;
				if (Array.isArray(content)) {
					for (const block of content) {
						if (typeof block === "object" && block !== null && "type" in block && block.type === "toolCall") {
							const tc = block as { id: string; name: string; arguments: Record<string, unknown> };
							this.toolCallMap.set(tc.id, { name: tc.name, arguments: tc.arguments });
						}
					}
				}
			}
		}
	}

	private applyFilter(): void {
		// Update lastSelectedId only when we have a valid selection (non-empty list)
		// This preserves the selection when switching through empty filter results
		if (this.filteredNodes.length > 0) {
			this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? this.lastSelectedId;
		}

		const searchTokens = this.searchQuery.toLowerCase().split(/\s+/).filter(Boolean);

		this.filteredNodes = this.flatNodes.filter((flatNode) => {
			const entry = flatNode.node.entry;
			if (isInternalParentPrompt(entry) || this.internalReplies.has(entry.id)) return false;
			const isCurrentLeaf = entry.id === this.currentLeafId;

			// Skip assistant messages with only tool calls (no text) unless error/aborted
			// Always show current leaf so active position is visible
			if (entry.type === "message" && entry.message.role === "assistant" && !isCurrentLeaf) {
				const msg = entry.message as { stopReason?: string; content?: unknown };
				const hasText = hasTextContent(msg.content);
				const isErrorOrAborted = msg.stopReason && msg.stopReason !== "stop" && msg.stopReason !== "toolUse";
				// Only hide if no text AND not an error/aborted message
				if (!hasText && !isErrorOrAborted) {
					return false;
				}
			}

			// Apply filter mode
			let passesFilter = true;
			// Entry types hidden in default view (settings/bookkeeping)
			const isLifecycleEntry = isSessionLifecycleEntry(entry);
			const isSettingsEntry =
				entry.type === "label" ||
				entry.type === "custom" ||
				entry.type === "model_change" ||
				entry.type === "thinking_level_change" ||
				entry.type === "session_info" ||
				isLifecycleEntry;

			switch (this.filterMode) {
				case "user-only":
					// Just user messages
					passesFilter = entry.type === "message" && entry.message.role === "user";
					break;
				case "no-tools":
					// Default minus tool results
					passesFilter = !isSettingsEntry && !(entry.type === "message" && entry.message.role === "toolResult");
					break;
				case "labeled-only":
					// Just labeled entries
					passesFilter = !isLifecycleEntry && flatNode.node.label !== undefined;
					break;
				case "all":
					// Show all user-facing entries; lifecycle records remain internal bookkeeping.
					passesFilter = !isLifecycleEntry;
					break;
				default:
					// Default mode: hide settings/bookkeeping entries
					passesFilter = !isSettingsEntry;
					break;
			}

			if (!passesFilter) return false;

			// Apply search filter
			if (searchTokens.length > 0) {
				const nodeText = this.getSearchableText(flatNode.node).toLowerCase();
				return searchTokens.every((token) => nodeText.includes(token));
			}

			return true;
		});

		// Filter out descendants of folded nodes.
		if (this.foldedNodes.size > 0) {
			const skipSet = new Set<string>();
			for (const flatNode of this.flatNodes) {
				const { id, parentId } = flatNode.node.entry;
				if (parentId != null && (this.foldedNodes.has(parentId) || skipSet.has(parentId))) {
					skipSet.add(id);
				}
			}
			this.filteredNodes = this.filteredNodes.filter((flatNode) => !skipSet.has(flatNode.node.entry.id));
		}

		// Recalculate visual structure (indent, connectors, gutters) based on visible tree
		const layout = recalculateVisibleTreeLayout(this.filteredNodes, this.flatNodes);
		this.visibleParentMap = layout.visibleParent;
		this.visibleChildrenMap = layout.visibleChildren;

		// Try to preserve cursor on the same node, or find nearest visible ancestor
		if (this.lastSelectedId) {
			this.selectedIndex = this.findNearestVisibleIndex(this.lastSelectedId);
		} else if (this.selectedIndex >= this.filteredNodes.length) {
			// Clamp index if out of bounds
			this.selectedIndex = Math.max(0, this.filteredNodes.length - 1);
		}

		// Update lastSelectedId to the actual selection (may have changed due to parent walk)
		if (this.filteredNodes.length > 0) {
			this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? this.lastSelectedId;
		}
	}

	/** Get searchable text content from a node */
	private getSearchableText(node: SessionTreeNode): string {
		const entry = node.entry;
		const words = interfaceText().selectors.tree;
		const parts: string[] = [];

		if (node.label) {
			parts.push(node.label);
		}

		switch (entry.type) {
			case "message": {
				const msg = entry.message;
				parts.push(msg.role);
				if ("content" in msg && msg.content) {
					parts.push(extractTextContent(msg.content, 200));
				}
				if (msg.role === "bashExecution") {
					const bashMsg = msg as { command?: string };
					if (bashMsg.command) parts.push(bashMsg.command);
				}
				break;
			}
			case "custom_message": {
				parts.push(plainLabel(entry.customType));
				if (typeof entry.content === "string") {
					parts.push(entry.content);
				} else {
					parts.push(extractTextContent(entry.content, 200));
				}
				break;
			}
			case "compaction":
				parts.push(words.compaction);
				break;
			case "branch_summary":
				parts.push(words.branchSummary, entry.summary);
				break;
			case "session_info":
				parts.push(words.sessionTitle);
				if (entry.name) parts.push(entry.name);
				break;
			case "model_change":
				parts.push(words.modelChange, entry.modelId);
				break;
			case "thinking_level_change":
				parts.push(words.thinkingChange, entry.thinkingLevel);
				break;
			case "custom":
				parts.push(words.record, plainLabel(entry.customType));
				break;
			case "label":
				parts.push(words.label, entry.label ?? "");
				break;
		}

		return parts.join(" ");
	}

	invalidate(): void {}

	getSearchQuery(): string {
		return this.searchQuery;
	}

	getSelectedNode(): SessionTreeNode | undefined {
		return this.filteredNodes[this.selectedIndex]?.node;
	}

	/** Full (untruncated) copyable text for the highlighted entry, or undefined when it has none. */
	getSelectedCopyText(): string | undefined {
		const entry = this.getSelectedNode()?.entry;
		if (!entry) return undefined;

		let text: string | undefined;
		switch (entry.type) {
			case "message": {
				const msg = entry.message;
				if ("content" in msg && msg.content) text = extractTextContent(msg.content);
				break;
			}
			case "custom_message":
				text = typeof entry.content === "string" ? entry.content : extractTextContent(entry.content);
				break;
			case "branch_summary":
				text = entry.summary;
				break;
		}

		text = text?.trim();
		return text ? text : undefined;
	}

	updateNodeLabel(entryId: string, label: string | undefined, labelTimestamp?: string): void {
		for (const flatNode of this.flatNodes) {
			if (flatNode.node.entry.id === entryId) {
				flatNode.node.label = label;
				flatNode.node.labelTimestamp = label ? (labelTimestamp ?? new Date().toISOString()) : undefined;
				break;
			}
		}
	}

	private getStatusLabels(): string {
		const words = interfaceText().selectors.tree;
		let labels = "";
		switch (this.filterMode) {
			case "no-tools":
				labels += words.statusNoTools;
				break;
			case "user-only":
				labels += words.statusUserOnly;
				break;
			case "labeled-only":
				labels += words.statusLabeled;
				break;
			case "all":
				labels += words.statusAll;
				break;
		}
		if (this.showLabelTimestamps) {
			labels += words.statusLabelTimestamps;
		}
		return labels;
	}

	render(width: number, height?: number): string[] {
		const lines: string[] = [];
		const showStatus = height === undefined || height >= 3;
		this.pageRows = height === undefined ? this.maxVisibleLines : Math.max(1, height - Number(showStatus));

		if (this.filteredNodes.length === 0) {
			const words = interfaceText().selectors.tree;
			const clearSearchKey = keyText("tui.editor.deleteCharBackward");
			const resetKey = keyText(FILTER_KEYS.all);
			lines.push(truncateToWidth(theme.fg("muted", words.empty), width));
			lines.push(
				truncateToWidth(theme.fg("dim", words.emptyHints(clearSearchKey, resetKey, this.getStatusLabels())), width),
			);
			return lines.slice(0, height);
		}

		const { startIndex, endIndex } = getCenteredVisibleRange(
			this.selectedIndex,
			this.filteredNodes.length,
			this.pageRows,
		);

		for (let i = startIndex; i < endIndex; i++) {
			const flatNode = this.filteredNodes[i];
			const entry = flatNode.node.entry;
			const isSelected = i === this.selectedIndex;

			// Build line: cursor + prefix + path marker + label + content
			const isFolded = this.foldedNodes.has(entry.id);
			const branchMiddle = isFolded ? "⊞" : this.isFoldable(entry.id) ? "⊟" : "─";
			const prefix = historyChoicePrefix(isSelected, width, buildTreePrefix(flatNode, branchMiddle));

			// Fold marker for nodes without connectors (roots)
			const showsFoldInConnector = flatNode.showConnector && !flatNode.isVirtualRootChild;
			const foldMarker = isFolded && !showsFoldInConnector ? theme.fg("accent", "⊞ ") : "";

			// Active path marker - shown right before the entry text
			const isOnActivePath = this.activePathIds.has(entry.id);
			const pathMarker = isOnActivePath ? theme.fg("accent", "• ") : "";

			const label = flatNode.node.label ? theme.fg("warning", `[${flatNode.node.label}] `) : "";
			const labelTimestamp =
				this.showLabelTimestamps && flatNode.node.label && flatNode.node.labelTimestamp
					? theme.fg("muted", `${this.formatLabelTimestamp(flatNode.node.labelTimestamp)} `)
					: "";
			const content = this.getEntryDisplayText(flatNode.node, isSelected);

			let line = prefix + foldMarker + pathMarker + label + labelTimestamp + content;
			if (isSelected) {
				line = theme.bg("selectedBg", line);
			}
			lines.push(truncateToWidth(line, width));
		}

		if (showStatus)
			lines.push(
				truncateToWidth(
					theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredNodes.length})${this.getStatusLabels()}`),
					width,
				),
			);

		return lines;
	}

	private getEntryDisplayText(node: SessionTreeNode, isSelected: boolean): string {
		const entry = node.entry;
		const words = interfaceText().selectors.tree;
		let result: string;

		const normalize = (s: string) => s.replace(/[\n\t]/g, " ").trim();

		switch (entry.type) {
			case "message": {
				const msg = entry.message;
				const role = msg.role;
				if (role === "user") {
					const msgWithContent = msg as { content?: unknown };
					const rawContent = entry.turnOrigin?.shown ?? extractTextContent(msgWithContent.content, 200);
					const shown =
						entry.ownerInputId === undefined &&
						entry.turnOrigin?.shown === undefined &&
						isModelFacingText(rawContent)
							? interfaceText().conversation.modelFacingDetails
							: rawContent;
					result = theme.fg("accent", words.roleUser) + normalize(shown);
				} else if (role === "assistant") {
					const msgWithContent = msg as { content?: unknown; stopReason?: string; errorMessage?: string };
					const textContent = normalize(extractTextContent(msgWithContent.content, 200));
					if (textContent) {
						result = theme.fg("success", words.roleAssistant) + textContent;
					} else if (msgWithContent.stopReason === "aborted") {
						result = theme.fg("success", words.roleAssistant) + theme.fg("muted", words.aborted);
					} else if (msgWithContent.errorMessage) {
						const errMsg = normalize(msgWithContent.errorMessage).slice(0, 80);
						result = theme.fg("success", words.roleAssistant) + theme.fg("error", errMsg);
					} else {
						result = theme.fg("success", words.roleAssistant) + theme.fg("muted", words.noContent);
					}
				} else if (role === "toolResult") {
					const toolMsg = msg as { toolCallId?: string; toolName?: string };
					const toolCall = toolMsg.toolCallId ? this.toolCallMap.get(toolMsg.toolCallId) : undefined;
					if (toolCall) {
						result = theme.fg("muted", formatTreeToolCall(toolCall.name, toolCall.arguments, shortenTreePath));
					} else {
						result = renderTitleBadge(theme, {
							label: toolMsg.toolName ?? words.toolFallback,
							badgeColor: "muted",
						});
					}
				} else if (role === "bashExecution") {
					const bashMsg = msg as { command?: string };
					result = `${renderTitleBadge(theme, { label: words.roleBash, badgeColor: "dim" })}: ${normalize(bashMsg.command ?? "")}`;
				} else {
					result = renderTitleBadge(theme, { label: role, badgeColor: "dim" });
				}
				break;
			}
			case "custom_message": {
				const content = extractTextContent(entry.content, 200);
				result = `${renderTitleBadge(theme, { label: plainLabel(entry.customType) })}: ${normalize(isModelFacingText(content) ? interfaceText().conversation.modelFacingDetails : content)}`;
				break;
			}
			case "compaction": {
				const tokens = Math.round(entry.tokensBefore / 1000);
				result = renderTitleBadge(theme, {
					label: words.compaction,
					details: [{ text: words.compactionTokens(tokens), color: "borderAccent" }],
					badgeColor: "borderAccent",
				});
				break;
			}
			case "branch_summary":
				result = `${renderTitleBadge(theme, { label: words.branchSummary, badgeColor: "warning" })}: ${normalize(entry.summary)}`;
				break;
			case "model_change":
				result = renderTitleBadge(theme, {
					label: words.modelChange,
					details: [{ text: entry.modelId, color: "dim" }],
					badgeColor: "dim",
				});
				break;
			case "thinking_level_change":
				result = renderTitleBadge(theme, {
					label: words.thinkingChange,
					details: [{ text: entry.thinkingLevel, color: "dim" }],
					badgeColor: "dim",
				});
				break;
			case "custom":
				result = renderTitleBadge(theme, {
					label: words.record,
					details: [{ text: plainLabel(entry.customType), color: "dim" }],
					badgeColor: "dim",
				});
				break;
			case "label":
				result = renderTitleBadge(theme, {
					label: words.label,
					details: [{ text: entry.label ?? words.labelCleared, color: "dim" }],
					badgeColor: "dim",
				});
				break;
			case "session_info":
				result = renderTitleBadge(theme, {
					label: words.sessionTitle,
					details: [{ text: entry.name ?? words.sessionTitleEmpty, color: "dim", italic: !entry.name }],
					badgeColor: "dim",
				});
				break;
			default:
				result = "";
		}

		return isSelected ? theme.bold(result) : result;
	}

	private formatLabelTimestamp(timestamp: string): string {
		const date = new Date(timestamp);
		const now = new Date();
		const hours = date.getHours().toString().padStart(2, "0");
		const minutes = date.getMinutes().toString().padStart(2, "0");
		const time = `${hours}:${minutes}`;

		if (
			date.getFullYear() === now.getFullYear() &&
			date.getMonth() === now.getMonth() &&
			date.getDate() === now.getDate()
		) {
			return time;
		}

		const month = date.getMonth() + 1;
		const day = date.getDate();
		if (date.getFullYear() === now.getFullYear()) {
			return `${month}/${day} ${time}`;
		}

		const year = date.getFullYear().toString().slice(-2);
		return `${year}/${month}/${day} ${time}`;
	}

	private selectFilter(kb: ReturnType<typeof getKeybindings>, keyData: string): boolean {
		for (const mode of TREE_FILTER_MODES) {
			if (!kb.matches(keyData, FILTER_KEYS[mode])) continue;
			this.filterMode = this.filterMode === mode ? "default" : mode;
			return true;
		}
		const step = kb.matches(keyData, "app.tree.filter.cycleBackward")
			? -1
			: kb.matches(keyData, "app.tree.filter.cycleForward")
				? 1
				: 0;
		if (!step) return false;
		const index = TREE_FILTER_MODES.indexOf(this.filterMode);
		this.filterMode = TREE_FILTER_MODES[(index + step + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length];
		return true;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const next = listNavigationIndex(keyData, this.selectedIndex, this.filteredNodes.length, this.pageRows, kb);
		if (next !== undefined) {
			this.selectedIndex = next;
		} else if (kb.matches(keyData, "app.tree.foldOrUp")) {
			const currentId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
			if (currentId && this.isFoldable(currentId) && !this.foldedNodes.has(currentId)) {
				this.foldedNodes.add(currentId);
				this.applyFilter();
			} else {
				this.selectedIndex = this.findBranchSegmentStart("up");
			}
		} else if (kb.matches(keyData, "app.tree.unfoldOrDown")) {
			const currentId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
			if (currentId && this.foldedNodes.has(currentId)) {
				this.foldedNodes.delete(currentId);
				this.applyFilter();
			} else {
				this.selectedIndex = this.findBranchSegmentStart("down");
			}
		} else if (kb.matches(keyData, "tui.editor.cursorLeft")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.pageRows);
		} else if (kb.matches(keyData, "tui.editor.cursorRight")) {
			this.selectedIndex = Math.max(0, Math.min(this.filteredNodes.length - 1, this.selectedIndex + this.pageRows));
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredNodes[this.selectedIndex];
			if (selected && this.onSelect) {
				this.onSelect(selected.node.entry.id);
			}
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.searchQuery) {
				this.searchQuery = "";
				this.foldedNodes.clear();
				this.applyFilter();
			} else {
				this.onCancel?.();
			}
		} else if (this.selectFilter(kb, keyData)) {
			this.foldedNodes.clear();
			this.applyFilter();
		} else if (kb.matches(keyData, "tui.editor.deleteCharBackward")) {
			if (this.searchQuery.length > 0) {
				this.searchQuery = this.searchQuery.slice(0, -1);
				this.foldedNodes.clear();
				this.applyFilter();
			}
		} else if (kb.matches(keyData, "app.tree.editLabel")) {
			const selected = this.filteredNodes[this.selectedIndex];
			if (selected && this.onLabelEdit) {
				this.onLabelEdit(selected.node.entry.id, selected.node.label);
			}
		} else if (kb.matches(keyData, "app.tree.toggleLabelTimestamp")) {
			this.showLabelTimestamps = !this.showLabelTimestamps;
		} else if (keyData.length > 0 && !Input.hasControlCharacters(keyData)) {
			this.searchQuery += keyData;
			this.foldedNodes.clear();
			this.applyFilter();
		}
	}

	/**
	 * Whether a node can be folded. A node is foldable if it has visible children
	 * and is either a root (no visible parent) or a segment start (visible parent
	 * has multiple visible children).
	 */
	private isFoldable(entryId: string): boolean {
		const children = this.visibleChildrenMap.get(entryId);
		if (!children || children.length === 0) return false;
		const parentId = this.visibleParentMap.get(entryId);
		if (parentId === null || parentId === undefined) return true;
		const siblings = this.visibleChildrenMap.get(parentId);
		return siblings !== undefined && siblings.length > 1;
	}

	/**
	 * Find the index of the next branch segment start in the given direction.
	 * A segment start is the first child of a branch point.
	 *
	 * "up" walks the visible parent chain; "down" walks visible children
	 * (always following the first child).
	 */
	private findBranchSegmentStart(direction: "up" | "down"): number {
		const selectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
		if (!selectedId) return this.selectedIndex;

		const indexByEntryId = new Map(this.filteredNodes.map((node, i) => [node.node.entry.id, i]));
		let currentId: string = selectedId;
		if (direction === "down") {
			while (true) {
				const children: string[] = this.visibleChildrenMap.get(currentId) ?? [];
				if (children.length === 0) return indexByEntryId.get(currentId)!;
				if (children.length > 1) return indexByEntryId.get(children[0])!;
				currentId = children[0];
			}
		}

		// direction === "up"
		while (true) {
			const parentId: string | null = this.visibleParentMap.get(currentId) ?? null;
			if (parentId === null) return indexByEntryId.get(currentId)!;
			const children = this.visibleChildrenMap.get(parentId) ?? [];
			if (children.length > 1) {
				const segmentStart = indexByEntryId.get(currentId)!;
				if (segmentStart < this.selectedIndex) {
					return segmentStart;
				}
			}
			currentId = parentId;
		}
	}
}

/** Component that displays the current search query */
class SearchLine implements Component {
	private treeList: TreeList;

	constructor(treeList: TreeList) {
		this.treeList = treeList;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const query = this.treeList.getSearchQuery();
		const prompt = interfaceText().selectors.tree.search;
		if (query) {
			return [truncateToWidth(`  ${theme.fg("muted", prompt)} ${theme.fg("accent", query)}`, width)];
		}
		return [truncateToWidth(`  ${theme.fg("muted", prompt)}`, width)];
	}

	handleInput(_keyData: string): void {}
}

/** Label input component shown when editing a label */
class LabelInput implements Component, Focusable {
	private input: Input;
	private entryId: string;
	public onSubmit?: (entryId: string, label: string | undefined) => void;
	public onCancel?: () => void;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(entryId: string, currentLabel: string | undefined) {
		this.entryId = entryId;
		this.input = new Input();
		if (currentLabel) {
			this.input.setValue(currentLabel);
		}
	}

	invalidate(): void {}

	render(width: number, height = 3): string[] {
		const lines: string[] = [];
		const indent = width >= 5 ? "  " : "";
		const words = interfaceText().selectors.tree;
		const availableWidth = width - visibleWidth(indent);
		if (height >= 2) lines.push(truncateToWidth(`${indent}${theme.fg("muted", words.labelPrompt)}`, width));
		lines.push(
			...this.input
				.render(availableWidth)
				.map((line) => truncateToWidth(`${indent}${line}`, width, "", false, true)),
		);
		if (height >= 3)
			lines.push(
				truncateToWidth(
					`${indent}${keyHint("tui.select.confirm", interfaceText().selectors.shared.save)}  ${keyHint("tui.select.cancel", interfaceText().selectors.shared.cancel)}`,
					width,
				),
			);
		return lines;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.confirm")) {
			const value = this.input.getValue().trim();
			this.onSubmit?.(this.entryId, value || undefined);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancel?.();
		} else {
			this.input.handleInput(keyData);
		}
	}
}

/**
 * Component that renders a session tree selector for navigation
 */
export class TreeSelectorComponent extends Container implements Focusable {
	private treeList: TreeList;
	private readonly searchLine: SearchLine;
	private labelInput: LabelInput | null = null;
	private labelInputContainer: Container;
	private treeContainer: Container;
	private onLabelChangeCallback?: (entryId: string, label: string | undefined) => void;

	// Focusable implementation - propagate to labelInput when active for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		// Propagate to labelInput when it's active
		if (this.labelInput) {
			this.labelInput.focused = value;
		}
	}

	constructor(
		tree: SessionTreeNode[],
		currentLeafId: string | null,
		terminalHeight: number,
		onSelect: (entryId: string) => void,
		onCancel: () => void,
		onLabelChange?: (entryId: string, label: string | undefined) => void,
		initialSelectedId?: string,
		initialFilterMode?: FilterMode,
		isProactiveEntry?: (entryId: string) => boolean,
	) {
		super();

		this.onLabelChangeCallback = onLabelChange;
		const maxVisibleLines = Math.max(5, Math.floor(terminalHeight / 2));

		this.treeList = new TreeList(
			tree,
			currentLeafId,
			maxVisibleLines,
			initialSelectedId,
			initialFilterMode,
			isProactiveEntry,
		);
		this.treeList.onSelect = onSelect;
		this.treeList.onCancel = onCancel;
		this.treeList.onLabelEdit = (entryId, currentLabel) => this.showLabelInput(entryId, currentLabel);

		this.treeContainer = new Container();
		this.treeContainer.addChild(this.treeList);

		this.labelInputContainer = new Container();

		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
		const words = interfaceText().selectors.tree;
		this.addChild(new Text(theme.bold(words.title), 1, 0));
		const filterKeys = TREE_FILTER_MODES.map((mode) => keyText(FILTER_KEYS[mode])).join("/");
		const cycleKeys = `${keyText("app.tree.filter.cycleForward")}/${keyText("app.tree.filter.cycleBackward")}`;
		const branchKeys = `${keyText("app.tree.foldOrUp")}/${keyText("app.tree.unfoldOrDown")}`;
		this.addChild(
			new Text(
				theme.fg(
					"muted",
					words.hints(
						branchKeys,
						keyText("app.tree.editLabel"),
						filterKeys,
						cycleKeys,
						keyText("app.tree.toggleLabelTimestamp"),
					),
				),
				0,
				0,
			),
		);
		this.searchLine = new SearchLine(this.treeList);
		this.addChild(this.searchLine);
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(this.treeContainer);
		this.addChild(this.labelInputContainer);
		finishHistorySelector(this, tree.length, onCancel);
	}

	renderInViewport(width: number, height: number): string[] {
		const rows = Math.max(1, Math.floor(height));
		if (this.labelInput) {
			const target = rows >= 2 ? this.treeList.render(width, 1) : [];
			return [...target, ...this.labelInput.render(width, rows - target.length)];
		}
		const heading = rows >= 6 ? [truncateToWidth(theme.bold(interfaceText().selectors.tree.title), width)] : [];
		if (rows >= 2) heading.push(...this.searchLine.render(width));
		return [...heading, ...this.treeList.render(width, rows - heading.length)];
	}

	private showLabelInput(entryId: string, currentLabel: string | undefined): void {
		this.labelInput = new LabelInput(entryId, currentLabel);
		this.labelInput.onSubmit = (id, label) => {
			this.treeList.updateNodeLabel(id, label);
			this.onLabelChangeCallback?.(id, label);
			this.hideLabelInput();
		};
		this.labelInput.onCancel = () => this.hideLabelInput();

		// Propagate current focused state to the new labelInput
		this.labelInput.focused = this._focused;

		this.treeContainer.clear();
		this.labelInputContainer.clear();
		this.labelInputContainer.addChild(this.labelInput);
	}

	private hideLabelInput(): void {
		this.labelInput = null;
		this.labelInputContainer.clear();
		this.treeContainer.clear();
		this.treeContainer.addChild(this.treeList);
	}

	handleInput(keyData: string): void {
		if (this.labelInput) {
			this.labelInput.handleInput(keyData);
		} else {
			this.treeList.handleInput(keyData);
		}
	}

	getTreeList(): TreeList {
		return this.treeList;
	}

	/** Full (untruncated) copyable text for the highlighted entry (P1h: ctrl+x while /tree is open). */
	getSelectedCopyText(): string | undefined {
		return this.treeList.getSelectedCopyText();
	}
}
