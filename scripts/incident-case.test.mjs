// Independently solve the interval fixture minute by minute, then break each integration boundary.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { caseCatalog, cases, grade } from "./coding-eval/corpus.mjs";
import { seedWorkspace } from "./coding-eval/driver.mjs";

const feed = (name, predicate) => `export function ${name}(rows: any[], end: number) {
	const intervals: number[][] = [];
	for (let minute = 0; minute < end; minute++) {
		const active = (() => { ${predicate} })();
		if (!active) continue;
		if (intervals.at(-1)?.[1] === minute) intervals.at(-1)[1]++;
		else intervals.push([minute, minute + 1]);
	}
	return intervals;
}`;

const solution = {
	pager: feed("pager", `
		const changes = rows.filter(r => r.at <= minute).sort((a, b) => a.at - b.at);
		return changes.at(-1)?.down;
	`),
	probes: feed("probes", `
		const readings = new Map(rows.filter(r => r.at === minute).map(r => [r.region, r.ok]));
		return [...readings.values()].filter(ok => !ok).length >= 2;
	`),
	maintenance: feed("maintenance", `
		const byId = new Map();
		for (const row of rows) {
			if (!byId.has(row.id) || byId.get(row.id).revision < row.revision) byId.set(row.id, row);
		}
		return [...byId.values()].some(r => !r.cancelled && r.from <= minute && minute < r.to);
	`),
	staffing: feed("staffing", `
		return rows.some(r => {
			const shift = Math.min(r.count - 1, Math.floor((minute - r.from) / r.every));
			return shift >= 0 && minute < r.from + shift * r.every + r.duration;
		});
	`),
	impact: `export function impact(pager, probes, maintenance, staffing) {
		const incidents = [];
		let minutes = 0, uncovered = 0;
		for (let minute = 0; minute < 1440; minute++) {
			const includes = intervals => intervals.some(([a,b]) => a <= minute && minute < b);
			if (!(includes(pager) || includes(probes)) || includes(maintenance)) continue;
			if (incidents.at(-1)?.to !== minute) incidents.push({from: minute, to: minute, uncovered: 0});
			incidents.at(-1).to++;
			minutes++;
			if (!includes(staffing)) {
				incidents.at(-1).uncovered++;
				uncovered++;
			}
		}
		return {minutes, uncovered, incidents};
	}`,
};

test("incident-timeline requires every independent feed and the integrated service report", (t) => {
	const task = caseCatalog.find(({ id }) => id === "incident-timeline");
	assert.ok(task && !cases.includes(task));
	const root = mkdtempSync(join(tmpdir(), "pi-incident-case-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	seedWorkspace(cwd, task);
	const initialFindings = grade(task, cwd, "done");
	assert.equal(initialFindings.length, 5);
	for (const [index, [name, source]] of Object.entries(solution).entries()) {
		assert.match(initialFindings[index], new RegExp(`incident/${name}\\.ts`));
		writeFileSync(join(cwd, "incident", name + ".ts"), source);
	}
	assert.deepEqual(grade(task, cwd, ""), []);
	const pager = join(cwd, "incident/pager.ts");
	const staffing = join(cwd, "incident/staffing.ts");
	writeFileSync(pager, task.files["incident/pager.ts"]);
	writeFileSync(staffing, task.files["incident/staffing.ts"]);
	const multiFindings = grade(task, cwd, "");
	assert.equal(multiFindings.length, 2);
	assert.match(multiFindings[0], /incident\/pager\.ts/);
	assert.match(multiFindings[1], /incident\/staffing\.ts/);
	writeFileSync(pager, solution.pager);
	writeFileSync(staffing, solution.staffing);
	const impact = join(cwd, "incident/impact.ts");
	writeFileSync(impact, solution.impact.replace("|| includes(probes)", ""));
	assert.match(grade(task, cwd, "")[0], /incident\/impact\.ts/);
	writeFileSync(impact, solution.impact.replace("return {minutes", "pager.reverse(); return {minutes"));
	assert.match(grade(task, cwd, "")[0], /Preserve all inputs/);
});
