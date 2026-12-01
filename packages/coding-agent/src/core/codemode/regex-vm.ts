/**
 * Linear-time PikeVM regular-expression compiler and executor guaranteeing O(M * N) execution with full submatch captures.
 */

import { CodeModeLimitError } from "./limits.ts";
import {
	type AnchorKind,
	MAX_NFA_STATES,
	type ParsedRegExp,
	type RegexNode,
	type ShorthandKind,
} from "./regex-parser.ts";

export interface RegexWorkBudget {
	trackWork(count: number): void;
}

export interface SafeRegExpMatch extends Array<string | undefined> {
	index: number;
	input: string;
	groups?: Record<string, string | undefined>;
}

type PikeInst =
	| { readonly op: "literal"; readonly codePoint: number }
	| { readonly op: "dot" }
	| {
			readonly op: "class";
			readonly negated: boolean;
			readonly ranges: readonly (readonly [number, number])[];
			readonly shorthands: readonly ShorthandKind[];
	  }
	| { readonly op: "assert"; readonly anchor: AnchorKind }
	| { readonly op: "save"; readonly slot: number }
	| { readonly op: "clear"; readonly slots: readonly number[] }
	| { readonly op: "jmp"; target: number }
	| { readonly op: "split"; first: number; second: number }
	| { readonly op: "match" };

export interface CompiledPikeProgram {
	readonly instructions: readonly PikeInst[];
	readonly captureCount: number;
	readonly groupNames: Readonly<Record<string, number>>;
	readonly ignoreCase: boolean;
	readonly multiline: boolean;
	readonly dotAll: boolean;
	readonly unicode: boolean;
	readonly global: boolean;
	readonly sticky: boolean;
}

/**
 * ECMAScript 22.2.2.8.2 Canonicalize(ch) helper for consistent `i` flag folding across literals, ranges, and classes.
 */
function canonicalize(code: number, unicode: boolean): number {
	if (unicode) {
		if (code >= 0x41 && code <= 0x5a) return code + 32;
		if (code < 0x80) return code;
		const folded = String.fromCodePoint(code).toLowerCase();
		return folded.length <= 2 ? (folded.codePointAt(0) ?? code) : code;
	}
	if (code >= 0x61 && code <= 0x7a) return code - 32;
	if (code < 0x80) return code;
	const upper = String.fromCharCode(code).toUpperCase();
	if (upper.length !== 1) return code;
	const mapped = upper.charCodeAt(0);
	return mapped < 0x80 ? code : mapped;
}

function isLineTerminator(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function isWord(code: number, unicode: boolean, ignoreCase: boolean): boolean {
	if (
		(code >= 0x30 && code <= 0x39) ||
		(code >= 0x41 && code <= 0x5a) ||
		(code >= 0x61 && code <= 0x7a) ||
		code === 0x5f
	) {
		return true;
	}
	return unicode && ignoreCase && (code === 0x017f || code === 0x212a);
}

function isWhitespace(code: number): boolean {
	return (
		code === 0x20 ||
		(code >= 0x09 && code <= 0x0d) ||
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	);
}

function matchShorthand(kind: ShorthandKind, code: number, unicode: boolean, ignoreCase: boolean): boolean {
	switch (kind) {
		case "d":
			return isDigit(code);
		case "D":
			return !isDigit(code);
		case "w":
			return isWord(code, unicode, ignoreCase);
		case "W":
			return !isWord(code, unicode, ignoreCase);
		case "s":
			return isWhitespace(code);
		case "S":
			return !isWhitespace(code);
	}
}

function matchCanonicalRange(canonicalInput: number, lo: number, hi: number, unicode: boolean): boolean {
	if (lo === hi) {
		return canonicalInput === canonicalize(lo, unicode);
	}
	// Fast path for ranges wholly inside printable ASCII.
	if (lo <= 0x7f && hi <= 0x7f) {
		for (let c = lo; c <= hi; c++) {
			if (canonicalize(c, unicode) === canonicalInput) return true;
		}
		return false;
	}
	// Exact range match (non-ASCII canonical folding) bounded per spec.
	if (canonicalInput >= lo && canonicalInput <= hi) return true;
	if (hi - lo <= 512) {
		for (let c = lo; c <= hi; c++) {
			if (canonicalize(c, unicode) === canonicalInput) return true;
		}
		return false;
	}
	const alt = canonicalize(canonicalInput, unicode);
	return alt >= lo && alt <= hi;
}

function matchCharClass(
	inst: Extract<PikeInst, { op: "class" }>,
	code: number,
	unicode: boolean,
	ignoreCase: boolean,
): boolean {
	let matched = false;
	for (const shorthand of inst.shorthands) {
		if (matchShorthand(shorthand, code, unicode, ignoreCase)) {
			matched = true;
			break;
		}
	}
	if (!matched) {
		const canonicalInput = ignoreCase ? canonicalize(code, unicode) : code;
		for (const [lo, hi] of inst.ranges) {
			if (!ignoreCase) {
				if (code >= lo && code <= hi) {
					matched = true;
					break;
				}
			} else if (matchCanonicalRange(canonicalInput, lo, hi, unicode)) {
				matched = true;
				break;
			}
		}
	}
	return inst.negated ? !matched : matched;
}

function collectCaptureSlots(node: RegexNode, slots: number[]): void {
	switch (node.kind) {
		case "group":
			if (node.captureIndex !== null) {
				slots.push(node.captureIndex * 2, node.captureIndex * 2 + 1);
			}
			collectCaptureSlots(node.child, slots);
			return;
		case "seq":
			for (const part of node.parts) collectCaptureSlots(part, slots);
			return;
		case "alt":
			for (const branch of node.branches) collectCaptureSlots(branch, slots);
			return;
		case "repeat":
			collectCaptureSlots(node.child, slots);
			return;
		default:
			return;
	}
}

export function compilePikeProgram(parsed: ParsedRegExp): CompiledPikeProgram {
	const ignoreCase = parsed.flags.includes("i");
	const multiline = parsed.flags.includes("m");
	const dotAll = parsed.flags.includes("s");
	const unicode = parsed.flags.includes("u");
	const global = parsed.flags.includes("g");
	const sticky = parsed.flags.includes("y");

	const instructions: PikeInst[] = [];
	const emit = (inst: PikeInst): number => {
		if (instructions.length >= MAX_NFA_STATES) {
			throw new CodeModeLimitError("RegExp complexity limit exceeded");
		}
		const index = instructions.length;
		instructions.push(inst);
		return index;
	};

	const emitNode = (node: RegexNode): void => {
		switch (node.kind) {
			case "empty":
				return;
			case "literal":
				emit({
					op: "literal",
					codePoint: ignoreCase ? canonicalize(node.codePoint, unicode) : node.codePoint,
				});
				return;
			case "dot":
				emit({ op: "dot" });
				return;
			case "anchor":
				emit({ op: "assert", anchor: node.anchor });
				return;
			case "charClass":
				emit({
					op: "class",
					negated: node.negated,
					ranges: node.ranges,
					shorthands: node.shorthands,
				});
				return;
			case "group":
				if (node.captureIndex !== null) emit({ op: "save", slot: node.captureIndex * 2 });
				emitNode(node.child);
				if (node.captureIndex !== null) emit({ op: "save", slot: node.captureIndex * 2 + 1 });
				return;
			case "lookaround":
				// Parser guarantees lookarounds never reach PikeVM.
				return;
			case "seq":
				for (const part of node.parts) emitNode(part);
				return;
			case "alt": {
				if (node.branches.length === 0) return;
				if (node.branches.length === 1) {
					emitNode(node.branches[0]!);
					return;
				}
				const jumpEnds: number[] = [];
				for (let i = 0; i < node.branches.length - 1; i++) {
					const splitPc = emit({ op: "split", first: 0, second: 0 });
					(instructions[splitPc] as { first: number }).first = instructions.length;
					emitNode(node.branches[i]!);
					jumpEnds.push(emit({ op: "jmp", target: 0 }));
					(instructions[splitPc] as { second: number }).second = instructions.length;
				}
				emitNode(node.branches[node.branches.length - 1]!);
				const endPc = instructions.length;
				for (const jmpPc of jumpEnds) {
					(instructions[jmpPc] as { target: number }).target = endPc;
				}
				return;
			}
			case "repeat": {
				const childCaptureSlots: number[] = [];
				collectCaptureSlots(node.child, childCaptureSlots);
				const emitBody = () => {
					if (childCaptureSlots.length > 0) {
						emit({ op: "clear", slots: childCaptureSlots });
					}
					emitNode(node.child);
				};
				const emitGuardedIteration = (loopTarget?: number) => {
					const splitPc = emit({ op: "split", first: 0, second: 0 });
					const bodyPc = instructions.length;
					emitBody();
					if (loopTarget !== undefined) emit({ op: "jmp", target: loopTarget });
					const afterPc = instructions.length;
					const splitInst = instructions[splitPc] as { first: number; second: number };
					splitInst.first = node.greedy ? bodyPc : afterPc;
					splitInst.second = node.greedy ? afterPc : bodyPc;
				};
				for (let i = 0; i < node.min; i++) {
					emitBody();
				}
				if (node.max === null) {
					emitGuardedIteration(instructions.length);
					return;
				}
				const optionalCount = node.max - node.min;
				for (let i = 0; i < optionalCount; i++) {
					emitGuardedIteration();
				}
				return;
			}
		}
	};

	emit({ op: "save", slot: 0 });
	emitNode(parsed.ast);
	emit({ op: "save", slot: 1 });
	emit({ op: "match" });

	return {
		instructions,
		captureCount: parsed.captureCount,
		groupNames: parsed.groupNames,
		ignoreCase,
		multiline,
		dotAll,
		unicode,
		global,
		sticky,
	};
}

function buildExecResult(program: CompiledPikeProgram, input: string, slots: Int32Array): SafeRegExpMatch {
	const totalGroups = program.captureCount;
	const result = new Array<string | undefined>(totalGroups + 1) as SafeRegExpMatch;
	const start = slots[0]!;
	const end = slots[1]!;
	result[0] = input.slice(start, end);
	for (let i = 1; i <= totalGroups; i++) {
		const s = slots[i * 2]!;
		const e = slots[i * 2 + 1]!;
		result[i] = s >= 0 && e >= s ? input.slice(s, e) : undefined;
	}
	result.index = start;
	result.input = input;
	const groupNames = Object.keys(program.groupNames);
	if (groupNames.length > 0) {
		const groups: Record<string, string | undefined> = Object.create(null);
		for (const name of groupNames) {
			groups[name] = result[program.groupNames[name]!];
		}
		result.groups = groups;
	} else {
		result.groups = undefined;
	}
	return result;
}

export function execPikeVM(
	program: CompiledPikeProgram,
	input: string,
	startIndex: number,
	budget: RegexWorkBudget,
): SafeRegExpMatch | null {
	const insts = program.instructions;
	const slotCount = (program.captureCount + 1) * 2;
	const visited = new Int32Array(insts.length);
	let gen = 0;
	let workPending = 1;

	const flushWork = () => {
		if (workPending > 0) {
			budget.trackWork(workPending);
			workPending = 0;
		}
	};
	const countTransition = () => {
		workPending++;
		if (workPending >= 16) {
			budget.trackWork(1);
			workPending = 0;
		}
	};

	const checkAssert = (anchor: AnchorKind, pos: number): boolean => {
		switch (anchor) {
			case "start":
				return pos === 0 || (program.multiline && pos > 0 && isLineTerminator(input.charCodeAt(pos - 1)));
			case "end":
				return (
					pos === input.length ||
					(program.multiline && pos < input.length && isLineTerminator(input.charCodeAt(pos)))
				);
			case "word":
			case "nonword": {
				const prevWord = pos > 0 && isWord(input.charCodeAt(pos - 1), program.unicode, program.ignoreCase);
				const nextWord = pos < input.length && isWord(input.charCodeAt(pos), program.unicode, program.ignoreCase);
				return anchor === "word" ? prevWord !== nextWord : prevWord === nextWord;
			}
		}
	};

	type Thread = { pc: number; slots: Int32Array };

	const addThread = (list: Thread[], pc: number, slots: Int32Array, pos: number): void => {
		if (visited[pc] === gen) return;
		visited[pc] = gen;
		countTransition();
		const inst = insts[pc]!;
		switch (inst.op) {
			case "jmp":
				addThread(list, inst.target, slots, pos);
				return;
			case "split":
				addThread(list, inst.first, slots, pos);
				addThread(list, inst.second, slots, pos);
				return;
			case "save": {
				const nextSlots = slots.slice();
				nextSlots[inst.slot] = pos;
				addThread(list, pc + 1, nextSlots, pos);
				return;
			}
			case "clear": {
				let changed = false;
				for (const slot of inst.slots) {
					if (slots[slot] !== -1) {
						changed = true;
						break;
					}
				}
				if (!changed) {
					addThread(list, pc + 1, slots, pos);
					return;
				}
				const nextSlots = slots.slice();
				for (const slot of inst.slots) nextSlots[slot] = -1;
				addThread(list, pc + 1, nextSlots, pos);
				return;
			}
			case "assert":
				if (checkAssert(inst.anchor, pos)) {
					addThread(list, pc + 1, slots, pos);
				}
				return;
			default:
				list.push({ pc, slots });
		}
	};

	const matchesCode = (inst: PikeInst, code: number): boolean => {
		switch (inst.op) {
			case "literal": {
				const check = program.ignoreCase ? canonicalize(code, program.unicode) : code;
				return check === inst.codePoint;
			}
			case "dot":
				return program.dotAll || !isLineTerminator(code);
			case "class":
				return matchCharClass(inst, code, program.unicode, program.ignoreCase);
			default:
				return false;
		}
	};

	const initialSlots = new Int32Array(slotCount);
	initialSlots.fill(-1);

	let current: Thread[] = [];
	let next: Thread[] = [];
	let bestMatch: Int32Array | undefined;

	let pos = Math.max(0, Math.min(startIndex, input.length));
	gen++;
	addThread(current, 0, initialSlots, pos);

	while (pos <= input.length) {
		const hasInput = pos < input.length;
		let code = -1;
		let stepWidth = 1;
		if (hasInput) {
			if (program.unicode) {
				code = input.codePointAt(pos)!;
				stepWidth = code > 0xffff ? 2 : 1;
			} else {
				code = input.charCodeAt(pos);
			}
		}

		gen++;
		for (let i = 0; i < current.length; i++) {
			const thread = current[i]!;
			const inst = insts[thread.pc]!;
			if (inst.op === "match") {
				bestMatch = thread.slots;
				// Leftmost-first: discard lower-priority threads at this position, while letting higher-priority
				// threads already queued in `next` finish extending their longer/greedy prefix.
				break;
			}
			if (hasInput && matchesCode(inst, code)) {
				addThread(next, thread.pc + 1, thread.slots, pos + stepWidth);
			}
		}

		// In unanchored mode, spawn a fresh start attempt at the next position ONLY if no higher-priority
		// match has already been found at an earlier index (since leftmost beats later starts).
		if (!program.sticky && !bestMatch && hasInput) {
			addThread(next, 0, initialSlots, pos + stepWidth);
		}

		if (next.length === 0 || !hasInput) {
			break;
		}

		current = next;
		next = [];
		pos += stepWidth;
	}

	flushWork();
	return bestMatch ? buildExecResult(program, input, bestMatch) : null;
}
