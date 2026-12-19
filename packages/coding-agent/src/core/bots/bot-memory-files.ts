/** File operations for the durable memory artifacts of bots and teams. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";

/** A competing initializer or outcome append owns any file that already exists. */
export function createMemoryHeader(filePath: string, header: () => string): string {
	if (existsSync(filePath)) return filePath;
	mkdirSync(dirname(filePath), { recursive: true });
	try {
		writeFileSync(filePath, header(), { encoding: "utf8", flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return filePath;
}

/** A missing or unreadable blackboard is omitted. An empty one is still a readable file. */
export function readMemoryExcerpt(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8").trim().slice(-1200);
	} catch {
		return undefined;
	}
}

export function appendBoundedFile(filePath: string, line: string, maxLines = 80): void {
	withFileLockSync(
		filePath,
		() => {
			let lines = existsSync(filePath) ? readFileSync(filePath, "utf8").split(/\r?\n/) : [];
			lines.push(line);
			if (lines.length > maxLines) lines = lines.slice(-maxLines);
			writeFileAtomicSync(filePath, lines.join("\n"));
		},
		{ retries: 0 },
	);
}

export function oneLineBotMemoryText(text: string): string {
	return text
		.trim()
		.replace(/\r?\n+/g, " ")
		.slice(0, 300);
}
