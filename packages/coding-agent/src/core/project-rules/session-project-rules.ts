/** Root semantic project-rule wiring for a live session (GOVERNANCE_LIVE_PATHS.md, RCG-041..043, RCG-046). */
import { lstatSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { RULE_CONFLICT_NOTE } from "../../kernel/goal-policy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	FileSnapshotChangedError,
	readFileDescriptorBoundedSync,
	readFilePrefixSync,
	withStableFileDescriptorSync,
} from "../../kernel/storage/bounded-file.ts";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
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
const MAX_RULE_STREAM_SCAN_BYTES = 16 * 1024 * 1024;
const RULE_STREAM_CHUNK_BYTES = 64 * 1024;
const RULE_STREAM_OVERLAP_BYTES = 256;
export const PROJECT_RULE_REPAIR_CUSTOM_TYPE = "project-rule-repair-work";
const isEnoent = (err: unknown): boolean =>
	typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT";
function evidenceKey(file: string, absCwd: string): string {
	const absolute = resolve(absCwd, file);
	return normalizeSlashes(pathContains(absCwd, absolute) ? relative(absCwd, absolute) || file : absolute);
}
function scanRuleFile(filePath: string, absCwd: string, test: (chunk: string) => boolean): RuleFileScanResult {
	const absolute = resolve(absCwd, filePath);
	try {
		return withStableFileDescriptorSync(absolute, "Project rule scan", (fd, before) => {
			if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > MAX_RULE_STREAM_SCAN_BYTES) {
				return "unavailable";
			}
			const chunk = Buffer.allocUnsafe(RULE_STREAM_CHUNK_BYTES);
			let tail: Buffer = Buffer.alloc(0);
			let offset = 0;
			while (true) {
				const bytesRead = readSync(fd, chunk, 0, chunk.length, offset);
				if (bytesRead === 0) break;
				offset += bytesRead;
				if (offset > MAX_RULE_STREAM_SCAN_BYTES) return "unavailable";
				const slice = chunk.subarray(0, bytesRead);
				const windowBuf = tail.length > 0 ? Buffer.concat([tail, slice]) : slice;
				if (test(windowBuf.toString("utf-8"))) return "match";
				tail =
					windowBuf.length > RULE_STREAM_OVERLAP_BYTES
						? Buffer.from(windowBuf.subarray(windowBuf.length - RULE_STREAM_OVERLAP_BYTES))
						: Buffer.from(windowBuf);
			}
			if (offset !== before.size) throw new FileSnapshotChangedError("Project rule scan changed while reading.");
			return "clean";
		});
	} catch (error) {
		if (!isEnoent(error))
			harnessLog.debug("project-rules", "project rule stream scan unavailable", () => ({
				file: evidenceKey(filePath, absCwd),
				error: error instanceof Error ? error.message : String(error),
			}));
		return "unavailable";
	}
}
function loadScopedProjectRuleSources(cwd: string, admission: ProjectRuleAdmission | undefined): TrustedRuleSource[] {
	if (admission?.projectContextEnabled !== true || admission.projectTrusted !== true) return [];
	const out: TrustedRuleSource[] = [];
	const rulesDir = join(cwd, ".pi", "rules");
	try {
		const realCwd = realpathSync(cwd);
		const dirStat = lstatSync(rulesDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
		const realRulesDir = realpathSync(rulesDir);
		if (!pathContains(realCwd, realRulesDir)) return [];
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
			try {
				const stat = lstatSync(filePath);
				if (stat.isSymbolicLink() || !stat.isFile() || !pathContains(realRulesDir, realpathSync(filePath)))
					continue;
				const raw = withStableFileDescriptorSync(filePath, "Scoped project rule", (fd, openedBefore) => {
					const realFile = realpathSync(filePath);
					const realStat = lstatSync(realFile);
					if (
						openedBefore.dev !== stat.dev ||
						openedBefore.ino !== stat.ino ||
						!pathContains(realRulesDir, realFile) ||
						realStat.isSymbolicLink() ||
						!realStat.isFile() ||
						realStat.dev !== openedBefore.dev ||
						realStat.ino !== openedBefore.ino
					) {
						throw new FileSnapshotChangedError("Scoped project rule changed while it was being opened.");
					}
					const buf = readFileDescriptorBoundedSync(fd, MAX_RULE_FILE_EVIDENCE_BYTES);
					if (!buf) {
						harnessLog.debug("project-rules", "skipped oversized scoped project rule", () => ({ filePath }));
						return undefined;
					}
					return buf.toString("utf-8");
				});
				if (raw === undefined) continue;
				const { cleaned } = stripInvisibleUnicode(raw);
				if (scanContextFileThreats(cleaned, "strict").length === 0) out.push({ path: filePath, content: cleaned });
			} catch (error) {
				if (!isEnoent(error))
					harnessLog.debug("project-rules", "skipped scoped project rule", () => ({
						filePath,
						error: error instanceof Error ? error.message : String(error),
					}));
			}
		}
	} catch (error) {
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
	private controller?: SemanticProjectRuleController;
	private compiledSignature?: string;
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
		const allSources = [
			...sources,
			...loadScopedProjectRuleSources(this.deps.cwd, this.deps.getProjectRuleAdmission?.()),
		];
		const policies = this.deps.getOwnerRulePolicies();
		const signature = sha256Json({
			sources: allSources.map((source) => [source.path, source.content]),
			policies: policies.map((policy) => [policy.id, policy.revision]),
		});
		if (this.controller && this.compiledSignature === signature) return this.controller;
		const rules = [
			...allSources.flatMap((source) => compileRulesFromText(source.content, source.path)),
			...policies.flatMap((policy) =>
				OWNER_RULE_JUDGED_PHASES.map((phase) => ownerRuleToSemanticRule(policy, phase)),
			),
		];
		this.controller = new SemanticProjectRuleController(rules, this.deps);
		this.compiledSignature = signature;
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
		const read = this.readChangedFiles(
			input.changedFiles.filter((f) => !callerKeys.has(evidenceKey(f, absCwd))),
			effectiveCwd,
		);
		return {
			...input,
			cwd: effectiveCwd,
			fileContents: { ...read.contents, ...callerContents },
			missingFiles: [...new Set([...read.missingFiles, ...(input.missingFiles ?? [])])],
			truncatedFiles: [...new Set([...read.truncatedFiles, ...(input.truncatedFiles ?? [])])],
			scanFile: input.scanFile ?? ((filePath, test) => scanRuleFile(filePath, absCwd, test)),
		};
	}
	private readChangedFiles(
		changedFiles: readonly string[],
		effectiveCwd: string,
	): { contents: Record<string, string>; missingFiles: string[]; truncatedFiles: string[] } {
		const contents: Record<string, string> = {};
		const missingFiles: string[] = [];
		const truncatedFiles: string[] = [];
		const absCwd = resolve(effectiveCwd);
		for (const file of changedFiles) {
			const absolute = resolve(absCwd, file);
			const key = evidenceKey(file, absCwd);
			try {
				const slice = readFilePrefixSync(absolute, MAX_RULE_FILE_EVIDENCE_BYTES, "Project rule evidence");
				contents[key] = slice.content.toString("utf-8");
				if (slice.truncated) truncatedFiles.push(key);
			} catch (error) {
				missingFiles.push(key);
				if (!isEnoent(error))
					harnessLog.debug("project-rules", "project rule evidence unreadable", () => ({
						file: key,
						error: error instanceof Error ? error.message : String(error),
					}));
			}
		}
		return { contents, missingFiles, truncatedFiles };
	}
}
