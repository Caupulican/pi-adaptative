import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { appendBoundedJsonLine, appendBoundedJsonLineSync } from "../src/core/util/bounded-jsonl.ts";

it.each([true, false])("preserves JSONL boundaries and shares rotation counts (sync first %s)", async (syncFirst) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-jsonl-"));
	try {
		const path = join(directory, "log.jsonl");
		const limits = { maxBytes: 16, targetBytes: 8, maxRecords: 2 };
		const [first, second] = syncFirst
			? ([appendBoundedJsonLineSync, appendBoundedJsonLine] as const)
			: ([appendBoundedJsonLine, appendBoundedJsonLineSync] as const);
		writeFileSync(path, "1");
		await first(path, 2, limits);
		expect(readFileSync(path, "utf8")).toBe("1\n2\n");
		await second(path, 3, limits);
		expect(readFileSync(path, "utf8")).toBe("2\n3\n");
		writeFileSync(path, '"123456789012"');
		await second(path, 4, limits);
		expect(readFileSync(path, "utf8")).toBe("4\n");
		await Promise.all([5, 6, 7].map((value) => appendBoundedJsonLine(path, value, limits)));
		expect(readFileSync(path, "utf8")).toBe("6\n7\n");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
