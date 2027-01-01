/** Opt-in incident reporting repair with independently consumed feeds and an integrated service report. */
import { isDeepStrictEqual } from "node:util";
import { fixtureObservation } from "../lib/fixture-module.mjs";

const feeds = {
	pager: {
		row: "{ at: number, down: boolean }",
		rule: "Start healthy. Apply transitions in ascending minute order, including those before zero. At a tied minute the last input wins. Report time spent down, including any outage still open at the end.",
	},
	probes: {
		row: "{ at: number, region: string, ok: boolean }",
		rule: "Report each minute with failures in at least two distinct regions. Only the last observation per minute and region counts. Never carry a reading into another minute.",
	},
	maintenance: {
		row: "{ id: string, revision: number, from: number, to: number, cancelled: boolean }",
		rule: "Select the greatest numeric revision per id, keeping the first row on ties. Discard cancelled winners. Report the union of the remaining maintenance windows.",
	},
	staffing: {
		row: "{ from: number, duration: number, every: number, count: number }",
		rule: "Each rotation schedules count shifts of duration minutes starting at from, from+every, and so on. Report the union across all rotations. Count and duration can be zero. Every is positive.",
	},
};

const files = Object.fromEntries(Object.entries(feeds).map(([name, { row, rule }]) => [
	`incident/${name}.ts`,
	`/** ${rule} */\nexport function ${name}(rows: ${row}[], end: number): [number, number][] { return []; }\n`,
]));
files["incident/impact.ts"] = `type Windows = [number, number][];
/** Report contiguous outages after removing maintenance, with uncovered minutes per incident. */
export function impact(pager: Windows, probes: Windows, maintenance: Windows, staffing: Windows) {
  return {minutes: 0, uncovered: 0, incidents: []};
}
`;

// Golden windows keep the grading oracle independent of any candidate's interval algorithm.
const pager = [
	{ at: 15, down: true }, { at: -4, down: true }, { at: 8, down: false }, { at: 6, down: true },
	{ at: 3, down: false }, { at: 11, down: true }, { at: 11, down: false }, { at: 20, down: false },
];
function failures(...minutes) {
	return minutes.flatMap((at) => ["north", "__proto__"].map((region) => ({ at, region, ok: false })));
}
const probes = [
	...failures(10, 2, 3, 4, 7, 11, 13, 16, 5, -1, 18),
	{ at: 5, region: "north", ok: true },
	{ at: 8, region: "east", ok: false }, { at: 8, region: "east", ok: false },
];
const window = (id, revision, from, to, cancelled = false) => ({ id, revision, from, to, cancelled });
const maintenance = [
	window("a", 10, 1, 2), window("a", 2, 0, 18), window("b", 1, 4, 6), window("c", 0, 11, 12),
	window("d", 0, 11, 13), window("e", 0, 0, 18), window("e", 1, 0, 18, true),
	window("__proto__", 0, 16, 17), window("__proto__", 0, 0, 18),
];
const staffing = [
	{ from: -1, duration: 3, every: 6, count: 4 }, { from: 3, duration: 3, every: 1, count: 1 },
	{ from: 16, duration: 1, every: 2, count: 1 }, { from: 0, duration: 18, every: 1, count: 0 },
	{ from: 10, duration: 0, every: 1, count: 1 },
];
const scenarios = [
	{
		end: 18,
		pager: [pager, [[0, 3], [6, 8], [15, 18]]],
		probes: [probes, [[2, 5], [7, 8], [10, 12], [13, 14], [16, 17]]],
		maintenance: [maintenance, [[1, 2], [4, 6], [11, 13], [16, 17]]],
		staffing: [staffing, [[0, 2], [3, 8], [11, 14], [16, 18]]],
		incidents: [[0, 1, 0], [2, 4, 1], [6, 8, 0], [10, 11, 1], [13, 14, 0], [15, 16, 1], [17, 18, 0]],
	},
	{
		end: 12,
		pager: [[{ at: 4, down: true }, { at: 11, down: false }], [[4, 11]]],
		probes: [failures(1, 2, 3, 9), [[1, 4], [9, 10]]],
		maintenance: [[window("a", 1, -5, 1), window("b", 1, 9, 10), window("c", 1, 11, 15)], [[0, 1], [9, 10], [11, 12]]],
		staffing: [[{ from: 2, duration: 2, every: 5, count: 2 }, { from: 10, duration: 2, every: 3, count: 1 }], [[2, 4], [7, 9], [10, 12]]],
		incidents: [[1, 9, 4], [10, 11, 0]],
	},
	{ end: 6, probes: [failures(0, 5), [[0, 1], [5, 6]]], incidents: [[0, 1, 1], [5, 6, 1]] },
	{ end: 5, pager: [[{ at: 0, down: true }], [[0, 5]]], maintenance: [[window("all", 0, 0, 5)], [[0, 5]]], incidents: [] },
	{ end: 0, incidents: [] },
];

function observe(files, name, args, expected) {
	const path = `incident/${name}.ts`;
	try {
		const observed = JSON.parse(fixtureObservation(files[path], `(() => {
			const args = ${JSON.stringify(args)};
			const out = module.exports.${name}(...args);
			return {out, after: args};
		})()`));
		if (!isDeepStrictEqual(observed.after, args)) return { error: `Preserve all inputs in ${path}.` };
		if (isDeepStrictEqual(observed.out, expected)) return { out: observed.out };
	} catch {
		// Report stable behavioral feedback without exposing the hidden observations.
	}
	return { error: `Check the exported ${name} function in ${path}. ${feeds[name]?.rule ?? "Combine both outage feeds, subtract maintenance and count uncovered minutes without splitting incidents at staffing changes."}` };
}

export const incidentCase = {
	id: "incident-timeline",
	kind: "independent service monitoring feeds and incident impact",
	prompt:
		"Repair the five self-contained TypeScript exports under incident/. Follow the per-file feed rules. Each feed takes unsorted rows and a report end minute from 0 to 1440. Times are integer minute offsets and may be outside the report. Ids and regions are arbitrary nonempty strings. Return sorted [from,to) pairs clipped to [0,end), dropping empty intervals and merging overlaps and touching intervals. impact takes those four resulting arrays in the declared order. An affected minute is down in either pager or probes and outside maintenance. Count it once, and count it as uncovered when outside staffing. Return {minutes,uncovered,incidents} with total affected and uncovered minute counts and a chronological array of {from,to,uncovered} per maximal contiguous affected interval. Staffing changes alone never split an incident. Preserve inputs and exports, use no imports and change only these five files. Choose your own execution approach.",
	files,
	writable: Object.keys(files),
	check(submission) {
		const errors = new Map();
		for (const scenario of scenarios) {
			const windows = [];
			for (const name of Object.keys(feeds)) {
				const [rows, expected] = scenario[name] ?? [[], []];
				if (errors.has(name)) {
					windows.push(expected);
					continue;
				}
				const result = observe(submission, name, [rows, scenario.end], expected);
				if (result.error) {
					errors.set(name, result.error);
					windows.push(expected);
				} else {
					windows.push(result.out);
				}
			}
			if (errors.has("impact")) continue;
			const incidents = scenario.incidents.map(([from, to, uncovered]) => ({ from, to, uncovered }));
			const report = observe(submission, "impact", windows, {
				minutes: incidents.reduce((sum, entry) => sum + entry.to - entry.from, 0),
				uncovered: incidents.reduce((sum, entry) => sum + entry.uncovered, 0),
				incidents,
			});
			if (report.error) errors.set("impact", report.error);
		}
		return [...Object.keys(feeds), "impact"].flatMap((name) => (errors.has(name) ? [errors.get(name)] : []));
	},
};
