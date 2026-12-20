/** Session-bundle storage for the owner’s live cowork blocks and pause reason. */

import { isAbsolute } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { withSessionBundleAdmission } from "../../kernel/session/session-bundle-lifecycle.ts";
import { coworkReviewFile, type OrchestrationHome } from "../storage/agent-paths.ts";
import { writeFileAtomicSync } from "../util/atomic-file.ts";
import { readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import { type CoworkReviewCheckpoint, type CoworkReviewStore, normalizeCoworkRelPath } from "./review-state.ts";

const MAX_REVIEW_BYTES = 1024 * 1024;
const path = Type.String({ minLength: 1, maxLength: 4096 });
const reason = Type.String({ minLength: 1, maxLength: 4096 });
const reviewSchema = Type.Object(
	{
		version: Type.Literal(1),
		sessionId: Type.String(),
		holdReason: Type.Optional(reason),
		blockedFiles: Type.Array(
			Type.Object(
				{
					repoRoot: path,
					worktreePath: Type.Optional(path),
					file: path,
					diffHash: Type.String({ maxLength: 128 }),
					reason,
					agentId: Type.Optional(Type.String({ maxLength: 128 })),
					at: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

/** Compare under bundle admission so a stale diff check cannot clear a concurrent reviewer's new block. */
export function sessionReviewStore(home: OrchestrationHome, sessionId: string): CoworkReviewStore {
	const file = coworkReviewFile(home, sessionId);
	const read = () => readOptionalBoundedTextFileSync(file, MAX_REVIEW_BYTES, "Cowork review state");
	let previous: string | undefined;
	function validate(data: unknown): CoworkReviewCheckpoint {
		if (
			!Value.Check(reviewSchema, data) ||
			data.sessionId !== sessionId ||
			data.blockedFiles.some(
				(b) =>
					!isAbsolute(b.repoRoot) ||
					b.repoRoot.includes("\0") ||
					normalizeCoworkRelPath(b.file) !== b.file ||
					(b.worktreePath && (!isAbsolute(b.worktreePath) || b.worktreePath.includes("\0"))),
			)
		) {
			throw new Error("Invalid cowork review state for this session.");
		}
		return data;
	}
	return {
		load() {
			previous = read();
			return previous === undefined ? { blockedFiles: [] } : validate(JSON.parse(previous));
		},
		save(checkpoint) {
			if (previous === undefined && !checkpoint.holdReason && !checkpoint.blockedFiles.length) return;
			const text = JSON.stringify(validate({ version: 1, sessionId, ...checkpoint }));
			if (text === previous) return;
			if (Buffer.byteLength(text) > MAX_REVIEW_BYTES)
				throw new Error("Cowork review state exceeds its storage limit.");
			withSessionBundleAdmission(home, sessionId, () => {
				if (read() !== previous)
					throw new Error("Cowork review changed in another session. Retry the review action.");
				writeFileAtomicSync(file, text, { mode: 0o600, flush: true });
				previous = text;
			});
		},
	};
}
