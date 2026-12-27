/** Root semantic project-rule wiring for a live session (GOVERNANCE_LIVE_PATHS.md, RCG-041..043, RCG-046). */
import { lstatSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { RULE_CONFLICT_NOTE } from "../../kernel/goal-policy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	FileSnapshotChangedError,
	openContainedFileSync,
	readFileDescriptorBoundedSync,
} from "../../kernel/storage/bounded-file.ts";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import { scanContextFileThreats, stripInvisibleUnicode } from "../security/context-threat-scanner.ts";
import type { OwnerRulePolicy } from "./durable-owner-rules.ts";
import { OWNER_RULE_JUDGED_PHASES, ownerRuleToSemanticRule } from "./durable-owner-rules.ts";
import {
	boundedChange,
	compileRulesFromText,
	type ProjectRuleEngine,
	SemanticProjectRuleController,
} from "./semantic-project-rule-controller.ts";
import {
	blocksRuleTransition,
	type CompletionRuleInput,
	type MutationRuleInput,
	type RuleFileScanResult,
	type RulePhase,
	type RuleRepairWork,
	type RuleValidationResult,
	type SemanticRule,
	type TaskPostflightRuleInput,
} from "./types.ts";
export interface TrustedRuleSource {
	readonly path: string;
	readonly content: string;
}
export interface ProjectRuleAdmission {
	readonly projectContextEnabled: boolean;
	readonly projectTrusted: boolean;
	readonly isPathAllowed?: (filePath: string) => boolean;
}
export interface SessionProjectRulesDeps extends ProjectRuleEngine {
	readonly cwd: string;
	getTrustedRuleSources(): readonly TrustedRuleSource[];
	getProjectRuleAdmission?(): ProjectRuleAdmission | undefined;
	getOwnerRulePolicies(): readonly OwnerRulePolicy[];
	recordRepairWork(repair: RuleRepairWork): void;
	emitViolation?(result: RuleValidationResult): void;
}
const MAX_SCOPED_RULE_SCAN = 256;
const MAX_SCOPED_RULE_FILES = 32;
const MAX_RULE_FILE_EVIDENCE_BYTES = 32 * 1024;
const MAX_RULE_FULL_SCAN_BYTES = 1024 * 1024;
export const PROJECT_RULE_REPAIR_CUSTOM_TYPE = "project-rule-repair-work";
const isEnoent = (err: unknown): boolean =>
	typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT";
function safeRealpathSync(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}
const fmtPath = (p: string) => (process.platform === "win32" ? normalizeSlashes(p) : p);
function evidenceKey(file: string, absCwd: string): string {
	const absolute = resolve(absCwd, file);
	return fmtPath(pathContains(absCwd, absolute) ? relative(absCwd, absolute) || file : absolute);
}
function scanRuleFile(
	filePath: string,
	absCwd: string,
	test: (chunk: string) => boolean | RuleFileScanResult,
): RuleFileScanResult {
	const rootReal = safeRealpathSync(absCwd);
	if (!rootReal) return "unavailable";
	try {
		return (
			openContainedFileSync(rootReal, resolve(absCwd, filePath), "Project rule scan", (fd, before) => {
				if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > MAX_RULE_FULL_SCAN_BYTES) {
					return "unavailable";
				}
				const buf = readFileDescriptorBoundedSync(fd, MAX_RULE_FULL_SCAN_BYTES);
				if (!buf) return "unavailable";
				const r = test(buf.toString("utf-8"));
				return r === true ? "match" : r === false ? "clean" : r;
			}) ?? "unavailable"
		);
	} catch (error) {
		if (!isEnoent(error))
			harnessLog.debug("project-rules", "project rule full scan unavailable", () => ({
				file: evidenceKey(filePath, absCwd),
				error: error instanceof Error ? error.message : String(error),
			}));
		return "unavailable";
	}
}
const statSig = (s: { mtimeMs: number; ctimeMs: number; size: number; ino: number }) =>
	`${s.mtimeMs}\0${s.ctimeMs}\0${s.size}\0${s.ino}`;
type ScopedRuleCache = Map<string, { sig: string; source?: TrustedRuleSource }>;
const sameSources = (a: readonly TrustedRuleSource[], b: readonly TrustedRuleSource[]) =>
	a.length === b.length && a.every((s, i) => s.path === b[i]!.path && s.content === b[i]!.content);
const samePolicies = (a: readonly Pick<OwnerRulePolicy, "id" | "revision">[], b: readonly OwnerRulePolicy[]) =>
	a.length === b.length && a.every((p, i) => p.id === b[i]!.id && p.revision === b[i]!.revision);
function loadScopedProjectRuleSources(
	cwd: string,
	admission: ProjectRuleAdmission | undefined,
	cache: ScopedRuleCache,
): TrustedRuleSource[] {
	const clear = () => {
		cache.clear();
		return [] as TrustedRuleSource[];
	};
	if (admission?.projectContextEnabled !== true || admission.projectTrusted !== true) return clear();
	const out: TrustedRuleSource[] = [];
	const seen = new Set<string>();
	const rulesDir = join(cwd, ".pi", "rules");
	try {
		const realCwd = realpathSync(cwd);
		const dirStat = lstatSync(rulesDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return clear();
		const realRulesDir = realpathSync(rulesDir);
		if (!pathContains(realCwd, realRulesDir)) return clear();
		const allMd = readdirSync(rulesDir)
			.filter((n) => n.endsWith(".md"))
			.sort();
		if (allMd.length > MAX_SCOPED_RULE_SCAN)
			harnessLog.debug("project-rules", "scoped rule scan capped", () => ({ dir: rulesDir, total: allMd.length }));
		for (const name of allMd.slice(0, MAX_SCOPED_RULE_SCAN)) {
			if (out.length >= MAX_SCOPED_RULE_FILES) {
				harnessLog.debug("project-rules", "scoped rule limit reached", () => ({ dir: rulesDir }));
				break;
			}
			const filePath = join(rulesDir, name);
			if (admission.isPathAllowed?.(filePath) === false) continue;
			seen.add(filePath);
			try {
				const st = lstatSync(filePath);
				if (st.isFile() && !st.isSymbolicLink()) {
					const hit = cache.get(filePath);
					if (hit?.sig === `${realRulesDir}\0${statSig(st)}`) {
						if (hit.source) out.push(hit.source);
						continue;
					}
				} else cache.delete(filePath);
				const read = openContainedFileSync(realRulesDir, filePath, "Scoped project rule", (fd, before) => {
					const buf = readFileDescriptorBoundedSync(fd, MAX_RULE_FILE_EVIDENCE_BYTES);
					if (!buf)
						harnessLog.debug("project-rules", "skipped oversized scoped project rule", () => ({ filePath }));
					return { before, raw: buf?.toString("utf-8") };
				});
				if (!read) {
					cache.delete(filePath);
					continue;
				}
				const cleaned = read.raw === undefined ? undefined : stripInvisibleUnicode(read.raw).cleaned;
				const source =
					cleaned !== undefined && scanContextFileThreats(cleaned, "strict").length === 0
						? { path: filePath, content: cleaned }
						: undefined;
				cache.set(filePath, { sig: `${realRulesDir}\0${statSig(read.before)}`, source });
				if (source) out.push(source);
			} catch (error) {
				cache.delete(filePath);
				if (!isEnoent(error))
					harnessLog.debug("project-rules", "skipped scoped project rule", () => ({
						filePath,
						error: error instanceof Error ? error.message : String(error),
					}));
			}
		}
		for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
	} catch (error) {
		cache.clear();
		if (!isEnoent(error))
			harnessLog.debug("project-rules", "failed to read scoped rule dir", () => ({
				dir: rulesDir,
				error: error instanceof Error ? error.message : String(error),
			}));
	}
	return out;
}
/** Owns the live rule controller and transition hooks, recompiling lazily on source/policy changes. */
export class SessionProjectRules {
	private readonly deps: SessionProjectRulesDeps;
	private readonly scopedCache: ScopedRuleCache = new Map();
	private controller?: SemanticProjectRuleController;
	private lastTrusted: TrustedRuleSource[] = [];
	private lastScoped: TrustedRuleSource[] = [];
	private lastPolicies: Array<{ id: string; revision: number }> = [];
	private readonly queuedRepairs: RuleRepairWork[] = [];
	constructor(deps: SessionProjectRulesDeps) {
		this.deps = deps;
	}
	getRules(): readonly SemanticRule[] {
		return this.getController().rules;
	}
	getQueuedRepairWork(): readonly RuleRepairWork[] {
		return [...this.queuedRepairs];
	}
	private getController(): SemanticProjectRuleController {
		const sources = this.deps.getTrustedRuleSources();
		const scoped = loadScopedProjectRuleSources(
			this.deps.cwd,
			this.deps.getProjectRuleAdmission?.(),
			this.scopedCache,
		);
		const policies = this.deps.getOwnerRulePolicies();
		if (
			this.controller &&
			sameSources(this.lastTrusted, sources) &&
			sameSources(this.lastScoped, scoped) &&
			samePolicies(this.lastPolicies, policies)
		)
			return this.controller;
		const allSources = [...sources, ...scoped];
		const rules = [
			...allSources.flatMap((source) => compileRulesFromText(source.content, source.path)),
			...policies.flatMap((policy) =>
				OWNER_RULE_JUDGED_PHASES.map((phase) => ownerRuleToSemanticRule(policy, phase)),
			),
		];
		this.controller = new SemanticProjectRuleController(rules, this.deps);
		this.lastTrusted = sources.map((s) => ({ path: s.path, content: s.content }));
		this.lastScoped = scoped.map((s) => ({ path: s.path, content: s.content }));
		this.lastPolicies = policies.map((p) => ({ id: p.id, revision: p.revision }));
		return this.controller;
	}
	private async evaluate(
		phase: RulePhase,
		input: MutationRuleInput | TaskPostflightRuleInput | CompletionRuleInput,
		record = true,
	): Promise<RuleValidationResult> {
		const result = await this.getController().validate(phase, input);
		input.signal?.throwIfAborted();
		if (!record || (result.passed && !result.advisory)) return result;
		if (result.repairWork) {
			this.queuedRepairs.push(result.repairWork);
			this.deps.recordRepairWork(result.repairWork);
		}
		if (result.advisory || blocksRuleTransition(result)) this.deps.emitViolation?.(result);
		return result;
	}
	/** Tool-gate verdict on a mutation under the owner's rule authority. Unsettled semantic rules never block. */
	async acceptMutation(
		input: { toolName: string; changedFiles: readonly string[]; patch?: string; cwd?: string },
		authority: "unset" | "ask" | "user" | "written",
	): Promise<{ blocked: boolean; explanation?: string; repairId?: string; note?: string }> {
		if (authority === "user") return { blocked: false };
		const result = await this.validateMutation(input, { record: authority !== "ask" });
		if (!blocksRuleTransition(result)) {
			const doubts = result.doubts ?? [];
			if (doubts.length === 0) return { blocked: false };
			return {
				blocked: false,
				note: `[project rules] System One did not settle whether this change follows ${doubts.length === 1 ? "this rule" : "these rules"}; check the change against ${doubts.length === 1 ? "it" : "them"} before relying on it:\n${doubts.map((doubt) => `- ${doubt.text}`).join("\n")}`,
			};
		}
		if (authority === "ask") return { blocked: true, explanation: RULE_CONFLICT_NOTE };
		return { blocked: true, explanation: result.violations[0]?.explanation, repairId: result.repairWork?.repair_id };
	}
	/** RCG-041: mutation acceptance. */
	async validateMutation(
		input: Omit<MutationRuleInput, "fileContents" | "boundedDiffEvidence" | "missingFiles" | "truncatedFiles"> & {
			patch?: string;
		},
		options?: { record?: boolean },
	): Promise<RuleValidationResult> {
		const { patch, ...ruleInput } = input;
		const effectiveCwd = ruleInput.cwd ?? this.deps.cwd;
		const absCwd = resolve(effectiveCwd);
		const { contents, missingFiles, truncatedFiles } = this.readChangedFiles(ruleInput.changedFiles, effectiveCwd);
		return this.evaluate(
			"mutation",
			{
				...ruleInput,
				cwd: effectiveCwd,
				diffContent: ruleInput.diffContent ?? patch,
				fileContents: contents,
				missingFiles,
				truncatedFiles,
				scanFile: (filePath, test) => scanRuleFile(filePath, absCwd, test),
				boundedDiffEvidence: boundedChange(
					patch ?? ruleInput.diffContent,
					contents,
					ruleInput.toolName === "write",
				),
			},
			options?.record,
		);
	}
	validateTaskPostflight(
		input: TaskPostflightRuleInput,
		options?: { record?: boolean },
	): Promise<RuleValidationResult> {
		return this.evaluate("task_postflight", this.withFileEvidence(input), options?.record);
	}
	validateCompletion(input: CompletionRuleInput, options?: { record?: boolean }): Promise<RuleValidationResult> {
		return this.evaluate("completion", this.withFileEvidence(input), options?.record);
	}
	private withFileEvidence<T extends TaskPostflightRuleInput | CompletionRuleInput>(input: T): T {
		const effectiveCwd = input.cwd ?? this.deps.cwd;
		const absCwd = resolve(effectiveCwd);
		const callerContents = input.fileContents ?? {};
		const callerKeys = new Set(Object.keys(callerContents).map((f) => evidenceKey(f, absCwd)));
		const deletedSet = new Set((input.deletedFiles ?? []).map((f) => evidenceKey(f, absCwd)));
		const read = this.readChangedFiles(
			input.changedFiles.filter((f) => !callerKeys.has(evidenceKey(f, absCwd))),
			effectiveCwd,
			deletedSet,
		);
		return {
			...input,
			cwd: effectiveCwd,
			fileContents: { ...read.contents, ...callerContents },
			missingFiles: [...new Set([...read.missingFiles, ...(input.missingFiles ?? [])])],
			truncatedFiles: [...new Set([...read.truncatedFiles, ...(input.truncatedFiles ?? [])])],
			deletedFiles: read.deletedFiles,
			scanFile: input.scanFile ?? ((filePath, test) => scanRuleFile(filePath, absCwd, test)),
		};
	}
	private readChangedFiles(
		changedFiles: readonly string[],
		effectiveCwd: string,
		deletedSet?: ReadonlySet<string>,
	): { contents: Record<string, string>; missingFiles: string[]; truncatedFiles: string[]; deletedFiles: string[] } {
		const contents: Record<string, string> = {};
		const missingFiles: string[] = [];
		const truncatedFiles: string[] = [];
		const deletedFiles: string[] = [];
		const absCwd = resolve(effectiveCwd);
		const rootReal = safeRealpathSync(absCwd);
		for (const file of changedFiles) {
			const key = evidenceKey(file, absCwd);
			if (!rootReal) {
				missingFiles.push(key);
				continue;
			}
			try {
				const slice = openContainedFileSync(
					rootReal,
					resolve(absCwd, file),
					"Project rule evidence",
					(fd, before) => {
						if (!Number.isSafeInteger(before.size) || before.size < 0) return undefined;
						const expected = Math.min(before.size, MAX_RULE_FILE_EVIDENCE_BYTES);
						const buf = Buffer.allocUnsafe(expected);
						let total = 0;
						while (total < expected) {
							const n = readSync(fd, buf, total, expected - total, total);
							if (n === 0) break;
							total += n;
						}
						if (total !== expected)
							throw new FileSnapshotChangedError("Project rule evidence changed while reading.");
						return { content: buf.toString("utf-8"), truncated: before.size > MAX_RULE_FILE_EVIDENCE_BYTES };
					},
				);
				if (!slice) {
					missingFiles.push(key);
					continue;
				}
				contents[key] = slice.content;
				if (slice.truncated) truncatedFiles.push(key);
			} catch (error) {
				if (isEnoent(error) && deletedSet?.has(key)) {
					deletedFiles.push(key);
				} else {
					missingFiles.push(key);
				}
				if (!isEnoent(error))
					harnessLog.debug("project-rules", "project rule evidence unreadable", () => ({
						file: key,
						error: error instanceof Error ? error.message : String(error),
					}));
			}
		}
		return { contents, missingFiles, truncatedFiles, deletedFiles };
	}
}
