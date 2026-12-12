import { type Component, getKeybindings, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { CardFrame } from "./card-frame.ts";

export interface ShortcutRow {
	/** The key as the operator types it, already in display form. */
	readonly keys: string;
	readonly action: string;
}

export interface ShortcutSection {
	readonly title: string;
	readonly rows: readonly ShortcutRow[];
}

export interface ShortcutsWindowOptions {
	sections: readonly ShortcutSection[];
	/** Terminal rows; the window takes at most four fifths of them. */
	viewportRows: () => number;
	/** The key that opened the window also closes it: how to name it, and whether an input is it. */
	closeLabel: string;
	isCloseKey: (data: string) => boolean;
	requestRender: () => void;
	onClose: () => void;
}

const KEY_COLUMN_MAX = 30;

/**
 * A floating window of every shortcut: a rounded frame with its title in the top edge and its scroll position
 * and close key in the bottom edge, on a raised surface over whatever is behind it. It draws its own rows from
 * the sections it was given and owns only its scroll offset.
 */
export class ShortcutsWindow implements Component {
	private readonly options: ShortcutsWindowOptions;
	private readonly frame = new CardFrame();

	constructor(options: ShortcutsWindowOptions) {
		this.options = options;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (this.frame.scroll(data, false)) {
			this.options.requestRender();
		} else if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm"))
			this.options.onClose();
		else if (this.options.isCloseKey(data)) this.options.onClose();
	}

	private contentRows(): string[] {
		const keyColumn = Math.min(
			KEY_COLUMN_MAX,
			Math.max(...this.options.sections.flatMap((section) => section.rows.map((row) => visibleWidth(row.keys))), 4),
		);
		const rows: string[] = [];
		for (const section of this.options.sections) {
			if (!section.rows.length) continue;
			if (rows.length) rows.push("");
			rows.push(theme.bold(theme.fg("text", section.title)));
			for (const row of section.rows) {
				const keys = truncateToWidth(row.keys, keyColumn, "…", true);
				rows.push(`${theme.fg("accent", keys)}  ${theme.fg("muted", row.action)}`);
			}
		}
		return rows;
	}

	render(width: number): string[] {
		const rows = this.contentRows();
		const budget = Math.max(6, Math.floor(this.options.viewportRows() * 0.8));
		const bodyRows = Math.max(3, Math.min(rows.length, budget - 2));
		const text = interfaceText().keys.window;
		return this.frame.render(width, {
			title: ` ${theme.bold(theme.fg("text", text.title))} `,
			rows,
			bodyRows,
			hints: `${rows.length > bodyRows ? "↑↓ · " : ""}${this.options.closeLabel} ${text.close}`,
		});
	}
}
