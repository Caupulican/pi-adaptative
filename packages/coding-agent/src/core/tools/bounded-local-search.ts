import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Minimatch } from "minimatch";
import { isRelativeContained, normalizeSlashes } from "../../kernel/utils/paths.ts";
import { INSTALLED_TOOL_METADATA_BOUND } from "../../utils/tools-manager.ts";
import { boundReadResult, type ReadOperation, ReadWorkLimitError } from "../util/read-operation-context.ts";
import {
	addResourceIgnoreText,
	createResourceIgnoreMatcher,
	type ResourceIgnoreMatcher,
} from "../util/resource-ignore.ts";
import { readBoundedLocalText } from "./bounded-local-text.ts";
import { isValidUTF8 } from "./file-encoding-policy.ts";
import { LocalReadSession } from "./local-read-io.ts";
import { resolveInstalledSearchTool } from "./managed-search-tool.ts";
import { runReadProcess } from "./read-process.ts";

type IgnoreLayer = { root: string; matcher: ResourceIgnoreMatcher };

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`Expected an integer of at least ${minimum}`);
	return Math.min(value, maximum);
}

export function validateBoundedGlob(pattern: string): void {
	if (pattern.length > 256 || /[{}()\\\x00-\x1f]/.test(pattern))
		throw new Error("Bounded search accepts only *, **, ?, and character-class globs (maximum 256 characters)");
}

function searchGlob(pattern: string, nocase = false) {
	validateBoundedGlob(pattern);
	return new Minimatch(pattern, { matchBase: true, dot: true, nobrace: true, noext: true, nocase });
}

/** One traversal strategy, shared by find/grep, with local hierarchical ignore semantics. */
async function walk(
	io: LocalReadSession,
	root: string,
	visit: (path: string, name: string) => Promise<boolean>,
	includeFdIgnore: boolean,
	cwd: string,
): Promise<void> {
	try {
		const initial = await io.stat(root);
		if (!initial) throw new Error("Search path not found");
		if (initial.isFile()) {
			await visit(root, basename(root));
			return;
		}
		if (!initial.isDirectory()) throw new Error("Search path must be a regular file or directory");
		const loadLayer = async (directory: string): Promise<IgnoreLayer> => {
			const matcher = createResourceIgnoreMatcher();
			for (const name of includeFdIgnore ? [".gitignore", ".ignore", ".fdignore"] : [".gitignore", ".ignore"]) {
				const path = join(directory, name);
				if (!(await io.stat(path))) continue;
				const bytes = await io.readFile(path);
				if (!isValidUTF8(bytes) || bytes.includes(0)) throw new Error("Search ignore rules must be UTF-8 text");
				addResourceIgnoreText(matcher, bytes.toString("utf8"));
			}
			return { root: directory, matcher };
		};
		const inherited: IgnoreLayer[] = [];
		const within = relative(cwd, root);
		if (within && isRelativeContained(within)) {
			// Windows may spell the same ancestor with different casing. Walk the finite relative path.
			let directory = resolve(cwd);
			for (const part of within.split(sep)) {
				inherited.push(await loadLayer(directory));
				directory = join(directory, part);
			}
		}
		const pending: Array<{ path: string; ignores: IgnoreLayer[] }> = [{ path: root, ignores: inherited }];
		while (pending.length > 0) {
			io.operation.assertCurrent();
			const next = pending.pop()!;
			const layer = await loadLayer(next.path);
			const ignores = [...next.ignores, layer];
			const members = await io.list(next.path);
			for (const entry of members) {
				if (entry.name === ".git" || entry.kind === "link" || entry.kind === "other") continue;
				const path = join(next.path, entry.name);
				let ignored = false;
				for (const rule of ignores) {
					const verdict = rule.matcher.test(
						normalizeSlashes(relative(rule.root, path)) + (entry.kind === "dir" ? "/" : ""),
					);
					if (verdict.ignored) ignored = true;
					else if (verdict.unignored) ignored = false;
				}
				if (ignored) continue;
				if (entry.kind === "dir") pending.push({ path, ignores });
				else if (!(await visit(path, normalizeSlashes(relative(root, path)) || basename(path)))) return;
			}
			if (io.partial) return;
		}
	} catch (error) {
		if (!(error instanceof ReadWorkLimitError)) throw error;
		io.partial = true;
	}
}

/** Publish exactly the displayed text. Traversal limits and output truncation both reduce coverage. */
function searchPublisher(io: LocalReadSession, root: string, input: object, tool: "find" | "grep") {
	return (content: string, truncated = false) => {
		const partial = io.partial || (truncated && tool === "grep");
		const result = boundReadResult(content + (partial ? "\n[Partial search: work or result limit reached]" : ""));
		io.publish(root, JSON.stringify(input), result.text, result.truncated || truncated ? "partial" : undefined);
		return result.text;
	};
}

export async function boundedFind(
	operation: ReadOperation,
	root: string,
	input: { pattern: string; limit?: number; ignoreCase?: boolean },
	cwd: string,
) {
	const glob = searchGlob(input.pattern === "." ? "**/*" : input.pattern, input.ignoreCase);
	const io = new LocalReadSession(operation);
	const paths: string[] = [];
	const limit = boundedInteger(input.limit, 1000, 1, 1000);
	await walk(
		io,
		root,
		async (_file, name) => {
			if (!glob.match(name)) return true;
			paths.push(name);
			if (paths.length < limit) return true;
			io.partial = true;
			return false;
		},
		true,
		cwd,
	);
	return { paths, publish: searchPublisher(io, root, input, "find") };
}

export async function boundedGrep(
	operation: ReadOperation,
	root: string,
	input: { pattern: string; glob?: string; limit?: number; context?: number; ignoreCase?: boolean; literal?: boolean },
	cwd: string,
	excludeFile?: (absolutePath: string) => boolean,
) {
	if (input.pattern.length > 4096 || input.pattern.includes("\0") || input.pattern.includes("\n"))
		throw new Error("Bounded grep requires a single-line pattern of at most 4096 characters");
	const glob = input.glob ? searchGlob(input.glob) : undefined;
	const io = new LocalReadSession(operation);
	// Resolution is a fixed-size prerequisite, never a version subprocess or provisioning call.
	operation.charge("metadata", INSTALLED_TOOL_METADATA_BOUND);
	const binary = resolveInstalledSearchTool("rg");
	const lines: string[] = [];
	const limit = boundedInteger(input.limit, 100, 1, 100);
	const context = boundedInteger(input.context, 0, 0, 10);
	let matches = 0;
	const searchRoot = resolve(root);
	await walk(
		io,
		searchRoot,
		async (file, name) => {
			if (glob && !glob.match(name)) return true;
			// A named file is searched as asked; only files a directory search reaches are skipped.
			if (file !== searchRoot && excludeFile?.(file)) return true;
			const source = await readBoundedLocalText(io, file, cwd);
			const args = ["--no-config", "--color=never", "--line-number", "--text", `--max-count=${limit - matches}`];
			if (context > 0) args.push(`--context=${context}`);
			if (input.ignoreCase) args.push("--ignore-case");
			if (input.literal) args.push("--fixed-strings");
			args.push("--", input.pattern, "-");
			const result = await runReadProcess(operation, binary, args, {
				cwd: dirname(file),
				input: Buffer.from(source.text, "utf8"),
			});
			if (result.code !== 0 && result.code !== 1 && !result.capped)
				throw new Error(`grep could not evaluate pattern: ${result.stderr.toString("utf8").slice(0, 1024)}`);
			const output = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout, { stream: result.capped });
			if (output.length > 0) {
				// One process per source preserves anchors and newline-less EOF exactly.
				lines.push(`${name}:\n${output.trimEnd()}`);
				matches += output.split("\n").filter((line) => /^\d+:/.test(line)).length;
			}
			if (result.capped || matches >= limit) {
				io.partial = true;
				return false;
			}
			return true;
		},
		false,
		cwd,
	);
	const text = lines.join("\n") || "No matches found in the observed files";
	return { text, publish: searchPublisher(io, root, input, "grep") };
}
