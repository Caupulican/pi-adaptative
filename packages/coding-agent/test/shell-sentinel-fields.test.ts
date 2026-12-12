import { expect, it } from "vitest";
import { parseExportListing } from "../src/utils/shell.ts";
import { parseShellSentinel, SENTINEL_BYTE } from "../src/utils/shell-sentinel-parser.ts";

const prefix = Buffer.from("\n\x1enonce:");
const parse = (payload: Buffer) => parseShellSentinel(payload, 0, false, prefix);
const close = Buffer.from([SENTINEL_BYTE]);

it("waits for the close byte of a length-framed cwd and never accepts the absent export marker there", () => {
	const cwd = "é\n";
	const incomplete = Buffer.from(`v1:0:3:${cwd}`);
	expect(parse(incomplete)).toBeUndefined();
	expect(parse(Buffer.concat([incomplete, close]))).toEqual({ closeIndex: incomplete.length, exitCode: 0, cwd });
	expect(parse(Buffer.from("v1:1:-1:\x1e"))).toMatchObject({ degraded: true, exitCode: 1 });
});

it("keeps missing, empty and multibyte exports distinct inside a streamed frame", () => {
	const listing = Buffer.from("A=-1:;B=0:;C=4:é;:;");
	const frame = Buffer.concat([Buffer.from(`v2:0:0::-1::${listing.length}:`), listing, close]);
	expect(parse(frame.subarray(0, -1))).toBeUndefined();
	const parsed = parse(frame);
	expect(parsed?.exportsBefore).toBeUndefined();
	expect(parsed?.exports).toEqual(listing);
	expect(parseExportListing(listing)).toEqual(
		new Map<string, string | null>([
			["A", null],
			["B", ""],
			["C", "é;:"],
		]),
	);
});

it("rejects incomplete listings, invalid lengths, separators and malformed UTF-8 atomically", () => {
	for (const value of ["1:x", "-1:x;", "2:x;", "0::", "+1:x;", "9007199254740992:x;", "1:é;"]) {
		expect(parseExportListing(`OK=1:y;BAD=${value}`)).toBeNull();
	}
	expect(parseExportListing(Buffer.from("BAD=1:\xff;", "latin1"))).toBeNull();
});
