import { join, relative, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const defaultNodeProfileDir = join(repoRoot, "profiles-node");

export function toDisplayPath(path) {
	const local = relative(repoRoot, path);
	return local && !local.startsWith("..") ? local.replaceAll("\\", "/") : path;
}

export function runMain(main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}

export function parseIntegerFlag(value, name, { min = 0 } = {}) {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed < min) {
		throw new Error(`Invalid ${name}: ${value}`);
	}
	return parsed;
}

export function parseProfileArgs(options, printHelp, parseSpecific) {
	const argv = process.argv.slice(2);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const takeValue = () => {
			if (++index >= argv.length) throw new Error(`Missing value for ${arg}`);
			return argv[index];
		};
		if (arg === "--help" || arg === "-h") options.help = true;
		else if (arg === "--profile-dir") options.profileDir = resolve(takeValue());
		else if (arg === "--label") options.label = takeValue();
		else parseSpecific(arg, takeValue, options);
	}
	if (!options.help) return options;
	printHelp();
	return null;
}
