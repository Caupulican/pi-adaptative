import { execFileSync, spawn } from "node:child_process";
import { delimiter, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const defaultNodeProfileDir = join(repoRoot, "profiles-node");

/** Return a copy of `process.env` with `<root>/node_modules/.bin` prepended to PATH (case-safe on Windows). */
export function buildNodeBinEnv(root = repoRoot) {
	const binDir = join(root, "node_modules", ".bin");
	const env = { ...process.env };
	const pathKey =
		process.platform === "win32"
			? (Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH")
			: "PATH";
	env[pathKey] = env[pathKey] ? `${binDir}${delimiter}${env[pathKey]}` : binDir;
	return env;
}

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

/** Spawn a command with buffered UTF-8 stdout/stderr and wall-clock elapsed ms. */
export function runBufferedProcess(
	command,
	args,
	{ cwd = repoRoot, env = process.env, shell = false, onStart, onClose } = {},
) {
	const started = performance.now();
	return new Promise((resolveDone) => {
		const child =
			args === undefined
				? spawn(command, { cwd, env, shell, stdio: ["ignore", "pipe", "pipe"] })
				: spawn(command, args, { cwd, env, shell, stdio: ["ignore", "pipe", "pipe"] });
		onStart?.(child);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			onClose?.(child, result);
			resolveDone({ ...result, stdout, stderr, elapsedMs: performance.now() - started });
		};
		child.once("error", (error) => {
			finish({ ok: false, exitCode: 1, signal: null, error: error instanceof Error ? error.message : String(error) });
		});
		child.once("close", (status, signal) => {
			finish({ ok: signal === null && status === 0, exitCode: status ?? 1, signal });
		});
	});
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
