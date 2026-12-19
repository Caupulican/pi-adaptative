/**
 * Coordinates Auto Learn run state and learner lifetime.
 * Prompt rendering and measured skill changes belong to the core learning owners.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "child_process";
import type { AgentSession } from "../../core/agent-session.ts";
import { PI_WORKER_READABLE_FILES_ENV } from "../../core/autonomy/worker-session-private-scope.ts";
import {
	AutoLearnAccounting,
	type AutoLearnAccountingOwner,
	withAutoLearnAccountingProtection,
} from "../../core/cost/auto-learn-accounting.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { UnverifiedModelSetting } from "../../core/language/text-en/auto-learn.ts";
import {
	describeHeldSkillComparison,
	exportHeldSkillComparison,
	reofferHeldSkillComparison,
} from "../../core/learning/auto-learn-comparison-export.ts";
import { AutoLearnHandoffStore } from "../../core/learning/auto-learn-handoff-store.ts";
import { autoLearnAuthorityFromSettings, renderAutoLearnPrompt } from "../../core/learning/auto-learn-prompt.ts";
import {
	AUTO_LEARN_LEARNER_TOOLS,
	type AutoLearnHandoffRecord,
	extractAutoLearnProposalBlock,
	formatAutoLearnHandoffNote,
	MAX_AUTO_LEARN_BLOCK_BYTES,
	MAX_AUTO_LEARN_OUTPUT_TAIL_BYTES,
	parseAutoLearnProposals,
} from "../../core/learning/auto-learn-proposals.ts";
import { reofferAutoLearnProposals } from "../../core/learning/auto-learn-reoffer.ts";
import { getAutoLearnPreset, readAutoLearnPolicy } from "../../core/learning/auto-learn-settings.ts";
import {
	type AutoLearnSkillBaselines,
	type AutoLearnSkillContext,
	activeAutoLearnSkillContext,
	bindAutoLearnSkillBaselines,
	captureAutoLearnSkillHistory,
} from "../../core/learning/auto-learn-skill-evidence.ts";
import { LessonCandidateStore, ownerLessonAnchors } from "../../core/proof/lesson-candidates.ts";
import type { AutoLearnSettings, AutonomyMode, SettingsScope } from "../../core/settings/settings-schema.ts";
import { stateFile } from "../../core/storage/agent-paths.ts";
import { getAgentDir } from "../../core/storage/runtime-config.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../../core/util/atomic-file.ts";
import { readFileTailSync, sameFileVersion } from "../../core/util/bounded-file.ts";
import { getInFlightWorkUnits, getPendingReloadBlockers } from "../../core/util/reload-blockers.ts";
import { describeInFlightWorkUnit } from "../../core/util/runtime-generation-admission.ts";
import { isRecordObject } from "../../core/util/value-guards.ts";
import { isWorkerSession, PI_SESSION_ROLE_ENV } from "../../kernel/boundary-ports.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { isProcessAlive } from "../../kernel/process-liveness.ts";
import { isPositiveSafePid } from "../../kernel/reliability/process-tree.ts";
import { isAutoLearnSessionId, readSessionHeaderResult } from "../../kernel/session/session-manager.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { theme } from "../../presentation/theme-model.ts";
import { getProcessWorkRun } from "../../utils/work-directory.ts";
import type { LiveSessionServices } from "./live-session.ts";
import { unverifiedModelWarning } from "./unverified-model-warning.ts";

const AUTO_LEARN_RESERVATION_MS = 2 * 60 * 1000;
const AUTO_LEARN_HANDOFF_DIR = "handoffs";
export const AUTO_LEARN_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** How an unreadable proposal block reads on screen; the raw reason goes to the harness log. */
const AUTO_LEARN_PARSE_FAILURE_TEXT: Partial<Record<string, string>> = {
	no_block: "the result has no proposal block",
	block_too_large: "the proposal block is too large",
	invalid_json: "the proposal block is malformed",
	invalid_envelope: "the proposal block has the wrong shape",
};

export interface AutoLearnHistoryPruneResult {
	promptFiles: number;
	logFiles: number;
	sessionFiles: number;
	errors: number;
}

export interface AutoLearnHistoryPruneOptions {
	dataDir: string;
	accountingDir: string;
	now?: number;
	retentionMs?: number;
	activeRunIds?: Iterable<string | undefined>;
	activeSessionIds?: Iterable<string | undefined>;
}

type AutoLearnHistoryPruneCounter = Exclude<keyof AutoLearnHistoryPruneResult, "errors">;

function sanitizeAutoLearnPathPart(input: string | undefined, fallback: string): string {
	const cleaned = (input || fallback)
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
	return cleaned || fallback;
}

export function pruneAutoLearnConversationHistory(options: AutoLearnHistoryPruneOptions): AutoLearnHistoryPruneResult {
	const result: AutoLearnHistoryPruneResult = { promptFiles: 0, logFiles: 0, sessionFiles: 0, errors: 0 };
	const dataDir = path.resolve(options.dataDir);
	const now = options.now ?? Date.now();
	const retentionMs = options.retentionMs ?? AUTO_LEARN_HISTORY_RETENTION_MS;
	if (retentionMs <= 0 || !fs.existsSync(dataDir)) return result;
	const activeRunIds = new Set(options.activeRunIds);
	const activeSessionIds = new Set(options.activeSessionIds);

	function pruneFile(filePath: string, name: string): void {
		let counter: AutoLearnHistoryPruneCounter;
		if (name.endsWith(".jsonl")) {
			const segments = path.relative(dataDir, filePath).split(path.sep);
			const sessionsAt = segments.indexOf("sessions");
			if (sessionsAt >= 0 && activeRunIds.has(segments[sessionsAt + 1])) return;
			counter = "sessionFiles";
		} else {
			const suffix = name.endsWith(".prompt.md") ? ".prompt.md" : name.endsWith(".log") ? ".log" : undefined;
			if (!suffix) return;
			const runId = name.slice(0, -suffix.length);
			if (!runId || activeRunIds.has(runId)) return;
			counter = suffix === ".log" ? "logFiles" : "promptFiles";
		}
		const stats = fs.lstatSync(filePath);
		if (!stats.isFile() || !(now - stats.mtimeMs > retentionMs)) return;
		if (counter === "sessionFiles") {
			// A filename cannot establish ownership when the session header is unavailable.
			const header = readSessionHeaderResult(filePath);
			if (!header.ok) {
				result.errors++;
				return;
			}
			if (!isAutoLearnSessionId(header.header.id) || activeSessionIds.has(header.header.id)) return;
			if (!sameFileVersion(stats, fs.lstatSync(filePath))) {
				result.errors++;
				return;
			}
		}
		fs.rmSync(filePath, { force: true });
		result[counter]++;
	}

	try {
		withAutoLearnAccountingProtection(options.accountingDir, (protectedRuns) => {
			for (const runId of protectedRuns) activeRunIds.add(runId);
			const pending = [dataDir];
			while (pending.length) {
				const directory = pending.pop()!;
				let entries: fs.Dirent[];
				try {
					entries = fs.readdirSync(directory, { withFileTypes: true });
				} catch {
					result.errors++;
					continue;
				}
				for (const entry of entries) {
					const file = path.join(directory, entry.name);
					if (entry.isDirectory()) pending.push(file);
					else if (entry.isFile()) {
						try {
							pruneFile(file, entry.name);
						} catch {
							result.errors++;
						}
					}
				}
			}
		});
	} catch {
		// Contention or unreadable obligations cannot authorize deletion or break foreground input.
		result.errors++;
	}
	return result;
}

export interface AutoLearnRunRecord {
	tenant: string;
	pid?: number;
	model: string;
	reason: string;
	startedAt: number;
	expiresAt: number;
	cwd: string;
	logPath: string;
	sessionDir?: string;
	sessionId?: string;
	promptPath?: string;
	kind?: "auto" | "reflection";
	autonomyMode?: AutonomyMode;
	authority?: string;
	status?: "reserved" | "running";
}

type AutoLearnRuns = Record<string, AutoLearnRunRecord>;

interface AutoLearnOwner {
	skillBaselines?: AutoLearnSkillBaselines;
	session: AgentSession;
	sessionId: string;
	sessionFile: string | undefined;
}

export interface AutoLearnSpawnTarget {
	command: string;
	argsPrefix: string[];
}

export interface AutoLearnSpawnArgsOptions {
	name: string;
	modelPattern: string;
	thinkingLevel?: string;
	sessionDir: string;
	sessionId: string;
	promptPath: string;
}

export function buildAutoLearnSpawnArgs(
	spawnTarget: AutoLearnSpawnTarget,
	options: AutoLearnSpawnArgsOptions,
): string[] {
	return [
		...spawnTarget.argsPrefix,
		"--print",
		"--name",
		options.name,
		"--model",
		options.modelPattern,
		...(options.thinkingLevel ? ["--thinking", options.thinkingLevel] : []),
		// The learner only reads evidence and returns proposals; main applies them. Without an
		// allowlist the worker role would still hand it write, edit and bash inside its path envelope.
		"--tools",
		AUTO_LEARN_LEARNER_TOOLS.join(","),
		"--session-dir",
		options.sessionDir,
		"--session-id",
		options.sessionId,
		`@${options.promptPath}`,
	];
}

export function findAutoLearnSpawnNullByteInput(command: string, args: readonly string[]): string | undefined {
	if (command.includes("\0")) return "command";
	const argIndex = args.findIndex((arg) => arg.includes("\0"));
	return argIndex === -1 ? undefined : `args[${argIndex}]`;
}

export interface AutoLearnControllerUi {
	showStatus(message: string): void;
	readonly footerDataProvider: { setExtensionStatus(key: string, text: string | undefined): void };
	invalidateFooter(): void;
	requestRender(): void;
}

export interface AutoLearnControllerDeps extends LiveSessionServices {
	isActive(): boolean;
	resolveSelfModificationSource(settings: { sourcePath?: string; sourcePaths?: string[] }): string | undefined;
	ui: AutoLearnControllerUi;
}

export class AutoLearnController {
	private readonly deps: AutoLearnControllerDeps;
	private readonly handoffs = new AutoLearnHandoffStore(AUTO_LEARN_HISTORY_RETENTION_MS);
	private accounting: AutoLearnAccounting | undefined;
	private accountingRecoveryScheduled = false;
	private accountingRecoveryRequested = false;

	constructor(deps: AutoLearnControllerDeps) {
		this.deps = deps;
	}

	getAutoLearnDataDir(): string {
		return getProcessWorkRun(getAgentDir(), "learning", "auto-learn", "state").path;
	}

	private getAccounting(): AutoLearnAccounting {
		const workRun = getProcessWorkRun(getAgentDir(), "learning", "auto-learn", "state");
		this.accounting ??= new AutoLearnAccounting(
			stateFile(getAgentDir(), "learning", "auto-learn-accounting"),
			workRun,
			(message) => this.deps.ui.showStatus(message),
			(origin) =>
				this.handoffs.hasPublished(
					path.join(workRun.path, "tenants", origin.tenant, AUTO_LEARN_HANDOFF_DIR),
					origin,
				),
		);
		return this.accounting;
	}

	private accountingOwner(owner: AutoLearnOwner): AutoLearnAccountingOwner {
		return {
			sessionId: owner.sessionId,
			sessionFile: owner.sessionFile,
			isCurrent: () =>
				this.deps.isActive() &&
				this.deps.getSession() === owner.session &&
				owner.session.sessionId === owner.sessionId &&
				owner.session.sessionFile === owner.sessionFile &&
				owner.session.spawnedUsageReceipts.isCurrent(),
			deliver: (usage, options) => owner.session.spawnedUsageReceipts.deliver(usage, options),
		};
	}

	private scheduleAccountingRecovery(): void {
		if (!this.deps.isActive()) return;
		this.accountingRecoveryRequested = true;
		if (this.accountingRecoveryScheduled) return;
		this.accountingRecoveryScheduled = true;
		queueMicrotask(async () => {
			try {
				while (this.accountingRecoveryRequested && this.deps.isActive()) {
					this.accountingRecoveryRequested = false;
					const session = this.deps.getSession();
					await this.getAccounting().recover(
						this.accountingOwner({ session, sessionId: session.sessionId, sessionFile: session.sessionFile }),
					);
				}
			} catch (error) {
				harnessLog.debug("ui", "auto-learn accounting recovery failed", { error: String(error) });
				if (this.deps.isActive()) this.deps.ui.showStatus(interfaceText().autoLearn.usageRecordsLost);
			} finally {
				this.accountingRecoveryScheduled = false;
			}
		});
	}

	private cancelPreparedAccounting(runId: string, logPath: string): void {
		try {
			this.getAccounting().cancelBeforeSpawn(runId);
		} catch (error) {
			this.appendAutoLearnLog(logPath, `Auto Learn pre-spawn accounting cleanup remains pending: ${String(error)}`);
		}
	}

	/** Only a missing ledger starts empty. Never prune history against a damaged reservation list. */
	private withAutoLearnRuns<T>(action: (runs: AutoLearnRuns, now: number) => T): T {
		const dataDir = this.getAutoLearnDataDir();
		const file = path.join(dataDir, "state.json");
		return withFileLockSync(
			file,
			() => {
				let state: unknown = {};
				try {
					state = JSON.parse(fs.readFileSync(file, "utf-8"));
				} catch (error) {
					if (!isMissingFileError(error)) throw error;
				}
				if (!isRecordObject(state) || (state.runs !== undefined && !isRecordObject(state.runs)))
					throw new Error("Invalid Auto Learn ledger");
				const runs = (state.runs ?? {}) as AutoLearnRuns;
				const now = Date.now();
				for (const [id, run] of Object.entries(runs)) {
					if (
						!isRecordObject(run) ||
						typeof run.tenant !== "string" ||
						!Number.isFinite(run.expiresAt) ||
						(run.pid !== undefined && !isPositiveSafePid(run.pid)) ||
						(run.status !== "reserved" && run.pid === undefined)
					)
						throw new Error("Invalid Auto Learn reservation");
					if (run.expiresAt <= now || (run.pid !== undefined && !isProcessAlive(run.pid))) delete runs[id];
				}
				const { errors } = pruneAutoLearnConversationHistory({
					dataDir,
					accountingDir: this.getAccounting().directory,
					now,
					activeRunIds: Object.keys(runs),
					activeSessionIds: Object.values(runs).map((run) => run.sessionId),
				});
				if (errors) harnessLog.debug("ui", "auto-learn history cleanup was incomplete", { errors });
				const result = action(runs, now);
				writeFileAtomicSync(file, `${JSON.stringify({ ...state, runs }, null, 2)}\n`, { mode: 0o600 });
				return result;
			},
			{ realpath: false, stale: 30_000, retries: 19, minRetryDelayMs: 25, maxRetryDelayMs: 25 },
		);
	}

	private appendAutoLearnLog(logPath: string, message: string): void {
		try {
			fs.appendFileSync(logPath, `${message}\n`, "utf-8");
		} catch {
			// Logging must never turn a background learner startup failure into an interactive crash.
		}
	}

	applyAutonomyMode(mode: AutonomyMode, scope: SettingsScope = "global"): void {
		const settings = this.deps.getSettingsManager();
		const layer = scope === "project" ? settings.getProjectSettings() : settings.getGlobalSettings();
		const model =
			scope === "project"
				? settings.getAutoLearnSettings().model
				: (layer.autoLearn?.model ?? layer.modelRouter?.learningModel);
		settings.setAutonomySettings({ ...layer.autonomy, mode }, scope);
		settings.setAutoLearnSettings(getAutoLearnPreset(mode, { model }), scope);
		this.updateAutoLearnFooter();
	}

	getEffectiveAutoLearnSettings(): Required<AutoLearnSettings> {
		return readAutoLearnPolicy(this.deps.getSettingsManager()).autoLearn;
	}

	private getAutoLearnTenantKey(): string {
		return `${this.deps.getSessionManager().getCwd()}::${this.deps.getSession().sessionId}`;
	}

	private cwdHash(): string {
		return sha256Hex(this.deps.getSessionManager().getCwd()).slice(0, 8);
	}

	private getAutoLearnTenantId(): string {
		const sessionPart = sanitizeAutoLearnPathPart(this.deps.getSession().sessionId, "session");
		return `${sessionPart}-${this.cwdHash()}`;
	}

	private getAutoLearnTenantDataDir(): string {
		return path.join(this.getAutoLearnDataDir(), "tenants", this.getAutoLearnTenantId());
	}

	private comparisonContext() {
		return {
			handoffs: this.handoffs,
			tenantsDirectory: path.join(this.getAutoLearnDataDir(), "tenants"),
			cwdHash: this.cwdHash(),
			session: this.deps.getSession(),
			cwd: this.deps.getSessionManager().getCwd(),
			sourceCheckout: this.deps.resolveSelfModificationSource(
				this.deps.getSettingsManager().getSelfModificationSettings(),
			),
			isActive: () => this.deps.isActive(),
		};
	}
	exportSkillComparison(runId: string, index: number): string {
		return exportHeldSkillComparison(this.comparisonContext(), runId, index);
	}
	describeSkillComparison(runId: string, index: number): string {
		return describeHeldSkillComparison(this.comparisonContext(), runId, index);
	}
	reofferSkillComparison(runId: string, index: number, studyId?: string): Promise<string> {
		return reofferHeldSkillComparison(this.comparisonContext(), runId, index, studyId);
	}

	/** Both status views project the same tenant and one pruned snapshot. */
	getRunStatus(settings: Required<AutoLearnSettings>) {
		const tenant = this.getAutoLearnTenantKey();
		const all = this.withAutoLearnRuns((runs) => Object.entries(runs));
		const runs = all.filter(([, run]) => run.tenant === tenant);
		const words = interfaceText().autoLearn;
		const launch = this.manualLaunchTarget(settings);
		const reason = "reason" in launch ? launch.reason : this.concurrencyBlock(runs.length, settings);
		const summary = [
			words.reflection(this.deps.getSession().automaticReflectionEnabled, settings.complexTaskToolCalls),
			words.manualRun(reason ?? words.ready),
			words.runningLearners(runs.length, settings.maxConcurrentLearners),
			words.otherProjects(all.length - runs.length),
			words.historyRetention,
			words.artifactFolder(this.getAutoLearnTenantDataDir()),
		].join("\n");
		return { runs, summary };
	}

	private concurrencyBlock(count: number, settings: Required<AutoLearnSettings>): string | undefined {
		if (count >= settings.maxConcurrentLearners)
			return interfaceText().autoLearn.atCapacity(count, settings.maxConcurrentLearners);
		return undefined;
	}

	private manualLaunchTarget(settings: Required<AutoLearnSettings>) {
		const current = this.deps.getSession().model;
		const modelPattern =
			settings.model === "active" ? current && `${current.provider}/${current.id}` : settings.model;
		if (!modelPattern) return { reason: interfaceText().autoLearn.noActiveModel };
		const spawnTarget = this.getAutoLearnSpawnTarget();
		if (!spawnTarget) return { reason: interfaceText().autoLearn.cliPathMissing };
		return { modelPattern, spawnTarget };
	}

	private getAutoLearnSpawnTarget(): AutoLearnSpawnTarget | undefined {
		const overridePath = process.env.PI_AUTO_LEARN_CLI_PATH?.trim();
		if (overridePath) {
			return { command: overridePath, argsPrefix: [] };
		}

		const execBase = path.basename(process.execPath).toLowerCase();
		const isScriptRuntime =
			execBase === "node" || execBase === "node.exe" || execBase === "bun" || execBase === "bun.exe";
		if (!isScriptRuntime) {
			return { command: process.execPath, argsPrefix: [] };
		}

		const cliPath = process.argv[1];
		if (!cliPath || cliPath.startsWith("-")) {
			return undefined;
		}
		return { command: process.execPath, argsPrefix: [cliPath] };
	}

	/** The warning for a model value no configured model matches; `setting` names the field it was typed into. */
	validateAutoLearnModelValue(value: string | undefined, setting?: UnverifiedModelSetting): string | undefined {
		return unverifiedModelWarning(value, this.deps.getModelRegistry().getAvailable(), setting);
	}

	private skillContext(): AutoLearnSkillContext | undefined {
		return activeAutoLearnSkillContext(
			getAgentDir(),
			this.deps.getSessionManager().getCwd(),
			this.deps.getSession().model,
			this.deps.getSession().thinkingLevel,
		);
	}

	private reserveAutoLearnRun(params: {
		settings: Required<AutoLearnSettings>;
		runId: string;
		modelPattern: string;
		logPath: string;
		sessionDir: string;
		sessionId: string;
		promptPath: string;
	}): string | undefined {
		return this.withAutoLearnRuns((runs, now) => {
			const tenant = this.getAutoLearnTenantKey();
			const running = Object.values(runs).filter((run) => run.tenant === tenant).length;
			const reason = this.concurrencyBlock(running, params.settings);
			if (reason) return reason;
			const autonomyMode = this.deps.getSettingsManager().getAutonomySettings().mode;
			runs[params.runId] = {
				tenant,
				model: params.modelPattern,
				reason: "manual",
				startedAt: now,
				expiresAt: now + AUTO_LEARN_RESERVATION_MS,
				cwd: this.deps.getSessionManager().getCwd(),
				logPath: params.logPath,
				sessionDir: params.sessionDir,
				sessionId: params.sessionId,
				promptPath: params.promptPath,
				kind: "auto",
				autonomyMode,
				authority:
					autonomyMode === "full"
						? "read-only-proposals (main applies under full autonomy)"
						: "read-only-proposals (main proposal-gated)",
				status: "reserved",
			};
			return undefined;
		});
	}

	private releaseAutoLearnReservation(runId: string): void {
		this.withAutoLearnRuns((runs) => {
			delete runs[runId];
		});
	}

	/** Last bytes of the learner's captured output; the proposal block is the final thing it prints. */
	private readAutoLearnOutputTail(logPath: string): string {
		try {
			return readFileTailSync(logPath, MAX_AUTO_LEARN_OUTPUT_TAIL_BYTES, "Auto Learn output").content.toString(
				"utf8",
			);
		} catch {
			return "";
		}
	}

	/**
	 * Terminal handling for one learner. The learner is read-only, so its output is a claim: it is
	 * applied here only when the child exited cleanly, reported PASS, still belongs to the launching
	 * session, and each entry passes the main session's own eligibility. Every other outcome is
	 * recorded as a finding with its cause; none is reported as success.
	 */
	private async settleAutoLearnRun(
		run: {
			runId: string;
			owner: AutoLearnOwner;
			childSessionId: string;
			sessionDir: string;
			logPath: string;
			handoffDir: string;
		},
		exit: { code: number | null; signal: NodeJS.Signals | null },
	): Promise<void> {
		const record: AutoLearnHandoffRecord = {
			skillBaselines: run.owner.skillBaselines,
			version: 1,
			runId: run.runId,
			sessionId: run.owner.sessionId,
			childSessionId: run.childSessionId,
			kind: "auto",
			status: "child_failed",
			exit: { code: exit.code, signal: exit.signal },
			entries: [],
			forwarded: [],
			completedAt: new Date().toISOString(),
		};
		// The owner's wording of the detail, where the stored detail is not fit for the screen; the stored record is unchanged.
		let shownDetail: string | undefined;
		const output = exit.code === 0 ? this.readAutoLearnOutputTail(run.logPath) : "";
		if (exit.code !== 0) {
			record.detail = "learner did not exit cleanly; its output was not applied";
		} else {
			const parsed = parseAutoLearnProposals(output);
			const rawBlock = extractAutoLearnProposalBlock(output);
			const retainRaw = (whole = false) => {
				if (rawBlock)
					record.unappliedProposals = whole ? rawBlock : rawBlock.slice(0, MAX_AUTO_LEARN_BLOCK_BYTES / 4);
			};
			if (!parsed.ok) {
				record.status = "unparseable";
				record.detail = `${parsed.reason}: ${parsed.detail}`;
				harnessLog.debug("ui", "an auto-learn result did not parse", { runId: run.runId, reason: parsed.reason });
				shownDetail = AUTO_LEARN_PARSE_FAILURE_TEXT[parsed.reason] ?? "the result could not be read";
				retainRaw();
			} else {
				const { set } = parsed;
				if (run.owner.skillBaselines) bindAutoLearnSkillBaselines(set, run.owner.skillBaselines);
				record.verdict = set.verdict;
				record.rationale = set.rationale;
				record.forwarded = set.forwarded;
				if (set.verdict !== "PASS") {
					record.status = "learner_not_pass";
					record.detail = `learner reported ${set.verdict}; its proposals were not applied`;
					retainRaw();
				} else if (
					this.deps.getSession() !== run.owner.session ||
					run.owner.session.sessionId !== run.owner.sessionId
				) {
					record.status = "parent_session_changed";
					record.detail = `launching session ${run.owner.sessionId} is no longer the active session; proposals were not applied and are retained for the next main session's startup`;
					harnessLog.debug("ui", "an auto-learn run's launching session is no longer active", {
						runId: run.runId,
						sessionId: run.owner.sessionId,
					});
					shownDetail = "proposals were not applied and are kept for the next main session's startup";
					// The whole validated block: a later session re-offers it (auto-learn-reoffer.ts).
					retainRaw(true);
				} else {
					try {
						record.entries = await run.owner.session.applyAutoLearnProposals(set, run.runId);
						record.status = "reported";
					} catch (error: unknown) {
						record.status = "apply_failed";
						record.detail = `applying proposals failed: ${error instanceof Error ? error.message : String(error)}`;
						retainRaw();
					}
				}
			}
		}
		record.completedAt = new Date().toISOString();
		const publication = this.handoffs.publish(run.handoffDir, record);
		const persisted = publication.status === "persisted";
		if (persisted) {
			try {
				this.getAccounting().handoffPersisted(run.runId);
			} catch (error) {
				this.appendAutoLearnLog(
					run.logPath,
					`Auto Learn accounting handoff acknowledgement failed: ${String(error)}`,
				);
			}
		}
		this.getAccounting().deliver(run.runId, this.accountingOwner(run.owner));
		if (publication.status === "held" || publication.status === "conflict")
			this.appendAutoLearnLog(run.logPath, `Auto Learn handoff not persisted: ${publication.reason}`);

		if (run.owner.session.sessionId === run.owner.sessionId)
			await this.sendHandoffNotice(run.owner.session, record, persisted ? run.handoffDir : undefined, () =>
				this.appendAutoLearnLog(run.logPath, "Auto Learn notice delivered; receipt cleanup remains pending."),
			);
		const applied = record.entries.filter((entry) => entry.outcome === "applied").length;
		const open = record.entries.length - applied;
		harnessLog.debug("ui", "an auto-learn run settled", { runId: run.runId, status: record.status });
		const detailText = shownDetail ?? record.detail;
		const words = interfaceText().autoLearn;
		this.deps.ui.showStatus(words.settled(words.outcome[record.status], detailText, applied, open, persisted));
		this.updateAutoLearnFooter();
	}

	private sendHandoffNotice(
		session: AgentSession,
		record: AutoLearnHandoffRecord,
		directory: string | undefined,
		onCleanupPending: () => void,
	): Promise<void> {
		const { runId } = record;
		return session
			.sendCustomMessage(
				{
					customType: "auto_learn_handoff",
					content: formatAutoLearnHandoffNote(record),
					display: false,
					details: { runId },
				},
				{ deliverAs: "nextTurn" },
			)
			.then(() => {
				if (directory === undefined) return;
				this.getAccounting().handoffPersisted(runId);
				if (!this.handoffs.acknowledge(directory, record)) onCleanupPending();
			})
			.catch(() => {
				// A failed delivery or accounting retry leaves the saved notice available for recovery.
			});
	}

	/**
	 * Startup re-offer of proposals a previous learner run could not apply because its launching session
	 * had changed. Applies them under the same eligibility as a fresh run, announces each finalized record
	 * like a settled run, and never offers a record twice (see `auto-learn-reoffer.ts`).
	 */
	async reofferUnappliedProposals(): Promise<void> {
		// Proposals belong to a main session: a worker (zero-footprint, read-only stores) never claims them.
		if (isWorkerSession()) return;
		this.scheduleAccountingRecovery();
		const session = this.deps.getSession();
		const sessionId = session.sessionId;
		const isCurrent = () => this.deps.getSession() === session && session.sessionId === sessionId;
		const settings = this.getEffectiveAutoLearnSettings();
		const result = await reofferAutoLearnProposals({
			tenantsDir: path.join(this.getAutoLearnDataDir(), "tenants"),
			handoffDirName: AUTO_LEARN_HANDOFF_DIR,
			cwdHash: this.cwdHash(),
			sessionId,
			isCurrent,
			eligible: settings.enabled,
			// Age is advisory: pending claims and notice obligations remain protected from cleanup.
			retentionWarningAfterMs: AUTO_LEARN_HISTORY_RETENTION_MS - 24 * 60 * 60 * 1000,
			applyProposals: (set, runId) => session.applyAutoLearnProposals(set, runId),
			handoffs: this.handoffs,
		});
		// Receipts stay on disk for their owner; never enqueue old-project work into a replacement session.
		if (!isCurrent()) return;
		if (result.unresolved.length > 0) {
			harnessLog.debug("ui", "auto-learn saved results need attention", { issues: result.unresolved });
			this.deps.ui.showStatus(interfaceText().autoLearn.needsAttention(result.unresolved.length));
		}
		for (const { directory, record } of result.finalized) {
			if (!isCurrent()) break;
			try {
				this.getAccounting().handoffPersisted(record.runId);
			} catch (error) {
				harnessLog.debug("ui", "auto-learn usage record acknowledgement failed", {
					runId: record.runId,
					error: String(error),
				});
				this.deps.ui.showStatus(interfaceText().autoLearn.reofferUnconfirmed);
			}
			const applied = record.entries.filter((entry) => entry.outcome === "applied").length;
			await this.sendHandoffNotice(session, record, directory, () => {
				harnessLog.debug("ui", "auto-learn notice delivered; receipt cleanup pending", { runId: record.runId });
				this.deps.ui.showStatus(interfaceText().autoLearn.noticePending);
			});
			harnessLog.debug("ui", "an auto-learn run was re-offered", {
				runId: record.runId,
				status: record.status,
				detail: record.detail,
			});
			const words = interfaceText().autoLearn;
			this.deps.ui.showStatus(
				words.reoffered(words.outcome[record.status], applied, record.entries.length - applied),
			);
		}
		if (result.deferred > 0) {
			this.deps.ui.showStatus(interfaceText().autoLearn.deferred(result.deferred, result.deferredNearRetention));
		}
		this.scheduleAccountingRecovery();
	}

	launchManualAutoLearn(): string {
		const settings = this.getEffectiveAutoLearnSettings();
		const target = this.manualLaunchTarget(settings);
		if (target.reason !== undefined) return interfaceText().autoLearn.notStarted(target.reason);
		const { modelPattern, spawnTarget } = target;
		const dir = this.getAutoLearnTenantDataDir();
		fs.mkdirSync(dir, { recursive: true });
		const runId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
		const logPath = path.join(dir, `${runId}.log`);
		const promptPath = path.join(dir, `${runId}.prompt.md`);
		const sessionDir = path.join(dir, "sessions", runId);
		const sessionId = `auto-learn-auto-${this.getAutoLearnTenantId()}-${runId}`;
		fs.mkdirSync(sessionDir, { recursive: true });
		const sourceSessionFile = this.deps.getSessionManager().getSessionFile();
		const session = this.deps.getSession();
		const skillContext = this.skillContext();
		const { baselines, history } = captureAutoLearnSkillHistory(
			skillContext,
			session.skillVault,
			this.handoffs,
			path.join(dir, AUTO_LEARN_HANDOFF_DIR),
			session.sessionId,
		);
		const owner: AutoLearnOwner = {
			session,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			skillBaselines: baselines,
		};
		const authority = autoLearnAuthorityFromSettings(
			this.deps.getSettingsManager(),
			this.deps.resolveSelfModificationSource,
		);
		let ownerCorrectionIndex = "";
		if (sourceSessionFile && sourceSessionFile === owner.sessionFile) {
			try {
				ownerCorrectionIndex = ownerLessonAnchors(new LessonCandidateStore(getAgentDir()), owner.sessionId);
			} catch (error) {
				harnessLog.debug("proof", "owner correction index unavailable", {
					error: error instanceof Error ? error.name : "unknown",
				});
			}
		}
		const prompt = renderAutoLearnPrompt(authority, settings, {
			sourceSessionFile,
			skillHistory: history,
			ownerCorrectionIndex,
		});
		const args = buildAutoLearnSpawnArgs(spawnTarget, {
			name: `Auto Learn ${runId}`,
			modelPattern,
			thinkingLevel: settings.thinkingLevel,
			sessionDir,
			sessionId,
			promptPath,
		});
		const invalidSpawnInput = findAutoLearnSpawnNullByteInput(spawnTarget.command, args);
		if (invalidSpawnInput) {
			const message = interfaceText().autoLearn.nullByte(invalidSpawnInput);
			this.appendAutoLearnLog(logPath, message);
			this.updateAutoLearnFooter();
			return `${message} Log: ${logPath}`;
		}

		const blocked = this.reserveAutoLearnRun({
			settings,
			runId,
			modelPattern,
			logPath,
			sessionDir,
			sessionId,
			promptPath,
		});
		if (blocked) return interfaceText().autoLearn.notStarted(blocked);

		try {
			fs.writeFileSync(promptPath, prompt, "utf-8");
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			this.releaseAutoLearnReservation(runId);
			this.appendAutoLearnLog(logPath, `Auto Learn failed to write prompt file: ${message}`);
			this.updateAutoLearnFooter();
			return interfaceText().autoLearn.promptWriteFailed(message, logPath);
		}

		let child: ReturnType<typeof spawn> | undefined;
		let outFd: number | undefined;
		try {
			this.getAccounting().register({
				runId,
				tenant: path.basename(dir),
				parentSessionId: owner.sessionId,
				parentSessionFile: owner.sessionFile,
				childSessionId: sessionId,
			});
		} catch (error) {
			this.releaseAutoLearnReservation(runId);
			return interfaceText().autoLearn.accountingUnavailable(String(error));
		}
		try {
			outFd = fs.openSync(logPath, "a");
			child = spawn(spawnTarget.command, args, {
				cwd: this.deps.getSessionManager().getCwd(),
				detached: true,
				stdio: ["ignore", outFd, outFd],
				env: {
					...process.env,
					PI_AUTO_LEARN_CHILD: "1",
					[PI_SESSION_ROLE_ENV]: "worker",
					...(sourceSessionFile ? { PI_AUTO_LEARN_SOURCE_SESSION_FILE: sourceSessionFile } : {}),
					// The learner studies this transcript through its read tools: an explicit read grant for exactly
					// that file, because the sessions root is otherwise a private path for every worker.
					...(sourceSessionFile ? { [PI_WORKER_READABLE_FILES_ENV]: JSON.stringify([sourceSessionFile]) } : {}),
				},
			});
			child.once("error", (error) => {
				const message = error instanceof Error ? error.message : String(error);
				this.appendAutoLearnLog(logPath, `Auto Learn failed to start: ${message}`);
			});
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			this.cancelPreparedAccounting(runId, logPath);
			this.releaseAutoLearnReservation(runId);
			this.appendAutoLearnLog(logPath, `Auto Learn failed to start: ${message}`);
			this.updateAutoLearnFooter();
			return interfaceText().autoLearn.spawnFailedWithMessage(message, logPath);
		} finally {
			if (outFd !== undefined) {
				try {
					fs.closeSync(outFd);
				} catch {
					// The child has already been spawned or startup has already failed; ignore close errors here.
				}
			}
		}
		if (!child || !isPositiveSafePid(child.pid)) {
			this.cancelPreparedAccounting(runId, logPath);
			this.releaseAutoLearnReservation(runId);
			this.updateAutoLearnFooter();
			return interfaceText().autoLearn.spawnFailed(logPath);
		}
		const childPid = child.pid;
		// The exit event is the terminal signal: it settles every run, successful or not, by reading
		// the learner's returned proposals, applying them in this (main) session, persisting a bounded
		// handoff and notifying the session. Nothing polls the learner's output to detect completion.
		child.once("exit", (code, signal) => {
			try {
				this.getAccounting().terminal(runId, childPid, code);
			} catch (error) {
				this.appendAutoLearnLog(logPath, `Auto Learn terminal accounting remains pending: ${String(error)}`);
			}
			void this.settleAutoLearnRun(
				{
					runId,
					owner,
					childSessionId: sessionId,
					sessionDir,
					logPath,
					handoffDir: path.join(dir, AUTO_LEARN_HANDOFF_DIR),
				},
				{ code, signal },
			).catch((error: unknown) => {
				this.appendAutoLearnLog(
					logPath,
					`Auto Learn handoff failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		});
		child.unref();
		try {
			this.getAccounting().started(runId, childPid);
		} catch (error) {
			this.appendAutoLearnLog(logPath, `Auto Learn launch accounting remains pending: ${String(error)}`);
		}
		this.withAutoLearnRuns((runs, now) => {
			const run = runs[runId];
			if (!run) return;
			run.pid = childPid;
			run.expiresAt = now + settings.leaseMinutes * 60_000;
			run.status = "running";
		});

		this.updateAutoLearnFooter();
		return interfaceText().autoLearn.started(logPath);
	}

	onAgentEnd(interactive: boolean): void {
		this.scheduleAccountingRecovery();
		if (interactive && !this.deps.getSession().automaticReflectionEnabled) this.updateAutoLearnFooter();
	}

	updateAutoLearnFooter(settings = this.getEffectiveAutoLearnSettings()): void {
		if (!settings.enabled) {
			this.deps.ui.footerDataProvider.setExtensionStatus("auto-learn", undefined);
			return;
		}
		const tenant = this.getAutoLearnTenantKey();
		let hasActiveRun = false;
		try {
			hasActiveRun = this.withAutoLearnRuns((runs) =>
				Object.values(runs).some((run) => run.tenant === tenant && run.pid !== undefined),
			);
		} catch (error) {
			harnessLog.warn("ui", "auto-learn run status unavailable", { error: String(error) });
		}
		this.deps.ui.footerDataProvider.setExtensionStatus(
			"auto-learn",
			hasActiveRun ? theme.fg("warning", interfaceText().autoLearn.learningBadge) : undefined,
		);
		this.deps.ui.invalidateFooter();
		this.deps.ui.requestRender();
	}

	formatAutoLearnStatus(): string {
		const settings = this.getEffectiveAutoLearnSettings();
		const { runs, summary } = this.getRunStatus(settings);
		const runLines = runs.length
			? runs
					.map(([id, run]) => {
						harnessLog.debug("ui", "auto-learn status lists a run", {
							runId: id,
							sessionId: run.sessionId,
							sessionDir: run.sessionDir,
							pid: run.pid,
							authority: run.authority,
						});
						const words = interfaceText().autoLearn;
						const kindText =
							run.kind === "reflection"
								? words.runKindReflection
								: run.reason === "manual"
									? words.runKindManual
									: words.runKindAutomatic;
						const statusText = run.status === "reserved" ? words.runStatusStarting : words.runStatusRunning;
						return words.runLine(kindText, run.model, statusText, run.logPath);
					})
					.join("\n")
			: interfaceText().autoLearn.noRuns;
		const reloadBlockers = getPendingReloadBlockers({
			ownPid: process.pid,
			ownSessionId: this.deps.getSessionManager().getSessionId(),
			ownSessionFile: this.deps.getSessionManager().getSessionFile(),
		});
		if (reloadBlockers.pending)
			harnessLog.debug("ui", "auto-learn status lists reload blockers", {
				descriptions: reloadBlockers.descriptions,
				reason: reloadBlockers.reason,
			});
		const reloadBlockerText = reloadBlockers.pending
			? interfaceText().autoLearn.reloadBlockerCount(reloadBlockers.blockers.length)
			: interfaceText().autoLearn.none;
		// In-process quiesce registry (background lanes, scout runs, isolated completions) — the
		// reload gate's OTHER source of blockers, distinct from the cross-process ones above.
		const inFlightWork = getInFlightWorkUnits(getAgentDir());
		if (inFlightWork.length)
			harnessLog.debug("ui", "auto-learn status lists in-flight work", {
				units: inFlightWork.map(describeInFlightWorkUnit),
			});
		const words = interfaceText().autoLearn;
		return `${words.title}\n${words.enabled(settings.enabled)}\n${words.model(settings.model)}\n${summary}\n${words.reloadBlockers(reloadBlockerText)}\n${words.inFlight(inFlightWork.length)}\n${words.runs}\n${runLines}`;
	}
}
