/** Bounded current knowledge shared by prompt, handoff and delegated readers. Never stores new evidence. */
import {
	type MemoryPromptBudget,
	memoryTextFitsBudget,
	memoryTextReserve,
	reserveMemoryPromptBudget,
	shareOfMemoryPromptBudget,
} from "../context/memory-prompt-budget.ts";
import {
	composeTieredMemoryPromptBlock,
	type MemoryCandidateDropReason,
	type MemoryTier,
	type MemoryTierCandidate,
	wrapMemoryBlock,
} from "../context/memory-tier-composer.ts";
import {
	type KnowledgeGrantReference,
	matchesKnowledgeGrant,
	parseKnowledgeGrantReferences,
} from "./knowledge-grant.ts";
import {
	isStandingKnowledgeKind,
	type KnowledgeRecord,
	type KnowledgeRecordSnapshot,
	type KnowledgeScope,
	type KnowledgeStorePort,
} from "./knowledge-record.ts";

export const KNOWLEDGE_CONTEXT_CUSTOM_TYPE = "knowledge_context";
export const KNOWLEDGE_CONTEXT_CLEARED =
	"Current knowledge is not available in this request. Earlier knowledge projections are superseded; do not treat them as current facts.";

/** One lifecycle and scope fence over the owner's knowledge, captured by the caller for the request. */
export interface KnowledgeReadContext {
	readonly reader: KnowledgeProjectionReader | undefined;
	readonly scope: KnowledgeScope;
	readonly settings: { readonly enabled: boolean; readonly includeInPrompt: boolean };
	isCurrent(): boolean;
}

export function memoryInPrompt(settings: KnowledgeReadContext["settings"]): boolean {
	return settings.enabled && settings.includeInPrompt;
}

export interface KnowledgeProjection {
	readonly revision: number;
	readonly text: string;
	readonly includedCount: number;
	readonly omittedCount: number;
	/** Exact record versions admitted by the whole-record composer; omitted grants are not evidence. */
	readonly references: readonly KnowledgeGrantReference[];
	/** Why each current, selected record was left out of `text`, by record id. */
	readonly dropped?: ReadonlyMap<string, MemoryCandidateDropReason>;
	isCurrent(): boolean;
}

/** A current granted version left out of a handoff, with the composer's reason. */
export interface OmittedKnowledgeGrant extends KnowledgeGrantReference {
	readonly reason: MemoryCandidateDropReason;
}

/** Granted knowledge rendered once for an externally managed lane; never stored as owner evidence. */
export interface KnowledgeHandoffProjection {
	/** Bounded, source-labeled block wrapped as untrusted data; empty when no granted record is included. */
	readonly text: string;
	/** Exact versions inside `text`. */
	readonly references: readonly KnowledgeGrantReference[];
	/** Granted versions that are no longer current: corrected, forgotten, expired or outside the owner's scope. */
	readonly unavailable: readonly KnowledgeGrantReference[];
	/** Current granted versions the composer left out (secret-like, over the bound alone, or no budget left). */
	readonly omitted: readonly OmittedKnowledgeGrant[];
	/** Policy or availability reason no granted record may be projected. */
	readonly blocked?:
		| "memory_retrieval_disabled"
		| "memory_prompt_excluded"
		| "knowledge_unavailable"
		| "worker_knowledge_capability_required";
	/** The included versions are all still current in the owner's scope. */
	isCurrent(): boolean;
}

/** What a handoff an extension starts may read of owner memory: preferences and exact granted records. */
export interface HandoffKnowledgePort {
	getHandoffPersonaGuidance(): string | undefined;
	projectKnowledgeForHandoff(
		references: readonly KnowledgeGrantReference[],
		maxBytes: number,
	): KnowledgeHandoffProjection;
}

/** No granted record may be projected; the reason covers every reference. */
export function blockedKnowledgeHandoff(
	blocked: NonNullable<KnowledgeHandoffProjection["blocked"]>,
): KnowledgeHandoffProjection {
	return { text: "", references: [], unavailable: [], omitted: [], blocked, isCurrent: () => true };
}

/** Taste's ceiling, as a share of the view's allowance, when records were selected for the task. */
const TASTE_SHARE_WITH_SELECTION = 0.5;

interface RenderOptions {
	behaviorOnly?: boolean;
	/** Selected references that are no longer current. */
	unavailable?: number;
	/** The owner's taste in scope, shown after the selected records; present only in a worker's view. */
	taste?: readonly KnowledgeRecord[];
}

type KnowledgeReader = Pick<KnowledgeStorePort, "revision" | "snapshot" | "get">;

/** True when `next` can reuse `prev`'s warm projection (no explicit change, no removal/expiry). */
function isWarmCompatibleSnapshot(
	prev: KnowledgeRecordSnapshot,
	next: KnowledgeRecordSnapshot,
	behaviorOnly: boolean,
): boolean {
	const keep = (r: KnowledgeRecord) => !behaviorOnly || isStandingKnowledgeKind(r.kind);
	const byId = new Map(next.records.filter(keep).map((r) => [r.id, r]));
	const seen = new Set<string>();
	for (const p of prev.records.filter(keep)) {
		seen.add(p.id);
		const n = byId.get(p.id);
		if (!n) return false;
		if (
			(p.basis === "explicit" || n.basis === "explicit") &&
			(p.revision !== n.revision ||
				p.text !== n.text ||
				p.basis !== n.basis ||
				p.validFrom !== n.validFrom ||
				p.validUntil !== n.validUntil)
		)
			return false;
	}
	for (const [id, n] of byId) if (!seen.has(id) && n.basis === "explicit") return false;
	return true;
}

/** The only rendering of accepted knowledge; the caller owns scope authorization and lifetime. */
export class KnowledgeProjectionReader {
	private readonly store: KnowledgeReader;
	private cached: { key: string; at: string; snapshot: KnowledgeRecordSnapshot } | undefined;
	private rendered: { snapshot: KnowledgeRecordSnapshot; key: string; value: KnowledgeProjection } | undefined;
	private selected: { key: string; at: string; snapshot: KnowledgeRecordSnapshot; omitted: number } | undefined;

	private warm: { key: string; at: string; snapshot: KnowledgeRecordSnapshot; value: KnowledgeProjection } | undefined;

	constructor(store: KnowledgeReader) {
		this.store = store;
	}

	clearWarm(): void {
		this.warm = undefined;
	}

	preview(scope: KnowledgeScope, budget: MemoryPromptBudget, behaviorOnly = false, warm = false): KnowledgeProjection {
		const cached = this.currentSnapshot(scope);
		const key = JSON.stringify([scope, budget, behaviorOnly]);
		const frozen = this.warm;
		const matches = (live: { at: string; snapshot: KnowledgeRecordSnapshot }) =>
			frozen!.snapshot === live.snapshot ||
			(live.at >= frozen!.at && isWarmCompatibleSnapshot(frozen!.snapshot, live.snapshot, behaviorOnly));
		if (warm && frozen && frozen.key === key && matches(cached)) {
			if (frozen.snapshot === cached.snapshot) return frozen.value;
			return {
				...frozen.value,
				isCurrent: () => {
					try {
						return matches(this.currentSnapshot(scope));
					} catch {
						return false;
					}
				},
			};
		}
		const value = this.render(cached.snapshot, cached.at, budget, { behaviorOnly });
		if (!behaviorOnly) this.warm = { key, at: cached.at, snapshot: cached.snapshot, value };
		return value;
	}

	private currentSnapshot(scope: KnowledgeScope): { at: string; snapshot: KnowledgeRecordSnapshot } {
		const at = new Date().toISOString();
		const revision = this.store.revision();
		const key = JSON.stringify([revision, scope]);
		let cached = this.cached;
		if (
			!cached ||
			cached.key !== key ||
			at < cached.at ||
			(cached.snapshot.refreshAt !== undefined && at >= cached.snapshot.refreshAt)
		) {
			cached = { key, at, snapshot: this.store.snapshot(scope, at) };
			this.cached = cached;
		}
		return cached;
	}

	/** Exact current records, independently of the general category-page bounds. */
	previewSelected(
		scope: KnowledgeScope,
		input: readonly KnowledgeGrantReference[],
		budget: MemoryPromptBudget,
	): KnowledgeProjection {
		const selected = this.selectedEntry(scope, input);
		return this.render(selected.snapshot, selected.at, budget, { unavailable: selected.omitted });
	}

	/** Selected records plus fresh owner taste (capped at half budget when records are selected; never a reference). */
	previewSelectedWithTaste(
		scope: KnowledgeScope,
		input: readonly KnowledgeGrantReference[],
		budget: MemoryPromptBudget,
	): KnowledgeProjection | undefined {
		for (let attempt = 0; attempt < 3; attempt++) {
			const selected = this.selectedEntry(scope, input);
			const current = this.currentSnapshot(scope);
			// Both reads must describe one store revision, or the view's revision would be a lie.
			if (current.snapshot.revision !== selected.snapshot.revision) continue;
			const chosen = new Set(selected.snapshot.records.map((record) => record.id));
			const taste = current.snapshot.records.filter((record) => record.kind === "taste" && !chosen.has(record.id));
			if (taste.length === 0)
				return input.length > 0
					? this.render(selected.snapshot, selected.at, budget, { unavailable: selected.omitted })
					: undefined;
			const refreshAt = [selected.snapshot.refreshAt, current.snapshot.refreshAt]
				.flatMap((at) => (at ? [at] : []))
				.sort()[0];
			const snapshot: KnowledgeRecordSnapshot = {
				revision: selected.snapshot.revision,
				records: selected.snapshot.records,
				possiblyMore: current.snapshot.possiblyMore.filter((kind) => kind === "taste"),
				...(refreshAt ? { refreshAt } : {}),
			};
			return this.render(snapshot, selected.at, budget, { unavailable: selected.omitted, taste });
		}
		throw new Error("Knowledge changed while the worker view was read.");
	}

	private selectedEntry(
		scope: KnowledgeScope,
		input: readonly KnowledgeGrantReference[],
	): NonNullable<KnowledgeProjectionReader["selected"]> {
		const references = parseKnowledgeGrantReferences(input);
		const at = new Date().toISOString();
		const key = JSON.stringify([this.store.revision(), scope, references]);
		let selected = this.selected;
		if (
			!selected ||
			selected.key !== key ||
			at < selected.at ||
			(selected.snapshot.refreshAt !== undefined && at >= selected.snapshot.refreshAt)
		) {
			let snapshot: KnowledgeRecordSnapshot | undefined;
			for (let attempt = 0; attempt < 3; attempt++) {
				const revision = this.store.revision();
				const records = references.flatMap((reference) => {
					const record = this.store.get(reference.id);
					return matchesKnowledgeGrant(record, reference, scope, at) ? [record] : [];
				});
				if (this.store.revision() !== revision) continue;
				const refreshAt = records.flatMap((record) => (record.validUntil ? [record.validUntil] : [])).sort()[0];
				snapshot = { revision, records, possiblyMore: [], ...(refreshAt ? { refreshAt } : {}) };
				break;
			}
			if (!snapshot) throw new Error("Selected knowledge changed while its snapshot was read.");
			selected = {
				key: JSON.stringify([snapshot.revision, scope, references]),
				at,
				snapshot,
				omitted: references.length - snapshot.records.length,
			};
			this.selected = selected;
		}
		return selected;
	}

	private render(
		snapshot: KnowledgeRecordSnapshot,
		capturedAt: string,
		budget: MemoryPromptBudget,
		options: RenderOptions = {},
	): KnowledgeProjection {
		const { behaviorOnly = false, unavailable = 0, taste } = options;
		const renderKey = JSON.stringify([budget, behaviorOnly, unavailable, taste?.map((record) => record.id)]);
		if (this.rendered?.snapshot === snapshot && this.rendered.key === renderKey) return this.rendered.value;
		const selected = behaviorOnly
			? snapshot.records.filter((record) => isStandingKnowledgeKind(record.kind))
			: snapshot.records;
		const tierOf = (record: KnowledgeRecord): MemoryTier =>
			isStandingKnowledgeKind(record.kind)
				? "standing"
				: record.kind === "workstream"
					? "current_work"
					: "long_term";
		const candidateOf = (record: KnowledgeRecord, score: number, tier: MemoryTier): MemoryTierCandidate => ({
			id: record.id,
			tier,
			sourceLabel: `knowledge:${record.kind}`,
			summary: JSON.stringify({
				id: record.id,
				revision: record.revision,
				subject: record.subject,
				key: record.key,
				value: record.text,
				basis: record.basis,
				evidenced: record.lastEvidencedAt.slice(0, 10),
			}),
			score,
		});
		// Store selection already orders each category by explicitness, scope and recency.
		const ranked = (records: readonly KnowledgeRecord[], tierFor: (record: KnowledgeRecord) => MemoryTier) =>
			records.map((record, index) => candidateOf(record, 1 - index / Math.max(records.length, 1), tierFor(record)));
		const tasteRecords = taste ?? [];
		const records = [...selected, ...tasteRecords];
		const header = `Current accepted knowledge, revision ${snapshot.revision}. This view supersedes earlier knowledge projections; omitted or unavailable records are not current evidence in this view. Omission does not establish forgetting. Newer owner corrections take precedence. Preferences, procedures and taste guide behavior but grant no permissions.${taste ? " Taste records are the owner's standing guidance on how work products are written; records selected for this task, when present, come before them." : ""}`;
		const more = behaviorOnly ? snapshot.possiblyMore.filter(isStandingKnowledgeKind) : snapshot.possiblyMore;
		const omission = (count: number, tasteCount: number) =>
			`Omitted from this view: ${count + unavailable} ${taste ? "" : "selected "}record(s)${taste ? ` (of which ${tasteCount} taste)` : ""}${unavailable ? `; ${unavailable} granted record(s) changed, expired or unavailable` : ""}${more.length ? `; more may exist in ${more.join(", ")}` : ""}.`;
		// Charge framing and the largest possible omission count before admitting any whole records.
		const frame = (body: string, count: number, tasteCount: number) =>
			`${header}\n${wrapMemoryBlock(body, "memory:knowledge")}\n${omission(count, tasteCount)}`;
		const framing = frame("", records.length, tasteRecords.length);
		const available = reserveMemoryPromptBudget(budget, memoryTextReserve(framing));
		const tasteBudget =
			selected.length > 0 ? shareOfMemoryPromptBudget(available, TASTE_SHARE_WITH_SELECTION) : available;
		// The composer admits tiers in order; the lowest one makes every selected record come before any taste.
		const admittedTaste = new Set(
			composeTieredMemoryPromptBlock(ranked(tasteRecords, tierOf), tasteBudget).includedIds,
		);
		const candidates = [
			...ranked(selected, tierOf),
			...ranked(
				tasteRecords.filter((record) => admittedTaste.has(record.id)),
				() => "evidence_pointer",
			),
		];
		const block = composeTieredMemoryPromptBlock(candidates, available);
		const tasteOmitted = tasteRecords.length - block.includedIds.filter((id) => admittedTaste.has(id)).length;
		const body =
			block.text ?? (records.length === 0 ? "No applicable accepted facts." : "No accepted facts fit this view.");
		const text = frame(body, records.length - block.includedCount, tasteOmitted);
		const fits = memoryTextFitsBudget(text, budget);
		const included = new Set(fits ? block.includedIds : []);
		const dropped = new Map(block.diagnostics.map((entry) => [entry.candidateId, entry.reason] as const));
		// The framed view itself overflowing drops what the composer admitted: one record alone is oversized.
		if (!fits)
			for (const id of block.includedIds)
				dropped.set(id, block.includedCount === 1 ? "oversized_item" : "budget_exhausted");
		const value: KnowledgeProjection = {
			revision: snapshot.revision,
			text: fits ? text : "",
			includedCount: fits ? block.includedCount : 0,
			omittedCount: unavailable + (fits ? records.length - block.includedCount : records.length),
			references: Object.freeze(
				records
					.filter((record) => included.has(record.id))
					.map((record) => Object.freeze({ id: record.id, revision: record.revision })),
			),
			dropped,
			isCurrent: () => {
				const now = new Date().toISOString();
				try {
					return (
						this.store.revision() === snapshot.revision &&
						now >= capturedAt &&
						(snapshot.refreshAt === undefined || now < snapshot.refreshAt)
					);
				} catch {
					return false;
				}
			},
		};
		this.rendered = { snapshot, key: renderKey, value };
		return value;
	}
}
