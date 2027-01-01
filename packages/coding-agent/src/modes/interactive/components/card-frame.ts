import { getKeybindings, Key, matchesKey, parseMouseSequence, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import { theme } from "../../../presentation/theme-model.ts";
import { wheelScrollDelta } from "./viewport-selection.ts";

/** The scroll step a key asks for, or undefined when the key does not scroll. `vim` also accepts j and k. */
function scrollDelta(data: string, pageRows: number, vim: boolean): number | undefined {
	const mouse = parseMouseSequence(data);
	if (mouse?.action === "scroll") return wheelScrollDelta(mouse.button);
	const keys = getKeybindings();
	if (keys.matches(data, "tui.select.up") || (vim && matchesKey(data, "k"))) return -1;
	if (keys.matches(data, "tui.select.down") || (vim && matchesKey(data, "j"))) return 1;
	if (keys.matches(data, "tui.select.pageUp")) return -pageRows;
	if (keys.matches(data, "tui.select.pageDown")) return pageRows;
	return undefined;
}

interface CardContent {
	title: string;
	updated?: string;
	pinned?: string[];
	rows: string[];
	/** Consecutive wrapped lines of the same item share an identity across reflows. */
	rowKeys?: readonly object[];
	bodyRows: number;
	hints: string;
}

/** One scroll position per window. Only body rows scroll, even when pinned rows or terminal dimensions change. */
export class CardFrame {
	private offset = 0;
	private bodyRows = 1;
	private maxOffset = 0;
	private rowKeys?: readonly object[];

	scroll(data: string, vim: boolean): boolean {
		const jump =
			matchesKey(data, Key.home) || (vim && matchesKey(data, "g"))
				? 0
				: matchesKey(data, Key.end) || (vim && matchesKey(data, "shift+g"))
					? this.maxOffset
					: undefined;
		if (jump !== undefined) {
			this.offset = jump;
			return true;
		}
		const delta = scrollDelta(data, this.bodyRows, vim);
		if (delta === undefined) return false;
		this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
		return true;
	}

	render(width: number, content: CardContent): string[] {
		const { title, updated, pinned, rows, rowKeys, hints } = content;
		if (this.offset && this.rowKeys && rowKeys && this.rowKeys !== rowKeys) {
			const anchor = this.rowKeys[this.offset];
			if (anchor) {
				const next = rowKeys.indexOf(anchor);
				const within = this.offset - this.rowKeys.indexOf(anchor);
				if (next >= 0) this.offset = Math.min(next + within, rowKeys.lastIndexOf(anchor));
			}
		}
		this.rowKeys = rowKeys;
		this.bodyRows = content.bodyRows;
		this.maxOffset = Math.max(0, rows.length - this.bodyRows);
		this.offset = Math.min(this.offset, this.maxOffset);
		const end = Math.min(rows.length, this.offset + this.bodyRows);
		const position = this.maxOffset ? `${this.offset + 1}–${end}/${rows.length}` : "";
		const surface = (text: string) => theme.bg("customMessageBg", text);
		const border = (text: string) => surface(theme.fg("borderMuted", text));
		const space = width - 3 - visibleWidth(title);
		const detail = updated || position;
		const stamp = detail && visibleWidth(detail) + 1 <= space ? detail : undefined;
		const right = stamp
			? `${border("─".repeat(space - visibleWidth(stamp) - 1))}${surface(theme.fg("dim", stamp))}${border("─╮")}`
			: border(`${"─".repeat(Math.max(0, space))}╮`);
		const top = `${border("╭─")}${surface(title)}${right}`;
		const lines = [space < 0 ? truncateToWidth(top, width, "…") : top];
		const inner = Math.max(1, width - 4);
		const append = (row: string) => {
			const text = truncateToWidth(row, inner, "…", true);
			lines.push(`${border("│")}${surface(` ${text} `)}${border("│")}`);
		};
		if (pinned) {
			pinned.forEach(append);
			lines.push(border(`├${"─".repeat(Math.max(0, width - 2))}┤`));
		}
		for (let i = this.offset; i < end; i++) append(rows[i]!);
		const label = updated && position ? ` ${position} · ${hints} ` : ` ${hints} `;
		const footer = visibleWidth(label) + 3 <= width ? label : truncateToWidth(` ${hints} `, width - 3, "…");
		const dashes = "─".repeat(Math.max(0, width - 3 - visibleWidth(footer)));
		lines.push(`${border(`╰${dashes}`)}${surface(theme.fg("dim", footer))}${border("─╯")}`);
		return width < 5 ? lines.map((line) => truncateToWidth(line, width, "")) : lines;
	}
}
