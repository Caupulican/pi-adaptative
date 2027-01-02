/** One CI owner per workspace-qualified Vitest path. Focused local suites keep their full selection. */
import { windowsBoundaryFiles } from "./windows-boundaries.mjs";

export const CI_JOURNEY_SHARDS = 4;
const PUSH_JOURNEY_SHARDS = 2;
export const QUALIFIED_VITEST_PATH = /^packages\/(ai|coding-agent|tui)\/(test\/[a-z0-9-]+\.test\.ts)$/u;

const AI_PROVIDER_TESTS = [
	"test/provider-accounting.test.ts",
	"test/provider-response-route.test.ts",
	"test/xai-oauth.test.ts",
	"test/anthropic-stream.test.ts",
	"test/anthropic-oauth.test.ts",
	"test/antigravity-provider.test.ts",
	"test/command-code.test.ts",
	"test/command-code-compatible-session.test.ts",
	"test/command-code-oauth.test.ts",
];

const CODING_AGENT_PROVIDER_TESTS = [
	"test/provider-request-secrets.test.ts",
	"test/auth-check-catalog.test.ts",
	"test/antigravity-effort-cycle.test.ts",
	"test/command-code-usage.test.ts",
];

function regressionTests(scripts, keys, initial = []) {
	const files = new Set(initial);
	const node = [];
	const nodeFiles = new Set();
	for (const key of keys) {
		const raw = scripts?.[key];
		if (typeof raw !== "string" || !raw.trim()) throw new Error("Missing script: " + key);
		for (const segment of raw.split(" && ")) {
			const command = segment.trim();
			const vitest = /^npm exec --workspace (packages\/(?:ai|coding-agent|tui)) -- vitest run (.+)$/u.exec(command);
			if (vitest) {
				for (const test of vitest[2].split(/\s+/u)) {
					if (!QUALIFIED_VITEST_PATH.test(vitest[1] + "/" + test)) throw new Error("Unexpected Vitest path: " + test);
					files.add(vitest[1] + "/" + test);
				}
			} else if (key === "check:harness-regressions" && /^node (?:--conditions=pi-source )?--test(?:\s+scripts\/[a-z0-9.-]+\.test\.mjs)+$/u.test(command)) {
				const args = command.split(/\s+/u).slice(1);
				for (const file of args.slice(args.indexOf("--test") + 1)) {
					if (nodeFiles.has(file)) throw new Error("Duplicate Node test path: " + file);
					nodeFiles.add(file);
				}
				node.push(args);
			} else {
				throw new Error("Unrecognized " + key + " command: " + command);
			}
		}
	}
	return { files: [...files], node };
}

export function regressionPlan(scripts, composition, mode) {
	if (!Array.isArray(composition) || !composition.length || new Set(composition).size !== composition.length)
		throw new Error("Missing or duplicate composition contracts");
	for (const file of composition) {
		if (typeof file !== "string" || !QUALIFIED_VITEST_PATH.test(file))
			throw new Error("Invalid composition contract path: " + file);
	}
	if (mode === undefined) return { files: [...composition], node: [] };
	const providers = regressionTests(scripts, ["check:history-work", "check:harness-regressions"], [
		...AI_PROVIDER_TESTS.map(file => "packages/ai/" + file),
		...CODING_AGENT_PROVIDER_TESTS.map(file => "packages/coding-agent/" + file),
	]);
	if (!providers.node.length) throw new Error("Missing Node regression tests");
	if (mode === "--providers") return providers;
	if (mode === "--ci-node") return { files: [], node: providers.node };
	const ordinary = new Set([...composition, ...providers.files]);
	if (mode === "--ci") return { files: [...ordinary], node: [] };
	if (mode === "--ci-windows") return { files: windowsBoundaryFiles(ordinary), node: [] };
	if (mode === "--ci-performance") {
		const performance = regressionTests(scripts, ["check:performance-regressions"]);
		return { files: performance.files.filter(file => !ordinary.has(file)), node: [] };
	}
	throw new Error("Unknown regression suite: " + mode);
}

/** Spread the combined journeys first. Keep small workspaces together to avoid extra Vitest startups. */
export function journeyShard(files, shard, mode) {
	const native = mode === "--ci-windows";
	if (shard === undefined && mode !== "--ci" && !native) return files;
	const [part, parts] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard ?? "")?.slice(1).map(Number) ?? [];
	const validCount = parts === PUSH_JOURNEY_SHARDS || (!native && parts === CI_JOURNEY_SHARDS);
	if (!(part <= parts && parts <= files.length) || (mode !== undefined && !validCount))
		throw new Error("Invalid PI_JOURNEY_SHARD: " + shard);
	if (mode !== undefined && mode !== "--ci" && !native) throw new Error("Unexpected journey shard");
	const buckets = Array.from({ length: parts }, () => []);
	const smallest = () => buckets.reduce((a, b) => a.length <= b.length ? a : b);
	const suites = Object.groupBy(files, file => file.startsWith("packages/coding-agent/test/harness-interactions")
		? "journeys" : file.split("/")[1]);
	for (const file of suites.journeys ?? []) smallest().push(file);
	const rest = suites["coding-agent"] ?? [];
	for (const group of [suites.ai, suites.tui]) {
		if (!group) continue;
		const target = smallest();
		if (target.length + group.length <= Math.floor(files.length / parts)) target.push(...group);
		else rest.push(...group);
	}
	for (const file of rest) smallest().push(file);
	return buckets[part - 1];
}
