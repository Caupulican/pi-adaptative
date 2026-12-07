import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { type OrchestrationHome, typeSafeEvidenceDir } from "../agent-paths.ts";
import { legacyBotSystemOneEvidenceDir } from "../bots/bot-home.ts";
import { type ArtifactStore, createFileArtifactStore, isMissingArtifactMarker } from "../context/context-artifacts.ts";
import { withSessionBundleAdmission } from "../orchestration/session-bundle-lifecycle.ts";
import { sessionStorageRootsOfDir } from "../orchestration-homes.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";

export interface TypeSafeEvidenceRef {
	id: string;
	sha256: string;
	bytes: number;
}

export interface TypeSafeEvidencePage {
	id: string;
	sha256: string;
	offset: number;
	totalChars: number;
	text: string;
	nextOffset?: number;
}

class TypeSafeEvidenceUnavailableError extends Error {
	constructor() {
		super("System One evidence is unavailable");
	}
}

export interface TypeSafeEvidenceSession {
	getSessionId(): string;
	getSessionLineageIds(): readonly string[];
	getSessionFile(): string | undefined;
	getTurnIndex?: () => number;
	getBranch?: () => readonly { type: string; message?: { role?: string } }[];
	getEntries?: () => readonly { type: string; message?: { role?: string } }[];
}

export function sessionTurnIndex(
	session: Pick<TypeSafeEvidenceSession, "getTurnIndex" | "getBranch" | "getEntries">,
): number {
	const direct = session.getTurnIndex?.();
	if (direct !== undefined) return direct;
	const entries = session.getBranch ? session.getBranch() : (session.getEntries?.() ?? []);
	return entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant").length;
}

/** Lossless evidence storage, independent of live transcript/detail retention. */
export class TypeSafeEvidenceStore {
	private readonly artifacts: ArtifactStore;
	private readonly admit: <T>(operation: () => T) => T;
	private readonly inherited: readonly TypeSafeEvidenceStore[];
	private readonly getTurnIndex?: () => number;

	constructor(
		artifacts: ArtifactStore,
		admit: <T>(operation: () => T) => T = (operation) => operation(),
		inherited: readonly TypeSafeEvidenceStore[] = [],
		getTurnIndex?: () => number,
	) {
		this.artifacts = artifacts;
		this.admit = admit;
		this.inherited = inherited;
		this.getTurnIndex = getTurnIndex;
	}

	static file(
		home: OrchestrationHome,
		parentSessionId: string,
		lineageIds: readonly string[] = [],
		getTurnIndex?: () => number,
	): TypeSafeEvidenceStore {
		return new TypeSafeEvidenceStore(
			createFileArtifactStore({ baseDir: typeSafeEvidenceDir(home, parentSessionId) }),
			(operation) => withSessionBundleAdmission(home, parentSessionId, operation),
			[...new Set(lineageIds)]
				.filter((id) => id !== parentSessionId)
				.map((id) => TypeSafeEvidenceStore.file(home, id)),
			getTurnIndex,
		);
	}

	/**
	 * A session's store: its bundle in its orchestration home, with its lineage's; a bot's session also reads, after them,
	 * the evidence an earlier build kept in the home directory of the bot whose session file it is
	 * (`legacyBotSystemOneEvidenceDir`, wherever its bundle lives now), which it never writes again.
	 */
	static forSession(
		home: OrchestrationHome,
		session: TypeSafeEvidenceSession,
		agentDir: string,
		getTurnIndex?: () => number,
	): TypeSafeEvidenceStore {
		const turnIndexProvider =
			getTurnIndex ??
			(session.getTurnIndex || session.getBranch || session.getEntries
				? () => sessionTurnIndex(session)
				: undefined);
		const bundle = TypeSafeEvidenceStore.file(
			home,
			session.getSessionId(),
			session.getSessionLineageIds(),
			turnIndexProvider,
		);
		const sessionFile = session.getSessionFile();
		const legacyDir =
			sessionFile === undefined
				? undefined
				: legacyBotSystemOneEvidenceDir(
						agentDir,
						sessionStorageRootsOfDir(agentDir, dirname(sessionFile)).orchestrationHome,
					);
		if (legacyDir === undefined) return bundle;
		return new TypeSafeEvidenceStore(
			bundle.artifacts,
			bundle.admit,
			[...bundle.inherited, new TypeSafeEvidenceStore(createFileArtifactStore({ baseDir: legacyDir }))],
			turnIndexProvider,
		);
	}

	save(toolCallId: string, record: Record<string, unknown>, turnIndex?: number): TypeSafeEvidenceRef {
		return this.admit(() => {
			const content = JSON.stringify({ version: 1, toolCallId, record });
			const sha256 = createHash("sha256").update(content).digest("hex");
			const rawTurn = turnIndex ?? this.getTurnIndex?.() ?? 0;
			const createdAtTurn = Number.isInteger(rawTurn) && rawTurn >= 0 ? rawTurn : 0;
			const stored = this.artifacts.write({
				kind: "tool_output",
				toolName: SYSTEM_ONE_TOOL_NAME,
				command: sha256,
				content,
				createdAtTurn,
				reproducible: false,
			});
			if (
				stored.content !== content ||
				stored.ref.command !== sha256 ||
				!this.artifacts.addReference(stored.ref.id, `typesafe:${stored.ref.id}`)
			) {
				throw new Error("System One evidence could not be retained");
			}
			return { id: stored.ref.id, sha256, bytes: Buffer.byteLength(content) };
		});
	}

	/** Every character is reachable by continuation; paging changes projection, never stored evidence. */
	read(id: string, offset = 0): TypeSafeEvidencePage {
		if (!/^[a-f0-9]{24}$/.test(id) || !Number.isSafeInteger(offset) || offset < 0)
			throw new Error("Invalid System One evidence reference or offset");
		try {
			return this.admit(() => {
				const stored = this.artifacts.read(id);
				if (isMissingArtifactMarker(stored)) {
					if (stored.reason === "unavailable") throw new Error("System One evidence could not be read");
					throw new TypeSafeEvidenceUnavailableError();
				}
				const sha256 = createHash("sha256").update(stored.content).digest("hex");
				if (stored.ref.command !== sha256 || offset > stored.content.length)
					throw new Error("System One evidence integrity or offset check failed");
				const end = Math.min(stored.content.length, offset + 8_192);
				return {
					id,
					sha256,
					offset,
					totalChars: stored.content.length,
					text: stored.content.slice(offset, end),
					...(end < stored.content.length ? { nextOffset: end } : {}),
				};
			});
		} catch (error) {
			if (!(error instanceof TypeSafeEvidenceUnavailableError)) throw error;
		}
		// The current lock has been released. Never nest two session-bundle locks;
		// lineage comes from SessionManager, never an agent-supplied session identifier.
		for (const ancestor of this.inherited) {
			try {
				return ancestor.read(id, offset);
			} catch (error) {
				if (!(error instanceof TypeSafeEvidenceUnavailableError)) throw error;
			}
		}
		throw new TypeSafeEvidenceUnavailableError();
	}
}
