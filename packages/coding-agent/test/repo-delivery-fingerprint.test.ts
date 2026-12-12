import { expect, it } from "vitest";
import { takeStatusRecords } from "../src/core/objective-execution/repo-delivery-fingerprint.ts";

it("keeps a Unicode rename intact across every Git status chunk boundary", () => {
	const header = "# branch.oid (initial)";
	const text = "2 R. N... 100644 100644 100644 abc def R100 src/renómé 文.ts";
	const original = "src/antes 🚀.ts";
	const bytes = Buffer.from(`${header}\0${text}\0${original}\0`);
	for (let split = 0; split <= bytes.length; split++) {
		const first = takeStatusRecords(bytes.subarray(0, split));
		const last = takeStatusRecords(Buffer.concat([first.rest, bytes.subarray(split)]));
		expect([...first.headRecords, ...last.headRecords]).toEqual([header]);
		expect([...first.records, ...last.records]).toEqual([
			{ text, path: "src/renómé 文.ts", origPath: original, submodule: false },
		]);
		expect(last.rest).toHaveLength(0);
	}
});
