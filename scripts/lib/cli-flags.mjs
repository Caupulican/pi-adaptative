import { execFileSync } from "node:child_process";
import { join, relative, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const defaultNodeProfileDir = join(repoRoot, "profiles-node");

/** Collect deduplicated repo-relative changed/untracked paths from `git status` and `git diff HEAD`. */
export function collectChangedPaths(root = repoRoot) {
	const changed = new Set();
	const add = (value) => {
		const normalized = value.replaceAll("\\", "/");
		if (normalized) changed.add(normalized);
	};
	const statusRaw = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
		cwd: root,
		encoding: "utf8",
	});
	const statusParts = statusRaw.split("\0");
	for (let i = 0; i < statusParts.length; i++) {
		const entry = statusParts[i];
		if (!entry || entry.length < 4) continue;
		const code = entry.slice(0, 2);
		add(entry.slice(3));
		if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
			if (i + 1 < statusParts.length) add(statusParts[++i]);
		}
	}
	const diffRaw = execFileSync("git", ["diff", "--name-only", "-z", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	});
	for (const file of diffRaw.split("\0")) add(file);
	return [...changed];
}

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
