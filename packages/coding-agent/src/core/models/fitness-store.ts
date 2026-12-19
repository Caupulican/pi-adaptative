import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import { MAX_FITNESS_DIAGNOSTIC_CHARS, MAX_FITNESS_DIAGNOSTICS } from "../research/fitness-diagnostic-contract.ts";
import { type ModelFitnessReport, projectModelFitnessReport } from "../research/model-fitness.ts";
import { stateFile } from "../storage/agent-paths.ts";
import { isPlainRecord, isPositiveSafeInteger, isStringArray } from "../util/value-guards.ts";
import {
	foldKeyedByLargerSample,
	type HostFingerprint,
	HostStateStore,
	isHostFingerprint,
} from "./host-state-store.ts";

/**
 * Durable, HOST-KEYED storage for model fitness reports. Fitness is a property of a model ON a
 * host (tok/s and latency-driven failures do not travel between machines), so reports are keyed
 * by a hardware fingerprint: the same model can be "the heavy lifter" on one machine and
 * "waiting for better hardware" on another, and pi remembers both without confusing them —
 * including when settings/dotfiles are synced across machines.
 */

export interface StoredFitnessReport {
	model: string;
	report: ModelFitnessReport;
	at: string;
	host: HostFingerprint;
}

/** Exact lookup by the canonical provider/model ID written by calibration. */
export type FitnessReportLookup = (modelRef: string) => ModelFitnessReport | undefined;

function isLaneScore(value: unknown): boolean {
	return (
		isPlainRecord(value) &&
		Number.isFinite(value.succeeded) &&
		Number.isFinite(value.total) &&
		isStringArray(value.outcomes) &&
		(value.diagnostics === undefined ||
			(Array.isArray(value.diagnostics) &&
				value.diagnostics.length <= MAX_FITNESS_DIAGNOSTICS &&
				value.diagnostics.every(
					(diagnostic) =>
						isPlainRecord(diagnostic) &&
						isPositiveSafeInteger(diagnostic.trial) &&
						typeof diagnostic.outcome === "string" &&
						diagnostic.outcome.length <= MAX_FITNESS_DIAGNOSTIC_CHARS &&
						[diagnostic.stopReason, diagnostic.excerpt, diagnostic.detail].every(
							(item) =>
								item === undefined || (typeof item === "string" && item.length <= MAX_FITNESS_DIAGNOSTIC_CHARS),
						),
				))) &&
		Number.isFinite(value.meanMs) &&
		(value.tokensPerSecond === undefined || Number.isFinite(value.tokensPerSecond))
	);
}

/**
 * Validates the lanes the current `ModelFitnessReport` shape actually carries. A report written
 * before the retired route-judge lane was removed still carries an extra `judge` field on disk —
 * this validator neither requires nor rejects it, so old reports keep loading.
 */
function isFitnessReport(value: unknown): value is ModelFitnessReport {
	return (
		isPlainRecord(value) &&
		Number.isFinite(value.trials) &&
		(value.tokensPerSecond === undefined || Number.isFinite(value.tokensPerSecond)) &&
		isLaneScore(value.research) &&
		isLaneScore(value.worker) &&
		isLaneScore(value.search) &&
		isLaneScore(value.toolCall) &&
		isLaneScore(value.digest) &&
		(value.capacity === undefined ||
			(isPlainRecord(value.capacity) &&
				Number.isFinite(value.capacity.registeredContextWindow) &&
				isStringArray(value.capacity.outcomes) &&
				Number.isFinite(value.capacity.meanMs))) &&
		Number.isFinite(value.totalCostUsd)
	);
}

function parseFitnessHost(value: unknown, hostId: string): Record<string, StoredFitnessReport> | undefined {
	if (!isPlainRecord(value)) return undefined;
	const reports: Record<string, StoredFitnessReport> = {};
	for (const [model, candidate] of Object.entries(value)) {
		if (
			!isPlainRecord(candidate) ||
			candidate.model !== model ||
			typeof candidate.at !== "string" ||
			!isHostFingerprint(candidate.host) ||
			candidate.host.id !== hostId ||
			!isFitnessReport(candidate.report)
		)
			continue;
		reports[model] = {
			model,
			report: projectModelFitnessReport(candidate.report),
			at: candidate.at,
			host: candidate.host,
		};
	}
	return reports;
}

/**
 * Fold the reports stored under earlier host ids of this machine into one row. Per model the report
 * backed by more trials wins (the later one on a tie), so folding twice cannot count a trial twice.
 */
function foldLegacyFitnessHosts(
	legacy: readonly Record<string, StoredFitnessReport>[],
	host: HostFingerprint,
): { data: Record<string, StoredFitnessReport>; rows: number } {
	const data = foldKeyedByLargerSample(
		legacy,
		(entry) => entry.report.trials,
		(entry) => entry.at,
	);
	for (const [model, entry] of Object.entries(data)) data[model] = { ...entry, host };
	return { data, rows: Object.keys(data).length };
}

export class FitnessStore {
	private readonly storage: HostStateStore<Record<string, StoredFitnessReport>>;

	constructor(filePath: string, options?: { fingerprint?: () => HostFingerprint; readOnly?: boolean }) {
		this.storage = new HostStateStore({
			filePath,
			version: 1,
			fingerprint: options?.fingerprint,
			readOnly: options?.readOnly ?? isWorkerSession(),
			parseHost: parseFitnessHost,
			foldLegacyHosts: foldLegacyFitnessHosts,
		});
	}

	static forAgentDir(
		agentDir: string,
		options?: { fingerprint?: () => HostFingerprint; readOnly?: boolean },
	): FitnessStore {
		return new FitnessStore(stateFile(agentDir, "model-fitness.json"), options);
	}

	/** Persist the latest report for a model on the CURRENT host. Best-effort, returns the entry. */
	save(model: string, report: ModelFitnessReport, at?: string): StoredFitnessReport {
		return this.storage.mutateCurrentHost(
			() => ({}),
			(reports, host) => {
				const entry: StoredFitnessReport = {
					model,
					report: projectModelFitnessReport(report),
					at: at ?? new Date().toISOString(),
					host,
				};
				reports[model] = entry;
				return { result: entry, changed: true };
			},
		);
	}

	/** Drop a model's report for the CURRENT host (uninstall cleanup). No-op when absent. */
	remove(model: string): void {
		this.storage.mutateCurrentHost(
			() => ({}),
			(reports) => {
				if (!reports[model]) return { result: undefined, changed: false };
				delete reports[model];
				return { result: undefined, changed: true };
			},
		);
	}

	/** Reports for the current host (default) or an explicit host id. */
	getForHost(hostId?: string): StoredFitnessReport[] {
		return Object.values(this.storage.getHost(hostId) ?? {});
	}

	/** Read the current host once on first lookup. Create a new lookup for each decision. */
	createReportLookup(): FitnessReportLookup {
		let reports: Readonly<Record<string, StoredFitnessReport>> | undefined;
		return (modelRef) => {
			reports ??= this.storage.getHost() ?? {};
			return Object.hasOwn(reports, modelRef) ? reports[modelRef]?.report : undefined;
		};
	}

	/** Every stored report across all hosts (for cross-machine comparisons). */
	getAll(): StoredFitnessReport[] {
		return this.storage.getAllHosts().flatMap((reports) => Object.values(reports));
	}
}
