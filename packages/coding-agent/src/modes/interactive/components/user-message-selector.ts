import {
	type Component,
	Container,
	getKeybindings,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { finishHistorySelector, SelectorListState } from "./selector-list.ts";

interface UserMessageItem {
	id: string; // Entry ID in the session
	text: string; // The message text
	timestamp?: string; // Optional timestamp if available
}

/**
 * Custom user message list component with selection
 */
class UserMessageList implements Component {
	private readonly list = new SelectorListState<UserMessageItem>();
	public onSelect?: (entryId: string) => void;
	public onCancel?: () => void;
	private maxVisible: number = 10; // Max messages visible

	constructor(messages: UserMessageItem[], initialSelectedId?: string) {
		// Store messages in chronological order (oldest to newest)
		this.list.items = messages;
		const initialIndex = initialSelectedId ? messages.findIndex((message) => message.id === initialSelectedId) : -1;
		// Start with selected message if provided, else default to the most recent
		this.list.selectedIndex = initialIndex >= 0 ? initialIndex : Math.max(0, messages.length - 1);
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		const lines: string[] = [];

		if (this.list.items.length === 0) {
			lines.push(theme.fg("muted", interfaceText().selectors.userMessage.empty));
			return lines;
		}

		const range = this.list.visitVisible(this.maxVisible, (message, i, isSelected) => {
			// Normalize message to single line
			const normalizedMessage = message.text.replace(/\n/g, " ").trim();

			// First line: cursor + message
			const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
			const maxMsgWidth = Math.max(0, width - visibleWidth("› "));
			const truncatedMsg = truncateToWidth(normalizedMessage, maxMsgWidth);
			const messageLine = cursor + (isSelected ? theme.bold(truncatedMsg) : truncatedMsg);

			lines.push(messageLine);

			// Second line: metadata (position in history)
			const position = i + 1;
			const metadata = interfaceText().selectors.userMessage.position(position, this.list.items.length);
			const metadataLine = theme.fg("muted", metadata);
			lines.push(metadataLine);
			lines.push(""); // Blank line between messages
		});
		const scroll = this.list.getScrollText(range);
		if (scroll) lines.push(scroll);

		return lines;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (this.list.handleNavigation(keyData, "wrap", kb)) return;
		if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.list.selected;
			if (selected) this.onSelect?.(selected.id);
		} else if (kb.matches(keyData, "tui.select.cancel")) this.onCancel?.();
	}
}

/**
 * Component that renders a user message selector for branching
 */
export class UserMessageSelectorComponent extends Container {
	private messageList: UserMessageList;

	constructor(
		messages: UserMessageItem[],
		onSelect: (entryId: string) => void,
		onCancel: () => void,
		initialSelectedId?: string,
	) {
		super();

		// Add header
		const text = interfaceText().selectors.userMessage;
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.bold(text.title), 1, 0));
		this.addChild(new Text(theme.fg("muted", text.description), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Create message list
		this.messageList = new UserMessageList(messages, initialSelectedId);
		this.messageList.onSelect = onSelect;
		this.messageList.onCancel = onCancel;

		this.addChild(this.messageList);

		finishHistorySelector(this, messages.length, onCancel);
	}

	getMessageList(): UserMessageList {
		return this.messageList;
	}
}
