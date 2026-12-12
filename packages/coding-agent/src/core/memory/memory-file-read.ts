import { lstatSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { isMissingFileError } from "../util/atomic-file.ts";
import {
	readBoundedFile,
	readFileDescriptorBoundedSync,
	sameFileVersion,
	withStableFileDescriptorSync,
} from "../util/bounded-file.ts";
import { assertMemoryReadActive, type MemoryReadContext, type MemoryReadEvidence } from "./memory-read-context.ts";

function versionCurrent(path: string, captured: Stats | undefined): boolean {
	try {
		const current = lstatSync(path);
		return captured !== undefined && !current.isSymbolicLink() && sameFileVersion(captured, current);
	} catch (error) {
		return captured === undefined && isMissingFileError(error);
	}
}

function versionEvidence(
	path: string,
	captured: Stats | undefined,
	digest?: string,
	verify?: (context: MemoryReadContext) => Promise<boolean>,
): MemoryReadEvidence {
	const version = [captured?.dev, captured?.ino, captured?.size, captured?.mtimeMs, captured?.ctimeMs];
	const revision = digest === undefined ? JSON.stringify(version) : sha256Json([...version, digest]);
	return Object.freeze({
		sources: Object.freeze([Object.freeze({ kind: "managed" as const, ref: path, revision })]),
		complete: true,
		isCurrent: () => versionCurrent(path, captured),
		revalidate: async (context: MemoryReadContext) => {
			assertMemoryReadActive(context);
			if (!versionCurrent(path, captured)) return false;
			try {
				const verified = verify ? await verify(context) : true;
				assertMemoryReadActive(context);
				return verified && versionCurrent(path, captured);
			} catch {
				assertMemoryReadActive(context);
				return false;
			}
		},
	});
}

/** Directory identity fences additions/removals as well as the files a bounded scan found. */
export function observeMemoryDirectory(path: string, context?: MemoryReadContext): void {
	assertMemoryReadActive(context);
	let version: Stats | undefined;
	try {
		version = lstatSync(path);
		if (!version.isDirectory() || version.isSymbolicLink())
			throw new Error("Memory directory is not a real directory.");
	} catch (error) {
		if (!isMissingFileError(error)) throw error;
	}
	context?.observe?.(versionEvidence(path, version));
}

function observedText(
	path: string,
	maxBytes: number,
	label: string,
	captured: Stats | undefined,
	content: Buffer | undefined,
	context?: MemoryReadContext,
): string | undefined {
	if (context?.observe) {
		const digest = content === undefined ? "absent" : sha256Hex(content);
		context.observe(
			versionEvidence(path, captured, digest, async (next) => {
				const reread = await readObservedMemoryFile(path, maxBytes, label, {
					signal: next.signal,
					deadlineAt: next.deadlineAt,
				});
				return (reread === undefined ? "absent" : sha256Hex(reread)) === digest;
			}),
		);
	}
	return content?.toString("utf8");
}

export async function readObservedMemoryFile(
	path: string,
	maxBytes: number,
	label: string,
	context?: MemoryReadContext,
): Promise<string | undefined> {
	assertMemoryReadActive(context);
	let version: Stats | undefined;
	let content: Buffer | undefined;
	try {
		version = await lstat(path);
		content = await readBoundedFile(path, maxBytes, label, context);
		if (!sameFileVersion(version, await lstat(path))) throw new Error(`${label} changed during its read.`);
	} catch (error) {
		assertMemoryReadActive(context);
		if (version !== undefined || !isMissingFileError(error)) throw error;
	}
	assertMemoryReadActive(context);
	return observedText(path, maxBytes, label, version, content, context);
}

/** A read and its version are captured through the same open file; absence is an observed state too. */
export function readObservedMemoryFileSync(
	path: string,
	maxBytes: number,
	label: string,
	context?: MemoryReadContext,
): string | undefined {
	assertMemoryReadActive(context);
	let version: Stats | undefined;
	let content: Buffer | undefined;
	try {
		content = withStableFileDescriptorSync(
			path,
			label,
			(descriptor, opened) => {
				version = opened;
				if (opened.size > maxBytes) throw new Error(`${label} exceeds its byte limit.`);
				const read = readFileDescriptorBoundedSync(descriptor, maxBytes, context);
				if (read === undefined || read.length !== opened.size) throw new Error(`${label} changed during its read.`);
				return read;
			},
			context,
		);
	} catch (error) {
		assertMemoryReadActive(context);
		if (version !== undefined || !isMissingFileError(error)) throw error;
	}
	return observedText(path, maxBytes, label, version, content, context);
}
