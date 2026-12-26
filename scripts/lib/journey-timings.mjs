/** Vitest timing diagnostics for the Actions summary. Only the journey runner decides whether the gate passed. */
import { appendFileSync } from "node:fs";
import { basename } from "node:path";

const seconds = (ms) => (ms / 1000).toFixed(2) + "s";

export function journeyTimings(workspace, modules, expected, elapsed) {
	if (!/^[a-z0-9-]+$/.test(workspace) || !modules.length || modules.length !== expected) return;
	if (!Number.isFinite(elapsed) || elapsed < 0) return;
	const rows = [];
	const seen = new Set();
	for (const file of modules) {
		if (typeof file.relativeModuleId !== "string") return;
		const name = file.relativeModuleId.replaceAll("\\", "/");
		if (!/^test\/[a-z0-9-]+\.test\.ts$/.test(name) || seen.has(name) || file.state() !== "passed") return;
		seen.add(name);
		const { duration, collectDuration } = file.diagnostic();
		if (![duration, collectDuration].every((ms) => Number.isFinite(ms) && ms >= 0)) return;
		rows.push({ name, duration, collectDuration });
	}
	rows.sort((a, b) => b.duration - a.duration || a.name.localeCompare(b.name));
	return [
		"",
		"### Harness timings · " + workspace,
		"",
		`${modules.length} files in ${seconds(elapsed)} of Vitest wall time. File times can overlap.`,
		"",
		"| Slowest files by test time | Tests and hooks | Collection |",
		"| --- | ---: | ---: |",
		...rows.slice(0, 5).map(({ name, duration, collectDuration }) =>
			`| \`${name}\` | ${seconds(duration)} | ${seconds(collectDuration)} |`),
		"",
	].join("\n");
}

export default class JourneyTimings {
	onTestRunStart() {
		this.start = performance.now();
	}

	onTestRunEnd(modules, errors, reason) {
		if (reason !== "passed" || errors.length || this.start === undefined) return;
		try {
			const elapsed = performance.now() - this.start;
			const count = Number(process.env.PI_JOURNEY_FILE_COUNT);
			const summary = journeyTimings(basename(process.cwd()), modules, count, elapsed);
			if (summary) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
		} catch {
			console.warn("Could not append harness timings to the Actions summary.");
		}
	}
}
