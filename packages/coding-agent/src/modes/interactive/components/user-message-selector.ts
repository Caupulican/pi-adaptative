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
import { finishHistorySelector, historyChoicePrefix, SelectorListState } from "./selector-list.ts";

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
	private readonly maxVisible = 10;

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

	render(width: number, height?: number): string[] {
		const lines: string[] = [];
		const text = interfaceText().selectors.userMessage;
		const count = this.list.items.length;

		if (!count) return [theme.fg("muted", truncateToWidth(text.empty, width))];

		// Compact rows trade per-message metadata for a single position indicator.
		const showPosition = height === undefined || (height > 1 && count > height);
		const choices =
			height === undefined ? this.maxVisible : Math.min(this.maxVisible, Math.max(1, height - Number(showPosition)));
		const range = this.list.visitVisible(choices, (message, i, isSelected) => {
			const prefix = historyChoicePrefix(isSelected, width);
			const normalized = message.text.replace(/[\r\n]+/g, " ").trim();
			const label = truncateToWidth(normalized || text.position(i + 1, count).trim(), width - visibleWidth(prefix));
			lines.push(prefix + (isSelected ? theme.bold(label) : label));
			if (height === undefined)
				lines.push(theme.fg("muted", truncateToWidth(text.position(i + 1, count), width)), "");
		});
		const scroll = this.list.getScrollText(range, width);
		if (scroll && (height === undefined || lines.length < height)) lines.push(scroll);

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
	private readonly messageList: UserMessageList;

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

	renderInViewport(width: number, height: number): string[] {
		const title = height > 1 ? [theme.bold(truncateToWidth(interfaceText().selectors.userMessage.title, width))] : [];
		return [...title, ...this.messageList.render(width, height - title.length)];
	}
}
