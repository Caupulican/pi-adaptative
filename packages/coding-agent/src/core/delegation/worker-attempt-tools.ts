/** Binds attempt-owned controls to the worker catalog and records physical calls within an admitted carrier. */

import type { WorkerCommandReceipt } from "../../kernel/autonomy-contracts.ts";
import type { BeforeToolCallResult } from "../../kernel/loop-config.ts";
import { wrapToolExecution } from "../../kernel/tool-contracts/tool-execution-wrapper.ts";
import { type AgentTool, AgentToolPolicyDeniedError } from "../../kernel/types.ts";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../codemode/receipt.ts";
import type { LaneToolExecutionObserver, LaneToolSurface } from "../execution/lane-tool-surface.ts";
import { MAX_WORKER_REPORT_ENTRIES, MAX_WORKER_REPORT_TEXT_CHARS } from "./worker-claim.ts";
import type { NativeWriteCompletion, WorkerMutationEvidence } from "./worker-mutation-evidence.ts";
import { recordCommandReceipt } from "./worker-receipts.ts";
import {
	createSubmitReportTool,
	SUBMIT_REPORT_TOOL_NAME,
	type WorkerReportCapabilities,
	type WorkerReportCapture,
} from "./worker-report.ts";

export function bindWorkerAttemptTools(
	surface: LaneToolSurface,
	hostTools: readonly AgentTool[],
	report:
		| { capture: WorkerReportCapture; capabilities: WorkerReportCapabilities; receipts: WorkerCommandReceipt[] }
		| undefined,
	assertOpen: () => void,
): AgentTool[] {
	if (!report) return surface.bindAttemptTools(hostTools);
	const submit = wrapToolExecution(
		createSubmitReportTool(report.capture, report.capabilities, report.receipts),
		(executor) => ({
			...executor,
			execute: (...args) => {
				assertOpen();
				return executor.execute(...args);
			},
		}),
	);
	return surface.bindAttemptTools([submit, ...hostTools]).map((tool) =>
		tool.name === CODEMODE_EXECUTE_TOOL_NAME
			? wrapToolExecution(tool, (executor) => ({
					...executor,
					execute: async (...args) => {
						const result = await executor.execute(...args);
						return report.capture.endCarrierCallId === args[0]
							? { ...result, terminate: true, handoff: true }
							: result;
					},
				}))
			: tool,
	);
}

export type WorkerWriteEvidence =
	| ({ kind: "direct" } & NativeWriteCompletion)
	| { kind: "carrier"; paths: readonly string[] };

/** A failed carrier can still contain completed writes. Never infer one from its script or output. */
export function workerWriteCitation(evidence: WorkerWriteEvidence | undefined, isError: boolean): string | undefined {
	if (!evidence || (evidence.kind === "direct" && isError)) return;
	const first = evidence.kind === "direct" ? evidence.recordedPath : evidence.paths[0];
	if (!first) return;
	if (evidence.kind === "direct" || evidence.paths.length === 1)
		return `Host recorded this file change. Use ${JSON.stringify(first)} as submit_report.changes[].file. If you only used file tools, use checks: [].`;

	// Keep each citation whole, including a single long path. Do not turn a clipped path into a different filename.
	const files: string[] = [];
	let length = 0;
	for (const path of evidence.paths) {
		const quoted = JSON.stringify(path);
		if (
			files.length === MAX_WORKER_REPORT_ENTRIES ||
			(files.length > 0 && length + quoted.length > MAX_WORKER_REPORT_TEXT_CHARS)
		)
			break;
		files.push(quoted);
		length += quoted.length + 2;
	}
	const omitted = evidence.paths.length - files.length;
	return `Host recorded changes to ${files.join(", ")}. Copy each path into submit_report.changes[].file.${omitted ? ` Additional recorded paths omitted (${omitted}).` : ""}`;
}

export function workerExecutionEvidence(options: {
	admittedCalls: ReadonlySet<string>;
	mutations: WorkerMutationEvidence;
	successfulMutations: Map<string, WorkerWriteEvidence>;
	commandReceipts: WorkerCommandReceipt[];
	reportHandshake: boolean;
	reportCapture: WorkerReportCapture;
	requestId: () => string;
	/** Initiative restriction applied to nested carrier calls, which bypass the direct-call gate. */
	restrictNestedTool?: (toolName: string, args: unknown) => BeforeToolCallResult | undefined;
}): LaneToolExecutionObserver {
	const carriers = new Map<string, Set<string>>();
	const children = new Map<
		string,
		{ parent: string; toolName: string; args: unknown; requestId: string; paths?: Set<string> }
	>();
	return {
		start(id, name, args, parent) {
			if (parent && options.admittedCalls.has(parent)) {
				if (options.reportCapture.endCarrierCallId === parent)
					throw new AgentToolPolicyDeniedError("This worker call already submitted its final report.");
				const restricted = options.restrictNestedTool?.(name, args);
				if (restricted?.block)
					throw new AgentToolPolicyDeniedError(
						restricted.reason ?? "This tool call is blocked during the initiative pass.",
						restricted.terminate,
						restricted.correction,
					);
				// Capture this invocation's collection so a delayed completion cannot cite a write on a reused ID.
				children.set(id, {
					parent,
					toolName: name,
					args,
					requestId: options.requestId(),
					paths: carriers.get(parent),
				});
			} else if (!options.admittedCalls.has(id)) return;
			else if (options.reportHandshake && name === CODEMODE_EXECUTE_TOOL_NAME) carriers.set(id, new Set());
			options.mutations.start(id, name, args);
		},
		end(id, result, addNote) {
			const write = options.mutations.end(id, result);
			const child = children.get(id);
			if (!child) {
				const paths = carriers.get(id);
				carriers.delete(id);
				if (write) options.successfulMutations.set(id, { kind: "direct", ...write });
				else if (paths?.size) options.successfulMutations.set(id, { kind: "carrier", paths: [...paths] });
				return;
			}
			children.delete(id);
			if (!result) return;
			if (write?.recordedPath) child.paths?.add(write.recordedPath);
			if (
				child.toolName === SUBMIT_REPORT_TOOL_NAME &&
				options.reportCapture.submittedCallId === id &&
				!result.isError
			)
				options.reportCapture.endCarrierCallId = child.parent;
			const note = recordCommandReceipt(
				options.commandReceipts,
				{ ...child, toolCallId: id, isError: !!result.isError, result },
				options.reportHandshake,
			);
			if (note) addNote?.(note);
		},
	};
}
