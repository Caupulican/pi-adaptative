import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { ToolArgumentValidationTelemetryEvent } from "@caupulican/pi-ai";
import type { ToolFailurePhase } from "@caupulican/pi-ai/tool-repair-registry";
import { isWorkerSession } from "../kernel/boundary-ports.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../kernel/timer-port.ts";
import { readToolFailureTelemetry } from "../kernel/tool-failure-memory.ts";
import type { ToolRecoveryLogAckMessage, ToolRecoveryLogWorkerMessage } from "./tool-recovery-log-processor.ts";
import {
	createToolArgumentValidationLogRecord,
	createToolExecutionFailureLogRecord,
	type ToolRecoveryLogWorkerRecord,
} from "./tool-recovery-log-records.ts";
import type { ToolArgumentValidationLogRecord, ToolExecutionFailureLogRecord } from "./tool-recovery-records.ts";

import {
	consumeToolArgumentValidationRecord,
	isRecordSequence,
	recoverToolValidationStats,
	type ToolArgumentValidationStats,
} from "./tool-recovery-stats.ts";

export interface ToolRecoveryLoggerStats {
	enabled: boolean;
	queued: number;
	inFlight: number;
	dropped: number;
	failures: number;
	workerStarts: number;
	workerCrashes: number;
	respawns: number;
	executionFailures: number;
	failurePhases: Partial<Record<ToolFailurePhase, number>>;
}

export interface ToolRecoveryLoggerOptions {
	enabled: boolean;
	session: Pick<SessionManager, "getEntries" | "getSessionId">;
	eventLogPath: string;
	failureCorpusPath: string;
	/**
	 * Zero-footprint: a read-only logger still classifies and counts in memory but never starts the
	 * log worker, so the shared event log, the failure corpus and the per-session stats file are never
	 * written. Defaults to `isWorkerSession()`, like every other state store.
	 */
	readOnly?: boolean;
	maxQueue?: number;
	batchSize?: number;
	now?: () => Date;
	debug?: (message: string) => void;
	workerSpecifier?: string | URL;
	/** The clock and alarms of the bounded flush; default: the system timers. */
	timers?: TimerPort;
}

const DEFAULT_MAX_QUEUE = 1000;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_FLUSH_TIMEOUT_MS = 200;

function isToolRecoveryLogAckMessage(value: unknown): value is ToolRecoveryLogAckMessage {
	if (!value || typeof value !== "object") return false;
	const message = value as Partial<ToolRecoveryLogAckMessage>;
	return (
		message.type === "ack" &&
		typeof message.batchId === "number" &&
		typeof message.written === "number" &&
		typeof message.failed === "number"
	);
}

function createDefaultWorkerSpecifier(): string | URL {
	// Bun compiled executables resolve an embedded worker by its build entrypoint path, not by
	// new URL(..., import.meta.url); scripts/build-binaries.sh must list this worker as an entrypoint.
	if (typeof process.versions.bun === "string") return "./src/core/tool-recovery-log-worker.ts";
	const isTypeScriptRuntime = import.meta.url.endsWith(".ts");
	return new URL(
		isTypeScriptRuntime ? "./tool-recovery-log-worker.ts" : "./tool-recovery-log-worker.js",
		import.meta.url,
	);
}

export class ToolRecoveryLogger {
	private readonly enabled: boolean;
	private readonly session: ToolRecoveryLoggerOptions["session"];
	private readonly eventLogPath: string;
	private readonly failureCorpusPath: string;
	private readonly readOnly: boolean;
	private readonly maxQueue: number;
	private readonly batchSize: number;
	private readonly now: () => Date;
	private readonly debug: (message: string) => void;
	private readonly workerSpecifier: string | URL;
	private readonly timers: TimerPort;
	private readonly queue: ToolRecoveryLogWorkerRecord[] = [];
	private readonly flushWaiters: Array<() => void> = [];
	private worker: Worker | undefined;
	private inFlight: ToolRecoveryLogWorkerRecord[] = [];
	private inFlightBatchId: number | undefined;
	private inFlightWorker: Worker | undefined;
	private batchId = 0;
	// A session can be revisited before its worker flushes or with logging in read-only mode.
	private readonly validation = new Map<string, ReturnType<typeof recoverToolValidationStats>>();
	private readonly cleanCounts = new Map<string, number>();
	private dropped = 0;
	private failures = 0;
	private workerStarts = 0;
	private workerCrashes = 0;
	private respawns = 0;
	private executionFailures = 0;
	private readonly failurePhases: Partial<Record<ToolFailurePhase, number>> = {};
	private respawnAttempted = false;
	private shuttingDown = false;
	private shutdownPromise: Promise<void> | undefined;

	constructor(options: ToolRecoveryLoggerOptions) {
		this.enabled = options.enabled;
		this.session = options.session;
		this.eventLogPath = options.eventLogPath;
		this.failureCorpusPath = options.failureCorpusPath;
		this.readOnly = options.readOnly ?? isWorkerSession();
		this.maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
		this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
		this.now = options.now ?? (() => new Date());
		this.debug = options.debug ?? (() => {});
		this.workerSpecifier = options.workerSpecifier ?? createDefaultWorkerSpecifier();
		this.timers = options.timers ?? SYSTEM_TIMER_PORT;
	}

	private validationSummary() {
		const sessionId = this.session.getSessionId();
		let summary = this.validation.get(sessionId);
		if (!summary) {
			summary = recoverToolValidationStats(this.eventLogPath, sessionId, this.session.getEntries());
			this.validation.set(sessionId, summary);
		}
		return summary;
	}

	validationStats(): ToolArgumentValidationStats {
		const sessionId = this.session.getSessionId();
		const stats = structuredClone(this.validationSummary().stats);
		stats.clean += this.cleanCounts.get(sessionId) ?? 0;
		return stats;
	}

	recordToolArgumentValidation(
		event: ToolArgumentValidationTelemetryEvent,
	): ToolArgumentValidationLogRecord | undefined {
		if (!this.enabled) return undefined;
		if (event.outcome === "clean") {
			// Count clean validations in memory only so they never flood tool-recovery-events.jsonl or advance its sequence.
			const sessionId = this.session.getSessionId();
			this.cleanCounts.set(sessionId, (this.cleanCounts.get(sessionId) ?? 0) + 1);
			return undefined;
		}
		const summary = this.validationSummary();
		const sequence = summary.lastRecordSequence + 1;
		if (!isRecordSequence(sequence)) {
			this.dropped++;
			return undefined;
		}
		const record = createToolArgumentValidationLogRecord({
			event,
			sessionId: summary.sessionId,
			recordId: `${summary.sessionId}:${sequence}`,
			ts: this.now().toISOString(),
		});
		consumeToolArgumentValidationRecord(summary.stats, record);
		summary.lastRecordSequence = sequence;
		this.enqueue({ eventLogPath: this.eventLogPath, failureCorpusPath: this.failureCorpusPath, record });
		return record;
	}

	recordToolExecutionFailure(args: {
		provider?: string;
		model?: string;
		tool: string;
		details: unknown;
	}): ToolExecutionFailureLogRecord | undefined {
		if (!this.enabled) return undefined;
		const failure = readToolFailureTelemetry(args.details);
		if (!failure) return undefined;
		const record = createToolExecutionFailureLogRecord({
			...args,
			...failure,
			// Execution failures are independent of the validation sequence and never need a stats read.
			sessionId: this.session.getSessionId(),
			recordId: randomUUID(),
			ts: this.now().toISOString(),
		});
		this.executionFailures++;
		this.failurePhases[failure.phase] = (this.failurePhases[failure.phase] ?? 0) + 1;
		this.enqueue({ eventLogPath: this.eventLogPath, failureCorpusPath: this.failureCorpusPath, record });
		return record;
	}

	getStats(): ToolRecoveryLoggerStats {
		return {
			enabled: this.enabled,
			queued: this.queue.length,
			inFlight: this.inFlight.length,
			dropped: this.dropped,
			failures: this.failures,
			workerStarts: this.workerStarts,
			workerCrashes: this.workerCrashes,
			respawns: this.respawns,
			executionFailures: this.executionFailures,
			failurePhases: { ...this.failurePhases },
		};
	}

	flush(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
		return this.waitForIdle(timeoutMs);
	}

	drain(): Promise<void> {
		return this.waitForIdle();
	}

	private waitForIdle(timeoutMs?: number): Promise<void> {
		if (!this.enabled || (!this.worker && this.queue.length === 0 && this.inFlight.length === 0)) {
			return Promise.resolve();
		}
		this.pump();
		return new Promise((resolve) => {
			if (timeoutMs === undefined) {
				this.flushWaiters.push(resolve);
				this.resolveFlushWaitersIfIdle();
				return;
			}
			let settled = false;
			let timeout: unknown;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				resolve();
			};
			const waiter = (): void => {
				this.timers.clearTimeout(timeout);
				finish();
			};
			// A closing session's result waits on this bound, so it keeps the process alive.
			timeout = this.timers.setTimeout(
				() => {
					const index = this.flushWaiters.indexOf(waiter);
					if (index !== -1) this.flushWaiters.splice(index, 1);
					finish();
				},
				timeoutMs,
				{ keepAlive: true },
			);
			this.flushWaiters.push(waiter);
			this.resolveFlushWaitersIfIdle();
		});
	}

	shutdown(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
		this.shutdownPromise ??= (async () => {
			await this.flush(timeoutMs);
			this.shuttingDown = true;
			const worker = this.worker;
			if (!worker) return;
			const message: ToolRecoveryLogWorkerMessage = { type: "shutdown" };
			try {
				worker.postMessage(message);
			} catch {}
			// The termination promise resolves at the thread's exit. Keep ownership until then,
			// including when another disposer joins this same shutdown.
			await worker.terminate();
			this.worker = undefined;
		})();
		return this.shutdownPromise;
	}

	private enqueue(record: ToolRecoveryLogWorkerRecord): void {
		if (!this.enabled || this.readOnly) return;
		if (this.shutdownPromise) {
			this.dropped++;
			return;
		}
		this.queue.push(record);
		while (this.queue.length > this.maxQueue) {
			this.queue.shift();
			this.dropped++;
		}
		this.pump();
	}

	private pump(): void {
		if (!this.enabled || this.shuttingDown || this.inFlight.length > 0 || this.queue.length === 0) return;
		const worker = this.ensureWorker();
		if (!worker) return;
		const records = this.queue.splice(0, this.batchSize);
		this.inFlight = records;
		const batchId = this.batchId++;
		this.inFlightBatchId = batchId;
		this.inFlightWorker = worker;
		const message: ToolRecoveryLogWorkerMessage = { type: "records", batchId, records };
		try {
			worker.postMessage(message);
		} catch (error) {
			this.debug(`tool recovery logger post failed: ${error instanceof Error ? error.message : String(error)}`);
			this.handleWorkerFailure(worker, error instanceof Error ? error : new Error(String(error)));
		}
	}

	private ensureWorker(): Worker | undefined {
		if (this.worker) return this.worker;
		try {
			const worker = new Worker(this.workerSpecifier);
			worker.unref();
			this.worker = worker;
			this.workerStarts++;
			worker.on("message", (message: unknown) => this.handleWorkerMessage(worker, message));
			worker.on("error", (error) => this.handleWorkerFailure(worker, error));
			worker.on("exit", (code) => {
				if (this.shuttingDown || this.worker !== worker) return;
				this.handleWorkerFailure(worker, new Error(`tool recovery logger worker exited with code ${code}`));
			});
			return worker;
		} catch (error) {
			this.failures++;
			this.debug(
				`tool recovery logger worker start failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		}
	}

	private handleWorkerMessage(worker: Worker, message: unknown): void {
		if (!isToolRecoveryLogAckMessage(message)) return;
		if (this.worker !== worker || this.inFlightWorker !== worker || this.inFlightBatchId !== message.batchId) {
			return;
		}
		if (message.failed > 0) {
			this.failures += message.failed;
		}
		this.inFlight = [];
		this.inFlightBatchId = undefined;
		this.inFlightWorker = undefined;
		this.respawnAttempted = false;
		this.pump();
		this.resolveFlushWaitersIfIdle();
	}

	private handleWorkerFailure(worker: Worker, error: Error): void {
		if (this.worker !== worker) return;
		this.failures++;
		this.workerCrashes++;
		if (this.inFlightWorker === worker) {
			this.dropped += this.inFlight.length;
			this.inFlight = [];
			this.inFlightBatchId = undefined;
			this.inFlightWorker = undefined;
		}
		this.worker = undefined;
		this.debug(`tool recovery logger worker failed: ${error.message}`);
		if (!this.respawnAttempted && !this.shuttingDown) {
			this.respawnAttempted = true;
			this.respawns++;
			this.pump();
		}
		this.resolveFlushWaitersIfIdle();
	}

	private resolveFlushWaitersIfIdle(): void {
		if (this.queue.length > 0 || this.inFlight.length > 0) return;
		const waiters = this.flushWaiters.splice(0);
		for (const waiter of waiters) waiter();
	}
}
