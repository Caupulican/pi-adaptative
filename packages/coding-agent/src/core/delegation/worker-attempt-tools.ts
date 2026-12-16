/** Binds attempt-owned controls to the worker catalog and records physical calls within an admitted carrier. */
import type { BeforeToolCallResult } from "../../kernel/loop-config.ts";
import { type AgentTool, AgentToolPolicyDeniedError } from "../../kernel/types.ts";
import type { WorkerCommandReceipt } from "../autonomy/contracts.ts";
import type { LaneToolExecutionObserver, LaneToolSurface } from "../autonomy/lane-tool-surface.ts";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../codemode/receipt.ts";
import { wrapToolExecution } from "../tools/tool-execution-wrapper.ts";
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

export function workerExecutionEvidence(options: {
	admittedCalls: ReadonlySet<string>;
	mutations: WorkerMutationEvidence;
	successfulMutations: Map<string, NativeWriteCompletion>;
	commandReceipts: WorkerCommandReceipt[];
	reportHandshake: boolean;
	reportCapture: WorkerReportCapture;
	requestId: () => string;
	/** Initiative restriction applied to nested carrier calls, which bypass the direct-call gate. */
	restrictNestedTool?: (toolName: string, args: unknown) => BeforeToolCallResult | undefined;
}): LaneToolExecutionObserver {
	const children = new Map<string, { parent: string; toolName: string; args: unknown; requestId: string }>();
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
				children.set(id, { parent, toolName: name, args, requestId: options.requestId() });
			} else if (!options.admittedCalls.has(id)) return;
			options.mutations.start(id, name, args);
		},
		end(id, result, addNote) {
			const write = options.mutations.end(id, result);
			const child = children.get(id);
			if (!child) {
				if (write) options.successfulMutations.set(id, write);
				return;
			}
			children.delete(id);
			if (!result) return;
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
