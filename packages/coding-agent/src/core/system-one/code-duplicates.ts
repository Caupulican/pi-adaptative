/**
 * Semantic code deduplication at the moment duplication is created.
 *
 * When an edit or write adds a function, deterministic code extracts it, finds existing functions that
 * share its distinctive identifiers, and asks System One one Noul per candidate in a single request: does the
 * new code do the same job as this one, however it is written? A decisive yes is reported in the
 * edit's own tool result, naming the existing function to reuse. The edit itself is never undone:
 * this steers reversible work, it does not refuse it.
 */

import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { availableParallelism, freemem } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { isDecisivelyTrue, type NoulBand, noulBand, settledAnswer } from "../../kernel/decision/noul.ts";
import { type FffSearchBackendRef as FffSearchBackend, getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import { createConcurrencyLimiter } from "../../kernel/tool-contracts/search-contracts.ts";
import { normalizeSlashes } from "../../kernel/utils/paths.ts";
import { noulProbability } from "./answer-acceptance.ts";
import { findCandidateRepository } from "./candidate-snapshot.ts";
import { SYSTEM_ONE_PINNED_MODEL } from "./catalog.ts";
import {
	type ArenaBuffers,
	buildArena,
	callCosine,
	informativePostingLimit,
	onlyUniversalCalls,
	type ScoringParameters,
	sortedIntersection,
	type UnitFeatures,
} from "./code-unit-arena.ts";
import { ModelEvaluationBudgetError, planEvaluationBatches } from "./model-evaluation-batches.ts";
import { redactSecrets } from "./projector.ts";

export interface CodeUnit {
	readonly path: string;
	readonly name: string;
	readonly line: number;
	readonly column?: number;
	readonly code: string;
}
const MAX_UNIT_CHARS = 4000;
const MIN_UNIT_LINES = 3;
const MAX_NEW_UNITS = 3;
const MAX_CANDIDATES = 5;
export const MAX_LIVE_INDEX_FILES = 5_000;
export const CODE_DUPLICATE_REVIEW_BUDGET_MS = 2_000;
const COLD_WARM_CAP_MS = 500;
const BACKGROUND_REFRESH_INTERVAL_MS = 120_000;
const NOT_A_NAME = new Set([
	"if",
	"for",
	"while",
	"switch",
	"catch",
	"return",
	"function",
	"constructor",
	"else",
	"do",
	"try",
	"with",
]);
/** Declaration forms, each capturing the function's name. Brace-bodied unless marked indentation-bodied. */
const DECLARATIONS: readonly { readonly pattern: RegExp; readonly body: "brace" | "indent" }[] = [
	{
		pattern: /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/gm,
		body: "brace",
	},
	{
		pattern:
			/^[ \t]*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:<[^>\n]*>\s*)?\([^)\n]*\)[^=\n]*=>\s*\{/gm,
		body: "brace",
	},
	{
		pattern:
			/^[ \t]+(?:(?:public|private|protected|static|async|readonly|override)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{/gm,
		body: "brace",
	},
	{ pattern: /^[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/gm, body: "brace" },
	{ pattern: /^[ \t]*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/gm, body: "brace" },
	{ pattern: /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm, body: "indent" },
];
function braceBody(text: string, start: number): string | undefined {
	const open = text.indexOf("{", start);
	if (open < 0 || open - start > 400) return undefined;
	let depth = 0;
	for (let index = open; index < text.length && index - start < MAX_UNIT_CHARS; index += 1) {
		const char = text[index];
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	return undefined;
}
function indentBody(text: string, start: number, indent: string): string {
	const lines = text.slice(start).split("\n");
	const body = [lines[0] ?? ""];
	for (const line of lines.slice(1)) {
		if (line.trim() && !line.startsWith(`${indent} `) && !line.startsWith(`${indent}\t`)) break;
		body.push(line);
		if (body.join("\n").length > MAX_UNIT_CHARS) break;
	}
	return body.join("\n").trimEnd();
}
/** Token kinds of the jscpd-style stream: identifiers and literals are normalized, punctuation is kept. */
const IDENTIFIER = 0;
const LITERAL = 1;
const PUNCT = 2;
/** One pass of the tokenizer over a whole file: its code tokens, and the spans that are quoted data. */
interface FileTokens {
	readonly starts: number[];
	readonly kinds: number[];
	readonly texts: string[];
	/** String literals and comments: a declaration starting inside one is data, not a unit. */
	readonly quoted: [number, number][];
}
const TOKEN_PATTERN =
	/\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<=^|\n)[ \t]*#[^\n]*|\s+|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\d[\w.]*|[A-Za-z_$][\w$]*|[^\s]/g;
/**
 * jscpd-style tokens, once per source: comments and whitespace dropped, identifiers and literals kept
 * with their kind so fingerprints can erase names and values. No vocabulary is involved.
 */
function tokenizeFile(text: string): FileTokens {
	const tokens: FileTokens = { starts: [], kinds: [], texts: [], quoted: [] };
	for (const match of text.matchAll(TOKEN_PATTERN)) {
		const token = match[0];
		const at = match.index ?? 0;
		if (token.startsWith("//") || token.startsWith("/*") || /^[ \t]*#/.test(token)) {
			tokens.quoted.push([at, at + token.length]);
			continue;
		}
		if (/^\s/.test(token)) continue;
		const kind = /^[A-Za-z_$]/.test(token) ? IDENTIFIER : /^["'`\d]/.test(token) ? LITERAL : PUNCT;
		if (kind === LITERAL && /^["'`]/.test(token)) tokens.quoted.push([at, at + token.length]);
		tokens.starts.push(at);
		tokens.kinds.push(kind);
		tokens.texts.push(token);
	}
	return tokens;
}
function insideSpan(spans: readonly [number, number][], index: number): boolean {
	let low = 0;
	let high = spans.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const [start, end] = spans[middle]!;
		if (index < start) high = middle - 1;
		else if (index >= end) low = middle + 1;
		else return true;
	}
	return false;
}
/** A unit together with the character span it occupies in its file's text. */
interface LocatedUnit extends CodeUnit {
	readonly start: number;
	readonly end: number;
}
function locateCodeUnits(path: string, text: string, tokens: FileTokens): LocatedUnit[] {
	const units: LocatedUnit[] = [];
	const seen = new Set<number>();
	for (const { pattern, body } of DECLARATIONS) {
		for (const match of text.matchAll(pattern)) {
			const index = match.index ?? 0;
			if (seen.has(index)) continue;
			// The declaration keyword itself, past any indentation the pattern consumed.
			const keywordAt = index + (match[0].length - match[0].trimStart().length);
			if (insideSpan(tokens.quoted, keywordAt)) continue;
			const name = body === "indent" ? match[2] : match[1];
			if (!name || NOT_A_NAME.has(name)) continue;
			const code = body === "indent" ? indentBody(text, index, match[1] ?? "") : braceBody(text, index);
			if (!code || code.split("\n").length < MIN_UNIT_LINES) continue;
			seen.add(index);
			units.push({
				path,
				name,
				line: text.slice(0, index).split("\n").length,
				code,
				start: index,
				end: index + code.length,
			});
		}
	}
	return units;
}
/** Every function-like unit declared in `text`, with a body long enough to carry a responsibility. */
export function extractCodeUnits(path: string, text: string): CodeUnit[] {
	return locateCodeUnits(path, text, tokenizeFile(text)).map(({ start: _start, end: _end, ...unit }) => unit);
}
/** Functions an edit or write introduces: present in the new text, absent verbatim from the old. */
export function newCodeUnits(toolName: string, args: unknown, cwd: string): CodeUnit[] {
	if (!args || typeof args !== "object") return [];
	const record = args as Record<string, unknown>;
	const rawPath = record.path ?? record.file_path;
	if (typeof rawPath !== "string") return [];
	const path = scopedDuplicatePath(cwd, rawPath);
	if (!path) return [];
	const pieces: { oldText: string; newText: string }[] = [];
	if (/write/.test(toolName) && typeof record.content === "string")
		pieces.push({ oldText: "", newText: record.content });
	if (/edit/.test(toolName) && Array.isArray(record.edits)) {
		for (const edit of record.edits) {
			const entry = edit as { oldText?: unknown; newText?: unknown };
			if (typeof entry.oldText === "string" && typeof entry.newText === "string")
				pieces.push({ oldText: entry.oldText, newText: entry.newText });
		}
	}
	const units: CodeUnit[] = [];
	for (const { oldText, newText } of pieces)
		for (const unit of extractCodeUnits(path, newText)) if (!oldText.includes(unit.code)) units.push(unit);
	return units.slice(0, MAX_NEW_UNITS);
}
/** Source files of the same language family as `path`, so the index never mixes docs or lockfiles in. */
export function sourceGlobFor(path: string): string | undefined {
	const extension = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
	if (!extension) return undefined;
	if (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(extension))
		return "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
	return `**/*.${extension}`;
}
/** Repository-relative files matching a glob. */
export type FileLister = (root: string, glob: string, signal?: AbortSignal) => Promise<string[]>;
function globToFffPattern(glob: string): string {
	return glob.startsWith("**/") ? glob.slice(3) : glob;
}
function scopedDuplicatePath(root: string, raw: string): string | undefined {
	const provided = normalizeSlashes(raw);
	const path = normalizeSlashes(relative(root, resolve(root, raw)));
	if (!path || isAbsolute(path) || /^[A-Za-z]:/u.test(path)) return undefined;
	if (provided.split("/").includes("..") || path.split("/").includes("..")) return undefined;
	return path;
}
/**
 * The session's resident FFF index when it is already warm (never waiting on an index build, the same
 * non-blocking acquisition the search tools use), the managed ripgrep file listing otherwise. Both
 * honor .gitignore. This is internal enumeration, read whole; a failure lists nothing.
 */
export interface HarnessFileListerProcessIo {
	resolveRg(): Promise<string>;
	execFiles(
		command: string,
		args: string[],
		options: { cwd: string; maxBuffer: number; signal?: AbortSignal },
		callback: (error: Error | null, stdout: string | Buffer) => void,
	): void;
}
export function createHarnessFileLister(
	backend: Pick<FffSearchBackend, "peekFinder">,
	processIo: HarnessFileListerProcessIo = {
		resolveRg: () => getL2bRuntimePort().resolveManagedSearchTool("rg"),
		execFiles: (command, args, options, callback) => execFile(command, args, options, callback),
	},
): FileLister {
	return async (root, glob, signal) => {
		try {
			const finder = backend.peekFinder?.(root);
			if (finder && !finder.isDestroyed) {
				const result = finder.glob(globToFffPattern(glob), { pageSize: 100_000 });
				if (result.ok) return result.value.items.map((item) => normalizeSlashes(item.relativePath));
			}
		} catch {
			// A broken index is unavailable for this listing, never a failure of the edit.
		}
		try {
			const rg = await processIo.resolveRg();
			return await new Promise<string[]>((resolve) => {
				processIo.execFiles(
					rg,
					["--files", "-g", glob],
					{ cwd: root, maxBuffer: 64_000_000, signal },
					(error, stdout) => {
						if (error) return resolve([]);
						resolve(
							String(stdout)
								.split("\n")
								.filter(Boolean)
								.map((line) => normalizeSlashes(line)),
						);
					},
				);
			});
		} catch {
			return [];
		}
	};
}
export const harnessFileLister: FileLister = (root, glob, signal) =>
	createHarnessFileLister(getL2bRuntimePort().defaultFffSearchBackend())(root, glob, signal);
export interface DuplicateCandidate {
	readonly unit: CodeUnit;
	/** IDF-weighted cosine of the two units' calls. */
	readonly callSimilarity: number;
	/** Shared normalized-token windows over the larger unit's windows; 0 when either unit is too small. */
	readonly structuralSimilarity: number;
}
/** A candidate below both similarities is not worth a judgment. */
const MIN_SIMILARITY = 0.35;
/**
 * Below this many tokens a unit's structure is too generic to call a copy (a getter, a guard); the same
 * minimum jscpd and the repository clone gate use.
 */
const STRUCTURAL_MIN_TOKENS = 50;
/** Window length of the normalized-token fingerprints, as a clone scanner's minimum match. */
const FINGERPRINT_WINDOW = 8;
/**
 * Scale a base amount of work to this machine: a reference host of 8 cores with 4 GiB free runs the
 * base; more cores and memory run more (up to double), a constrained host runs less (down to half).
 */
export function scaledToMachine(base: number): number {
	const cores = availableParallelism();
	const freeGiB = freemem() / 2 ** 30;
	const factor = Math.min(2, Math.max(0.5, Math.min(cores / 8, freeGiB / 4)));
	return Math.max(1, Math.round(base * factor));
}
/** Concurrent System One requests a scan keeps in flight; System One evaluates each request's questions in parallel too. */
export const SYSTEM_ONE_SCAN_CONCURRENCY = scaledToMachine(16);
/** String interning: every distinct string gets a stable small integer for the arena. */
class Interner {
	private readonly ids = new Map<string, number>();
	id(value: string): number {
		let id = this.ids.get(value);
		if (id === undefined) {
			id = this.ids.size;
			this.ids.set(value, id);
		}
		return id;
	}
	/** The id if already interned, otherwise -1: a lookup that never grows the vocabulary. */
	peek(value: string): number {
		return this.ids.get(value) ?? -1;
	}
	get size(): number {
		return this.ids.size;
	}
}
/** 32-bit FNV-1a over a window of symbol ids. */
function hashWindow(symbols: readonly number[], from: number): number {
	let hash = 0x811c9dc5;
	for (let index = from; index < from + FINGERPRINT_WINDOW; index += 1) {
		hash ^= symbols[index]!;
		hash = Math.imul(hash, 0x01000193);
	}
	return hash | 0;
}
function sortedUnique(values: number[]): Int32Array {
	const sorted = Int32Array.from(values).sort();
	let length = 0;
	for (let index = 0; index < sorted.length; index += 1)
		if (index === 0 || sorted[index] !== sorted[length - 1]) sorted[length++] = sorted[index]!;
	return sorted.slice(0, length);
}
/** The shared vocabularies features are expressed in. */
interface Vocabularies {
	readonly calls: Interner;
	readonly symbols: Interner;
	readonly paths: Interner;
	readonly names: Interner;
	readonly codes: Interner;
}
function createVocabularies(): Vocabularies {
	const symbols = new Interner();
	symbols.id("\u0000identifier");
	symbols.id("\u0000literal");
	return { calls: new Interner(), symbols, paths: new Interner(), names: new Interner(), codes: new Interner() };
}
/**
 * A unit's features from its file's token stream (no second read or tokenization of the source): the
 * calls it makes (identifiers followed by `(`), its normalized-token window hashes, and its size.
 * `grow` false looks calls up without adding them, for a probe that is not part of the index.
 */
function unitFeatures(unit: LocatedUnit, tokens: FileTokens, vocabularies: Vocabularies, grow: boolean): UnitFeatures {
	let from = 0;
	let to = tokens.starts.length;
	// First token at or after the unit's start, first at or after its end.
	for (let low = 0, high = tokens.starts.length; low < high; ) {
		const middle = (low + high) >> 1;
		if (tokens.starts[middle]! < unit.start) low = middle + 1;
		else high = middle;
		from = low;
	}
	for (let low = from, high = tokens.starts.length; low < high; ) {
		const middle = (low + high) >> 1;
		if (tokens.starts[middle]! < unit.end) low = middle + 1;
		else high = middle;
		to = low;
	}
	if (from >= tokens.starts.length) to = from;
	const calls: number[] = [];
	const symbols: number[] = [];
	for (let index = from; index < to; index += 1) {
		const kind = tokens.kinds[index]!;
		const text = tokens.texts[index]!;
		symbols.push(kind === IDENTIFIER ? 0 : kind === LITERAL ? 1 : vocabularies.symbols.id(text));
		if (kind === IDENTIFIER && index + 1 < to && tokens.texts[index + 1] === "(" && text !== unit.name) {
			const call = grow ? vocabularies.calls.id(text) : vocabularies.calls.peek(text);
			// An unseen call keeps an id past the vocabulary, which the arena weighs as the rarest possible.
			calls.push(call >= 0 ? call : vocabularies.calls.size + calls.length);
		}
	}
	const windows: number[] = [];
	for (let index = 0; index + FINGERPRINT_WINDOW <= symbols.length; index += 1)
		windows.push(hashWindow(symbols, index));
	return {
		calls: sortedUnique(calls),
		windows: sortedUnique(windows),
		tokenCount: to - from,
		pathId: vocabularies.paths.id(unit.path),
		nameId: vocabularies.names.id(unit.name),
		codeId: vocabularies.codes.id(unit.code),
	};
}
const SCORING: ScoringParameters = {
	minSimilarity: MIN_SIMILARITY,
	structuralMinTokens: STRUCTURAL_MIN_TOKENS,
	limit: MAX_CANDIDATES,
};
function sortedHas(values: Int32Array, target: number): boolean {
	let low = 0;
	let high = values.length - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const found = values[mid]!;
		if (found < target) low = mid + 1;
		else if (found > target) high = mid - 1;
		else return true;
	}
	return false;
}
function updatePosting(map: Map<number, Set<number>>, key: number, slot: number, add: boolean): void {
	if (add) {
		let set = map.get(key);
		if (!set) {
			set = new Set();
			map.set(key, set);
		}
		set.add(slot);
	} else {
		const set = map.get(key);
		if (set) {
			set.delete(slot);
			if (set.size === 0) map.delete(key);
		}
	}
}
function sortedOverlap(a: Int32Array, b: Int32Array): number {
	return sortedIntersection(a, 0, a.length, b, 0, b.length);
}
type IndexedFileEntry = { mtimeMs: number; units: readonly LocatedUnit[]; features: readonly UnitFeatures[] };
/**
 * Every function-like unit of one language family in the repository, held in mutable live postings for
 * incremental edits. The CSR SharedArrayBuffer arena is built lazily inside `snapshot()` for offline scans.
 */
export class SemanticUnitIndex {
	private readonly root: string;
	private readonly glob: string;
	private readonly lister: FileLister;
	private readonly maxFiles?: number;
	private readonly vocabularies = createVocabularies();
	private readonly files = new Map<string, IndexedFileEntry>();
	private readonly fileSlots = new Map<string, number[]>();
	private readonly fileGen = new Map<string, number>();
	private readonly liveUnits: (LocatedUnit | undefined)[] = [];
	private readonly liveFeatures: (UnitFeatures | undefined)[] = [];
	private readonly livePositions = new Map<CodeUnit, number>();
	private readonly freeSlots: number[] = [];
	private readonly callPostings = new Map<number, Set<number>>();
	private readonly windowPostings = new Map<number, Set<number>>();
	private liveUnitCount = 0;
	private liveDirtyArena = true;
	private liveUnitsDirty = true;
	private units: LocatedUnit[] = [];
	private arena: ArenaBuffers = buildArena([], 0);
	private _lastRefreshAt = 0;
	private warmed = false;
	private warmPromise?: Promise<void>;
	private refreshGeneration = 0;
	private fileMutationGen = 0;
	/** A production manifest supplies whole parsed bodies and requires every enrolled source. */
	private readonly manifestUnits?: typeof locateCodeUnits;
	constructor(
		root: string,
		glob: string,
		lister: FileLister,
		manifestUnits?: typeof locateCodeUnits,
		options?: { readonly maxFiles?: number },
	) {
		this.manifestUnits = manifestUnits;
		this.root = root;
		this.glob = glob;
		this.lister = lister;
		this.maxFiles = manifestUnits ? undefined : options?.maxFiles;
	}
	get hasWarmed(): boolean {
		return this.warmed;
	}
	get lastRefreshAt(): number {
		return this._lastRefreshAt;
	}
	private removeSlot(slot: number): void {
		const unit = this.liveUnits[slot];
		const features = this.liveFeatures[slot];
		if (unit) this.livePositions.delete(unit);
		if (features) {
			for (const call of features.calls) updatePosting(this.callPostings, call, slot, false);
			for (const hash of features.windows) updatePosting(this.windowPostings, hash, slot, false);
		}
		this.liveUnits[slot] = undefined;
		this.liveFeatures[slot] = undefined;
		this.freeSlots.push(slot);
		this.liveUnitCount -= 1;
	}
	private addSlot(unit: LocatedUnit, features: UnitFeatures): number {
		const slot = this.freeSlots.pop() ?? this.liveUnits.length;
		this.liveUnits[slot] = unit;
		this.liveFeatures[slot] = features;
		this.livePositions.set(unit, slot);
		this.liveUnitCount += 1;
		for (const call of features.calls) updatePosting(this.callPostings, call, slot, true);
		for (const hash of features.windows) updatePosting(this.windowPostings, hash, slot, true);
		return slot;
	}
	private replaceFile(path: string, entry: IndexedFileEntry | undefined): boolean {
		const oldSlots = this.fileSlots.get(path);
		if (oldSlots) {
			for (const slot of oldSlots) this.removeSlot(slot);
			this.fileSlots.delete(path);
		}
		if (!entry) {
			const existed = this.files.delete(path);
			if (existed || oldSlots) {
				this.liveDirtyArena = true;
				this.liveUnitsDirty = true;
			}
			return existed;
		}
		this.files.set(path, entry);
		const slots = entry.units.map((unit, index) => this.addSlot(unit, entry.features[index]!));
		this.fileSlots.set(path, slots);
		this.liveDirtyArena = true;
		this.liveUnitsDirty = true;
		return true;
	}
	private async readFileEntry(root: string, path: string, signal?: AbortSignal) {
		const absolute = await realpath(join(root, path));
		if (!scopedDuplicatePath(root, absolute)) {
			if (this.manifestUnits) throw new Error(`Duplicate scan path left the repository: ${path}`);
			return undefined;
		}
		const { mtimeMs } = await stat(absolute);
		const previous = this.files.get(path);
		if (previous?.mtimeMs === mtimeMs) return { path, previous };
		const text = await readFile(absolute, { encoding: "utf8", signal });
		signal?.throwIfAborted();
		const tokens = tokenizeFile(text);
		const units = (this.manifestUnits ?? locateCodeUnits)(path, text, tokens);
		const features = units.map((unit) => unitFeatures(unit, tokens, this.vocabularies, true));
		return { path, file: { mtimeMs, units, features } };
	}
	ensureWarmed(): Promise<void> {
		if (this.warmed) return Promise.resolve();
		this.warmPromise ??= this.refresh().finally(() => {
			this.warmPromise = undefined;
		});
		return this.warmPromise;
	}
	/** Incrementally update only the touched repository-relative file(s), with zero lister walk or arena rebuild. */
	async updateFiles(relativePaths: readonly string[], signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (relativePaths.length === 0) return;
		const root = await realpath(this.root);
		const unique = [...new Set(relativePaths.flatMap((raw) => scopedDuplicatePath(this.root, raw) ?? []))];
		await Promise.all(
			unique.map(async (path) => {
				try {
					const entry = await this.readFileEntry(root, path, signal);
					signal?.throwIfAborted();
					this.fileGen.set(path, ++this.fileMutationGen);
					if (entry?.file) this.replaceFile(path, entry.file);
					else if (!entry) this.replaceFile(path, undefined);
				} catch (error) {
					signal?.throwIfAborted();
					if (this.manifestUnits) throw error;
					this.fileGen.set(path, ++this.fileMutationGen);
					this.replaceFile(path, undefined);
				}
			}),
		);
	}
	async refresh(signal?: AbortSignal): Promise<void> {
		const generation = ++this.refreshGeneration;
		const startMutationGen = this.fileMutationGen;
		signal?.throwIfAborted();
		const root = await realpath(this.root);
		const rawListed = [
			...new Set(
				(await this.lister(this.root, this.glob, signal)).flatMap(
					(raw) => scopedDuplicatePath(this.root, raw) ?? [],
				),
			),
		];
		const listed =
			this.maxFiles !== undefined && rawListed.length > this.maxFiles
				? rawListed.slice(0, this.maxFiles)
				: rawListed;
		const run = createConcurrencyLimiter(16);
		const entries = await Promise.all(
			listed.map((path) =>
				run(async () => {
					try {
						return await this.readFileEntry(root, path, signal);
					} catch (error) {
						signal?.throwIfAborted();
						if (this.manifestUnits) throw error;
						return undefined;
					}
				}, signal),
			),
		);
		signal?.throwIfAborted();
		if (generation !== this.refreshGeneration) return;
		const retained = new Set<string>();
		for (const entry of entries) {
			if (!entry) continue;
			retained.add(entry.path);
			if (!entry.file) continue;
			if ((this.fileGen.get(entry.path) ?? 0) > startMutationGen) continue;
			this.replaceFile(entry.path, entry.file);
		}
		for (const path of [...this.files.keys()]) {
			if (!retained.has(path) && (this.fileGen.get(path) ?? 0) <= startMutationGen)
				this.replaceFile(path, undefined);
		}
		this.warmed = true;
		this._lastRefreshAt = Date.now();
	}
	/** All indexed units, for a whole-repository scan. */
	allUnits(): readonly CodeUnit[] {
		if (this.liveUnitsDirty) {
			const units: LocatedUnit[] = [];
			for (const file of this.files.values()) units.push(...file.units);
			this.units = units;
			this.liveUnitsDirty = false;
		}
		return this.units;
	}
	/** Lazily build the CSR SharedArrayBuffer arena and its units, for offline scan workers. */
	snapshot(): { readonly arena: ArenaBuffers; readonly units: readonly CodeUnit[] } {
		if (this.liveDirtyArena) {
			const units: LocatedUnit[] = [];
			const features: UnitFeatures[] = [];
			for (const file of this.files.values()) {
				units.push(...file.units);
				features.push(...file.features);
			}
			this.units = units;
			this.arena = buildArena(features, this.vocabularies.calls.size);
			this.liveDirtyArena = false;
			this.liveUnitsDirty = false;
		}
		return { arena: this.arena, units: this.units };
	}
	/** The indexed units most similar to `unit`, scored directly on live postings without rebuilding the arena. */
	candidates(unit: CodeUnit, limit = MAX_CANDIDATES): DuplicateCandidate[] {
		const unitCount = this.liveUnitCount;
		if (unitCount === 0) return [];
		const self = this.livePositions.get(unit) ?? -1;
		const probe =
			self >= 0
				? this.liveFeatures[self]!
				: unitFeatures(
						{ ...unit, start: 0, end: unit.code.length },
						tokenizeFile(unit.code),
						this.vocabularies,
						false,
					);
		const informativeLimit = informativePostingLimit(unitCount);
		const weightOf = (call: number) => {
			const freq = this.callPostings.get(call)?.size ?? 0;
			return Math.log((unitCount + 1) / (freq + 1)) ** 2;
		};
		const dotMap = new Map<number, number>();
		const winMap = new Map<number, number>();
		const touched = new Set<number>();
		let probeNorm = 0;
		const commonCalls: number[] = [];
		for (const call of probe.calls) {
			const weight = weightOf(call);
			probeNorm += weight;
			const posting = this.callPostings.get(call);
			if (!posting) continue;
			if (posting.size > informativeLimit) {
				commonCalls.push(call);
				continue;
			}
			for (const slot of posting) {
				touched.add(slot);
				dotMap.set(slot, (dotMap.get(slot) ?? 0) + weight);
			}
		}
		let commonWindows = 0;
		for (const hash of probe.windows) {
			const posting = this.windowPostings.get(hash);
			if (!posting) continue;
			if (posting.size > informativeLimit) {
				commonWindows += 1;
				continue;
			}
			for (const slot of posting) {
				touched.add(slot);
				winMap.set(slot, (winMap.get(slot) ?? 0) + 1);
			}
		}
		const universal = onlyUniversalCalls(probeNorm, probe.calls.length, commonCalls.length);
		const probeCalls = { norm: probeNorm, count: probe.calls.length };
		const scored: DuplicateCandidate[] = [];
		for (const slot of touched) {
			if (slot === self) continue;
			const cand = this.liveFeatures[slot];
			const candUnit = this.liveUnits[slot];
			if (!cand || !candUnit) continue;
			if (cand.pathId === probe.pathId && (cand.nameId === probe.nameId || cand.codeId === probe.codeId)) continue;
			const dotInformative = dotMap.get(slot) ?? 0;
			const windowsInformative = winMap.get(slot) ?? 0;
			const largest = Math.max(probe.windows.length, cand.windows.length);
			const structurallyReachable = largest > 0 && windowsInformative + commonWindows >= MIN_SIMILARITY * largest;
			if (dotInformative === 0 && !universal && !structurallyReachable) continue;
			let unitNorm = 0;
			for (const call of cand.calls) unitNorm += weightOf(call);
			let dot = dotInformative;
			for (const call of commonCalls) if (sortedHas(cand.calls, call)) dot += weightOf(call);
			const unitCalls = { norm: unitNorm, count: cand.calls.length };
			const callSimilarity = callCosine(dot, probeCalls, unitCalls, universal);
			let structuralSimilarity = 0;
			if (Math.min(probe.tokenCount, cand.tokenCount) >= STRUCTURAL_MIN_TOKENS && structurallyReachable) {
				structuralSimilarity = sortedOverlap(probe.windows, cand.windows) / largest;
			}
			if (Math.max(callSimilarity, structuralSimilarity) >= MIN_SIMILARITY) {
				scored.push({ unit: candUnit, callSimilarity, structuralSimilarity });
			}
		}
		const rank = (c: DuplicateCandidate) => Math.max(c.callSimilarity, c.structuralSimilarity);
		return scored.sort((a, b) => rank(b) - rank(a)).slice(0, limit);
	}
}
/** A test file by the conventions every language here shares: a test directory or a `.test.`/`.spec.` name. */
export function isTestPath(path: string): boolean {
	return /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/.test(path);
}
export interface DuplicateFinding {
	readonly unit: CodeUnit;
	readonly candidate: CodeUnit;
	/** A hard-pass System One judgment. A provisional one is shown, not acted on. */
	readonly decisive: boolean;
}
/** What judges duplicates: the System One controller's batched System One evaluation. */
export interface DuplicateJudge {
	evaluateCodeDuplicates(
		pairs: readonly { readonly unit: CodeUnit; readonly candidates: readonly CodeUnit[] }[],
		signal?: AbortSignal,
	): Promise<Record<string, unknown>>;
}
export interface CodeDuplicateReviewerDeps {
	getController(): DuplicateJudge | undefined;
	warn(message: string): void;
	lister?: FileLister;
}
export interface CodeDuplicateReview {
	readonly note: string;
	readonly confirmedProductionDuplicates: number;
}
export type ReviewNewCode = (input: {
	toolName: string;
	args: unknown;
	cwd: string;
	signal?: AbortSignal;
}) => Promise<CodeDuplicateReview | undefined>;
/** Question id for one (new unit, candidate) pair; both ride in the state under `u<i>` and `u<i>c<j>`. */
export function duplicateQuestionId(unitIndex: number, candidateIndex: number): string {
	return `same_responsibility_u${unitIndex}c${candidateIndex}`;
}
/**
 * Reviews one successful edit/write for new code that duplicates existing logic. Returns the note to
 * append to the tool result, or undefined. Structure and calls find the candidates; whether they do
 * the same job is System One's judgment, asked for every pair in one request. An outage is reported once until
 * System One answers again.
 */
export class CodeDuplicateReviewer {
	private readonly deps: CodeDuplicateReviewerDeps;
	private readonly indexes = new Map<string, SemanticUnitIndex>();
	private outageReported = false;
	constructor(deps: CodeDuplicateReviewerDeps) {
		this.deps = deps;
	}
	private index(root: string, glob: string): SemanticUnitIndex {
		const key = `${root}\u0000${glob}`;
		let index = this.indexes.get(key);
		if (!index) {
			index = new SemanticUnitIndex(root, glob, this.deps.lister ?? harnessFileLister, undefined, {
				maxFiles: MAX_LIVE_INDEX_FILES,
			});
			this.indexes.set(key, index);
		}
		return index;
	}
	private reviewRootFor(cwd: string, unit: CodeUnit): { root: string; unit: CodeUnit } {
		if (this.deps.lister) return { root: cwd, unit };
		try {
			const repo = findCandidateRepository(dirname(resolve(cwd, unit.path)));
			if (repo && scopedDuplicatePath(cwd, repo)) {
				const relPath = scopedDuplicatePath(repo, resolve(cwd, unit.path));
				if (relPath) return { root: repo, unit: { ...unit, path: relPath } };
			}
		} catch {
			// Fall back to cwd if repository resolution fails.
		}
		return { root: cwd, unit };
	}
	async review(
		toolName: string,
		args: unknown,
		cwd: string,
		signal?: AbortSignal,
	): Promise<CodeDuplicateReview | undefined> {
		const controller = this.deps.getController();
		if (!controller) return undefined;
		const rawUnits = newCodeUnits(toolName, args, cwd);
		if (rawUnits.length === 0) return undefined;
		const budgetSignal = AbortSignal.timeout(CODE_DUPLICATE_REVIEW_BUDGET_MS);
		const reviewSignal = signal ? AbortSignal.any([signal, budgetSignal]) : budgetSignal;
		const scoped = rawUnits.map((unit) => this.reviewRootFor(cwd, unit));
		const byIndex = new Map<string, { index: SemanticUnitIndex; paths: Set<string> }>();
		for (const { root, unit } of scoped) {
			const glob = sourceGlobFor(unit.path);
			if (!glob) continue;
			const key = `${root}\u0000${glob}`;
			let bucket = byIndex.get(key);
			if (!bucket) {
				bucket = { index: this.index(root, glob), paths: new Set() };
				byIndex.set(key, bucket);
			}
			bucket.paths.add(unit.path);
		}
		try {
			await Promise.all(
				[...byIndex.values()].map(async ({ index, paths }) => {
					if (!index.hasWarmed) {
						let timer: ReturnType<typeof setTimeout> | undefined;
						await Promise.race([
							index.ensureWarmed().catch(() => undefined),
							new Promise<void>((resolve) => {
								timer = setTimeout(resolve, COLD_WARM_CAP_MS);
							}),
						]);
						clearTimeout(timer);
					}
					await index.updateFiles([...paths], reviewSignal);
				}),
			);
		} catch {
			if (signal?.aborted || budgetSignal.aborted) return undefined;
		}
		const findings: DuplicateFinding[] = [];
		const pairs: { unit: CodeUnit; candidates: CodeUnit[] }[] = [];
		for (const { root, unit } of scoped) {
			const glob = sourceGlobFor(unit.path);
			if (!glob) continue;
			// Identical structure with names and literals erased ranks a candidate high, but it is not the
			// same job (two predicates of one shape test different values): every candidate is judged.
			// Production code is never told to reuse a test helper; test code may reuse anything.
			const judged = this.index(root, glob)
				.candidates(unit)
				.map((candidate) => candidate.unit)
				.filter((candidate) => isTestPath(unit.path) || !isTestPath(candidate.path));
			if (judged.length > 0) pairs.push({ unit, candidates: judged });
		}
		if (pairs.length > 0) {
			try {
				const answers = await controller.evaluateCodeDuplicates(pairs, reviewSignal);
				this.outageReported = false;
				pairs.forEach(({ unit, candidates }, unitIndex) => {
					candidates.forEach((candidate, candidateIndex) => {
						const answer = answers[duplicateQuestionId(unitIndex, candidateIndex)] as
							| { band?: unknown; noul?: unknown }
							| undefined;
						if (settledAnswer(answer) === true)
							findings.push({ unit, candidate, decisive: isDecisivelyTrue(answer) });
					});
				});
			} catch (error) {
				if (signal?.aborted || budgetSignal.aborted) return undefined;
				if (!this.outageReported)
					this.deps.warn(
						`New code is not being checked for semantic duplicates: ${error instanceof Error ? error.message : String(error)}`,
					);
				this.outageReported = true;
			}
		}
		const now = Date.now();
		for (const { index } of byIndex.values()) {
			if (index.hasWarmed && now - index.lastRefreshAt >= BACKGROUND_REFRESH_INTERVAL_MS) {
				void index.refresh().catch(() => undefined);
			}
		}
		// The operator sees every finding: the note in the tool result steers the model, but a model that
		// ignores it must not hide the duplicate.
		for (const finding of findings)
			this.deps.warn(
				finding.decisive
					? `Duplicate logic: ${finding.unit.name} (${finding.unit.path}) does the same job as ${finding.candidate.name} (${finding.candidate.path}:${finding.candidate.line})`
					: `Possible duplicate: ${finding.unit.name} (${finding.unit.path}) may repeat ${finding.candidate.name} (${finding.candidate.path}:${finding.candidate.line})`,
			);
		const decisive = findings.filter((finding) => finding.decisive);
		if (decisive.length === 0) return undefined;
		const note = [
			"System One: this change adds logic that already exists.",
			...decisive.map(
				(f) =>
					`- ${f.unit.name} (${f.unit.path}:${f.unit.line}) does the same job as ${f.candidate.name} (${f.candidate.path}:${f.candidate.line}).`,
			),
			"Reuse or extend the existing function instead of keeping two implementations of one responsibility.",
		].join("\n");
		return { note, confirmedProductionDuplicates: decisive.filter(({ unit }) => !isTestPath(unit.path)).length };
	}
}
export interface SemanticDuplicateVerdict {
	readonly unit: CodeUnit;
	readonly candidate: CodeUnit;
	/** Probability the two do the same job; NaN when System One returned no answer for the pair. */
	readonly probability: number;
	readonly band: NoulBand | "missing" | "oversized";
}
export interface SemanticDuplicateScan {
	readonly units: number;
	readonly pairs: number;
	readonly requests: number;
	readonly failedRequests: number;
	readonly verdicts: readonly SemanticDuplicateVerdict[];
}
/** Candidate pairs below this similarity are not worth a judgment in a whole-repository scan. */
const SCAN_MIN_SIMILARITY = 0.5;
/** One atomic question and two complete, redacted units per pair. */
export function planCodeDuplicateBatches(
	pairs: readonly { readonly unit: CodeUnit; readonly candidates: readonly CodeUnit[] }[],
	model: string,
	redact: (text: string) => string,
) {
	const view = ({ path, name, code }: CodeUnit) => ({ path: redact(path), name: redact(name), code: redact(code) });
	const items = pairs.flatMap(({ unit, candidates }, index) => {
		const key = `u${index}`;
		const original = view(unit);
		return candidates.map((candidate, offset) => ({
			key,
			candidateKey: `${key}c${offset}`,
			id: duplicateQuestionId(index, offset),
			original,
			candidate: view(candidate),
		}));
	});
	return planEvaluationBatches<Record<string, unknown>>({
		count: items.length,
		model,
		empty: () => ({}),
		withItem: (state, index) => {
			const { key, candidateKey, original, candidate } = items[index]!;
			return { ...state, [key]: original, [candidateKey]: candidate };
		},
		questionId: (index) => items[index]!.id,
		question: (index) => {
			const { key, candidateKey } = items[index]!;
			return {
				type: "boolean",
				instructions: `Do \`${key}\` and \`${candidateKey}\` independently implement the same decision or workflow, even with different names, structure or layers? Trace inputs, state changes, ordered effects and outcomes.`,
				criteria: {
					true: "Both own the same behavior. One implementation could serve both while preserving authority, effect order, failure and cancellation semantics.",
					false: "A caller or adapter delegates to the owner, only helper calls overlap, or different authority, timing, failure or cancellation rules require separate behavior.",
				},
			};
		},
	});
}
/** Score every indexed unit as a probe across worker threads that share the arena without copies. */
async function scoreAllUnits(
	arena: ArenaBuffers,
	candidatesPerUnit: number,
	threads: number,
	signal?: AbortSignal,
): Promise<{ probe: number; candidate: number; similarity: number }[]> {
	signal?.throwIfAborted();
	const parameters: ScoringParameters = { ...SCORING, limit: candidatesPerUnit };
	const count = arena.unitCount;
	const workers = Math.max(1, Math.min(threads, Math.ceil(count / 256)));
	const chunk = Math.ceil(count / workers);
	const parts = await Promise.all(
		Array.from({ length: workers }, (_, index) => {
			const from = index * chunk;
			const to = Math.min(count, from + chunk);
			return new Promise<Float64Array>((resolve, reject) => {
				const worker = new Worker(
					new URL(`./code-duplicate-scan-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
					{
						workerData: { arena, parameters, from, to },
					},
				);
				const abort = () => {
					reject(signal?.reason);
					void worker.terminate();
				};
				signal?.addEventListener("abort", abort, { once: true });
				worker.once("message", (packed: Float64Array) => resolve(packed));
				worker.once("error", reject);
				worker.once("exit", (code) => {
					signal?.removeEventListener("abort", abort);
					if (code !== 0) reject(new Error(`duplicate scan worker exited with code ${code}`));
				});
			});
		}),
	);
	const scored: { probe: number; candidate: number; similarity: number }[] = [];
	for (const packed of parts)
		for (let at = 0; at + 3 < packed.length; at += 4)
			scored.push({
				probe: packed[at]!,
				candidate: packed[at + 1]!,
				similarity: Math.max(packed[at + 2]!, packed[at + 3]!),
			});
	return scored;
}
/**
 * Judge every indexed unit against its closest candidates, each unordered pair once: the System One
 * counterpart of a clone report. Candidates are scored across worker threads over the shared arena;
 * System One requests are batched and kept in flight concurrently.
 */
export async function scanSemanticDuplicates(options: {
	readonly index: SemanticUnitIndex;
	readonly controller: DuplicateJudge;
	readonly additionalPairs?: readonly { readonly unit: CodeUnit; readonly candidate: CodeUnit }[];
	readonly concurrency?: number;
	readonly threads?: number;
	readonly candidatesPerUnit?: number;
	readonly signal?: AbortSignal;
}): Promise<SemanticDuplicateScan> {
	const { arena, units } = options.index.snapshot();
	const scored =
		units.length === 0
			? []
			: await scoreAllUnits(
					arena,
					options.candidatesPerUnit ?? 3,
					options.threads ?? Math.max(1, availableParallelism() - 1),
					options.signal,
				);
	const location = ({ path, line, column, name }: CodeUnit) => JSON.stringify([path, line, column, name]);
	const locations = new Set(units.map(location));
	const seen = new Set<string>();
	const pairs: { unit: CodeUnit; candidate: CodeUnit }[] = [];
	const addPair = (unit: CodeUnit, candidate: CodeUnit) => {
		const left = location(unit);
		const right = location(candidate);
		if (left === right) return;
		const key = left < right ? `${left}\0${right}` : `${right}\0${left}`;
		if (seen.has(key)) return;
		seen.add(key);
		locations.add(left);
		locations.add(right);
		pairs.push({ unit, candidate });
	};
	// Prefer the full parsed bodies when both discovery paths find the same pair.
	for (const { unit, candidate } of options.additionalPairs ?? []) addPair(unit, candidate);
	for (const { probe, candidate, similarity } of scored) {
		if (similarity < SCAN_MIN_SIMILARITY) continue;
		addPair(units[probe]!, units[candidate]!);
	}
	options.signal?.throwIfAborted();
	const verdicts: SemanticDuplicateVerdict[] = [];
	const batches: (typeof pairs)[] = [];
	// A full syntax tree can yield a unit larger than a model request. Isolate that pair
	// without clipping its evidence or dropping the other judgments from the report.
	function admit(group: typeof pairs): void {
		try {
			const planned = planCodeDuplicateBatches(
				group.map(({ unit, candidate }) => ({ unit, candidates: [candidate] })),
				SYSTEM_ONE_PINNED_MODEL,
				redactSecrets,
			);
			for (const { indexes } of planned) batches.push(indexes.map((index) => group[index]!));
		} catch (error) {
			if (!(error instanceof ModelEvaluationBudgetError)) throw error;
			if (group.length === 1) {
				verdicts.push({ ...group[0]!, probability: Number.NaN, band: "oversized" });
				return;
			}
			const middle = Math.floor(group.length / 2);
			admit(group.slice(0, middle));
			admit(group.slice(middle));
		}
	}
	// Bound the temporary redacted copies while planning a repository-sized scan.
	for (let offset = 0; offset < pairs.length; offset += 256) admit(pairs.slice(offset, offset + 256));
	let failedRequests = 0;
	let next = 0;
	const worker = async () => {
		while (next < batches.length) {
			options.signal?.throwIfAborted();
			const batch = batches[next++];
			if (!batch) break;
			let answers: Record<string, unknown> | undefined;
			try {
				answers = await options.controller.evaluateCodeDuplicates(
					batch.map((pair) => ({ unit: pair.unit, candidates: [pair.candidate] })),
					options.signal,
				);
			} catch {
				options.signal?.throwIfAborted();
			}
			let incomplete = false;
			batch.forEach((pair, index) => {
				const probability = noulProbability(answers?.[duplicateQuestionId(index, 0)]);
				if (probability === undefined) {
					incomplete = true;
					verdicts.push({ ...pair, probability: Number.NaN, band: "missing" });
				} else verdicts.push({ ...pair, probability, band: noulBand(probability, "required_true") });
			});
			if (incomplete) failedRequests++;
		}
	};
	const concurrency = Math.min(
		SYSTEM_ONE_SCAN_CONCURRENCY,
		Math.max(1, Math.floor(options.concurrency || SYSTEM_ONE_SCAN_CONCURRENCY)),
	);
	await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
	verdicts.sort((a, b) => (b.probability || 0) - (a.probability || 0));
	options.signal?.throwIfAborted();
	return { units: locations.size, pairs: pairs.length, requests: batches.length, failedRequests, verdicts };
}
