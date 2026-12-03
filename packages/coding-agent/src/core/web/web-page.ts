/** Projects heading navigation and byte-bounded pages using stable offsets in the converted text. */
import { utf8PrefixByBytes } from "../util/bounded-value.ts";

interface Heading {
	level: number;
	title: string;
	offset: number;
}

export function projectWebPage(
	content: string,
	options: { outline?: boolean; section?: string; cursor?: number },
	maxBytes: number,
): { content: string; nextCursor?: number; totalChars: number; truncated: boolean } {
	const { outline, section, cursor } = options;
	const headings: Heading[] = [];
	let outlineTruncated = false;
	let start = 0;
	let end = content.length;
	let sectionLevel: number | undefined;
	const name = section?.trim().toLowerCase();
	if (section !== undefined && !name) throw new Error("Section must name a heading");
	if (outline || name) {
		let fence: { char: string; count: number } | undefined;
		for (const line of content.matchAll(/^[^\r\n]+/gmu)) {
			const marker = /^ {0,3}([`]{3,}|~{3,})(.*)$/u.exec(line[0]);
			if (marker) {
				if (!fence) fence = { char: marker[1][0], count: marker[1].length };
				else if (marker[1][0] === fence.char && marker[1].length >= fence.count && !marker[2].trim())
					fence = undefined;
				continue;
			}
			if (fence) continue;
			const heading = /^(#{1,6})[ \t]+(.+)$/u.exec(line[0]);
			if (!heading) continue;
			const level = heading[1].length;
			const title = heading[2].replace(/[ \t]+#+[ \t]*$/u, "").trim();
			if (!title) continue;
			if (sectionLevel !== undefined && level <= sectionLevel) {
				end = line.index;
				break;
			}
			if (name && sectionLevel === undefined && title.toLowerCase() === name) {
				start = line.index;
				sectionLevel = level;
			}
			if (outline && (!name || sectionLevel !== undefined)) {
				if (headings.length >= 100) {
					outlineTruncated = true;
					break;
				}
				outlineTruncated ||= title.length > 256;
				headings.push({ level, title: title.slice(0, 256), offset: line.index });
			}
		}
		if (name && sectionLevel === undefined) throw new Error("Section heading not found");
	}
	if (outline) {
		const text = headings
			.filter(({ offset }) => offset >= start && offset < end)
			.map(({ level, title, offset }) => `${"#".repeat(level)} ${title} (offset ${offset})`)
			.join("\n");
		const bounded = text ? utf8PrefixByBytes(text, maxBytes) : "No headings found.";
		return {
			content: bounded,
			totalChars: content.length,
			truncated: outlineTruncated || (text !== "" && bounded !== text),
		};
	}
	const offset = cursor ?? start;
	if (
		!Number.isSafeInteger(offset) ||
		offset < start ||
		offset > end ||
		(offset > 0 && /[\uD800-\uDBFF]/u.test(content[offset - 1]) && /[\uDC00-\uDFFF]/u.test(content[offset] ?? ""))
	)
		throw new Error("Cursor must be a character boundary within the selected page or section");
	const page = utf8PrefixByBytes(content.slice(offset, end), maxBytes);
	const next = offset + page.length;
	return {
		content: page,
		totalChars: content.length,
		truncated: next < end,
		...(next < end ? { nextCursor: next } : {}),
	};
}
