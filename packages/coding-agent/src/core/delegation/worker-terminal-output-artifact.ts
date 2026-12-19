/** Private worker output files, with verified overflow pointers for terminal reports. */
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { DEFAULT_MAX_BYTES } from "../../kernel/utils/truncate.ts";
import type { ArtifactContract, WorkerResultContract } from "../orchestration/contracts.ts";
import { withSessionBundleAdmission } from "../orchestration/session-bundle-lifecycle.ts";
import { type OrchestrationHome, workerTerminalOutputArtifactFile } from "../storage/agent-paths.ts";
import { writeFileAtomicSync } from "../util/atomic-file.ts";
import { readBoundedTextFileSync } from "../util/bounded-file.ts";

export const WORKER_TERMINAL_OUTPUT_INLINE_BYTES = DEFAULT_MAX_BYTES;

export interface CaptureWorkerTerminalOutputArtifactInput {
	orchestrationHome: OrchestrationHome;
	parentSessionId: string;
	attemptId: string;
	text: string;
	createdAt: string;
}

/** Called under the parent session's bundle admission, including for existing output directories. */
export function writeWorkerOutputArtifact(filePath: string, text: string): void {
	const directory = dirname(filePath);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(directory, 0o700);
	writeFileAtomicSync(filePath, text, { mode: 0o600 });
}

/** Resolve only the host-produced lossless terminal report from a durable worker result. */
export function workerTerminalOutputArtifact(
	result: Pick<WorkerResultContract, "artifacts"> | undefined,
): ArtifactContract | undefined {
	return result?.artifacts.find(
		(artifact) =>
			artifact.kind === "report" &&
			artifact.metadata?.source === "worker_terminal_output" &&
			artifact.metadata.complete === true,
	);
}

/** Persist terminal output that cannot fit in the durable inline summary and return its verified pointer. */
export function captureWorkerTerminalOutputArtifact(
	input: CaptureWorkerTerminalOutputArtifactInput,
): ArtifactContract | undefined {
	const sizeBytes = Buffer.byteLength(input.text, "utf8");
	if (sizeBytes <= WORKER_TERMINAL_OUTPUT_INLINE_BYTES) return undefined;

	const attemptDigest = sha256Hex(input.attemptId);
	const contentDigest = sha256Hex(input.text);
	const filePath = workerTerminalOutputArtifactFile(
		input.orchestrationHome,
		input.parentSessionId,
		attemptDigest,
		contentDigest,
	);
	return withSessionBundleAdmission(input.orchestrationHome, input.parentSessionId, () => {
		writeWorkerOutputArtifact(filePath, input.text);
		const persisted = readBoundedTextFileSync(filePath, sizeBytes, "Worker terminal output artifact");
		const persistedDigest = sha256Hex(persisted);
		if (persistedDigest !== contentDigest || Buffer.byteLength(persisted, "utf8") !== sizeBytes) {
			throw new Error("Worker terminal output artifact failed post-write verification.");
		}

		return {
			artifactId: `worker-output-${attemptDigest.slice(0, 16)}-${contentDigest.slice(0, 16)}`,
			kind: "report",
			uri: pathToFileURL(filePath).href,
			digest: contentDigest,
			sizeBytes,
			createdAt: input.createdAt,
			metadata: {
				source: "worker_terminal_output",
				contentType: "text/plain; charset=utf-8",
				complete: true,
				digestAlgorithm: "sha256",
			},
		};
	});
}
