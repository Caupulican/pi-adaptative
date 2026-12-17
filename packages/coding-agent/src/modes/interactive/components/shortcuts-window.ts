import { type Component, getKeybindings, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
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

/** An aligned key list that keeps long bindings and actions readable in narrow terminals. */
export class ShortcutsWindow implements Component {
	private readonly options: ShortcutsWindowOptions;
	private readonly frame = new CardFrame();
	private content?: { width: number; rows: string[]; rowKeys: object[] };

	constructor(options: ShortcutsWindowOptions) {
		this.options = options;
	}

	invalidate(): void {
		this.content = undefined;
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (this.frame.scroll(data, false)) {
			this.options.requestRender();
		} else if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm"))
			this.options.onClose();
		else if (this.options.isCloseKey(data)) this.options.onClose();
	}

	private contentRows(width: number) {
		if (this.content?.width === width) return this.content;
		const inner = Math.max(1, width - 4);
		const keyColumn = Math.min(24, Math.floor(inner * 0.4));
		const rows: string[] = [];
		const rowKeys: object[] = [];
		const append = (owner: object, line: string) => {
			rowKeys.push(owner);
			rows.push(line);
		};
		for (const section of this.options.sections) {
			if (!section.rows.length) continue;
			if (rows.length) append(section, "");
			append(section, theme.bold(theme.fg("text", section.title)));
			for (const row of section.rows) {
				const stacked = inner < 28 || visibleWidth(row.keys) > keyColumn;
				const indent = stacked ? Math.min(2, inner - 1) : keyColumn + 2;
				if (stacked) {
					for (const key of wrapTextWithAnsi(row.keys, inner)) append(row, theme.fg("accent", key));
				}
				let prefix = stacked ? " ".repeat(indent) : theme.fg("accent", truncateToWidth(row.keys, indent, "", true));
				for (const line of wrapTextWithAnsi(row.action, inner - indent)) {
					append(row, prefix + theme.fg("muted", line));
					prefix = " ".repeat(indent);
				}
			}
		}
		this.content = { width, rows, rowKeys };
		return this.content;
	}

	render(width: number): string[] {
		const { rows, rowKeys } = this.contentRows(width);
		const budget = Math.max(1, Math.floor(this.options.viewportRows() * 0.8));
		const bodyRows = Math.max(1, Math.min(rows.length, budget - 2));
		const text = interfaceText().keys.window;
		const close =
			this.options.closeLabel || primaryKeyText("tui.select.cancel") || primaryKeyText("tui.select.confirm");
		const hints = close ? [`${close} ${text.close}`] : [];
		if (rows.length > bodyRows) {
			for (const keys of [
				[primaryKeyText("tui.select.up"), primaryKeyText("tui.select.down")],
				[primaryKeyText("tui.select.pageUp"), primaryKeyText("tui.select.pageDown")],
			]) {
				const hint = keys.filter(Boolean).join("/");
				if (hint && visibleWidth([...hints, hint].join(" · ")) + 5 <= width) hints.push(hint);
			}
		}
		if (budget < 3)
			return [text.title, hints.join(" · ")].slice(-budget).map((line) => truncateToWidth(line, width, ""));
		return this.frame.render(width, {
			title: ` ${theme.bold(theme.fg("text", text.title))} `,
			rows,
			rowKeys,
			bodyRows,
			hints: hints.join(" · "),
		});
	}
}
