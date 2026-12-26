/** Skill curator (Hermes-parity #32): tracks promoted (`promoted: true`) skill usage/outcomes and archives/restores non-destructively. */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { jaccardKeywords as jaccard, tokenizeKeywords as tokenize } from "../../kernel/l2a-policy-ports.ts";
import { computeSkillDigest } from "../context/skill-repair.ts";
import { MAX_ACTIVE_SKILL_BODY_BYTES, MAX_SKILL_FRONTMATTER_BYTES } from "../context/skills.ts";
import { withFileLock, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readBoundedTextFileSync } from "../util/bounded-file.ts";
import { withSkillDefinitionLock } from "../util/skill-mutation.ts";
import { isNonNegativeFinite, isPlainRecord, isSha256Hex } from "../util/value-guards.ts";

export interface PromotedSkillInfo {
	name: string;
	createdMs: number;
	lastUsedMs: number;
	useCount: number;
	keywords: string[];
}
export interface DisuseBreadthGuard {
	sufficient?: boolean;
	sessionCount?: number;
	minSessions?: number;
	spanDays?: number;
	minSpanDays?: number;
	reason?: string;
}
export interface CuratorOptions {
	staleDays: number;
	overlapThreshold: number;
	now: number;
	disuseGuard?: DisuseBreadthGuard;
	rejectedSkills?: ReadonlySet<string>;
}
export const DEFAULT_CURATOR_OPTIONS: Omit<CuratorOptions, "now"> = { staleDays: 30, overlapThreshold: 0.5 };
export interface CurationProposals {
	archive: Array<{ name: string; reason: string }>;
	consolidate: Array<{ names: [string, string]; overlap: number }>;
}
export interface SkillHealth {
	name: string;
	status: "unmeasured" | "healthy" | "degrading";
	runs7d: number;
	runs30d: number;
	rate7d: number | null;
	rate30d: number | null;
}
const DAY_MS = 86_400_000;
const MAX_OUTCOMES_PER_SKILL = 64;
function logFailure(action: string, error: unknown): void {
	harnessLog.debug("skill-curator", `${action} failed`, () => ({
		error: error instanceof Error ? error.message : String(error),
	}));
}
function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
/** Computes 7d/30d success rates over the retained sample of up to `MAX_OUTCOMES_PER_SKILL` (64) outcomes per skill. */
export function computeSkillHealth(
	skills: readonly Pick<PromotedSkillInfo, "name" | "useCount">[],
	usage: Record<string, { outcomes?: ReadonlyArray<{ at: number; ok: boolean }> }>,
	now: number,
	warnDropThreshold = 0.1,
): SkillHealth[] {
	const cutoff7d = now - 7 * DAY_MS;
	const cutoff30d = now - 30 * DAY_MS;
	return skills.map(({ name }) => {
		let runs7d = 0;
		let ok7d = 0;
		let runs30d = 0;
		let ok30d = 0;
		for (const o of (Object.hasOwn(usage, name) ? usage[name]?.outcomes : undefined) ?? []) {
			if (o.at < cutoff30d || o.at > now) continue;
			runs30d++;
			if (o.ok) ok30d++;
			if (o.at >= cutoff7d) {
				runs7d++;
				if (o.ok) ok7d++;
			}
		}
		if (runs30d === 0) return { name, status: "unmeasured", runs7d: 0, runs30d: 0, rate7d: null, rate30d: null };
		const rate30d = ok30d / runs30d;
		const rate7d = runs7d > 0 ? ok7d / runs7d : null;
		const degrading = runs7d >= 2 && runs30d >= 3 && rate7d !== null && rate30d - rate7d + 1e-9 >= warnDropThreshold;
		return { name, status: degrading ? "degrading" : "healthy", runs7d, runs30d, rate7d, rate30d };
	});
}
/** Pure proposal logic: propose archiving stale+unused promoted skills and consolidating overlapping pairs. */
export function computeCurationProposals(skills: PromotedSkillInfo[], opts: CuratorOptions): CurationProposals {
	const staleMs = opts.staleDays * DAY_MS;
	const archive: CurationProposals["archive"] = [];
	const disuseSufficient =
		opts.disuseGuard?.sufficient !== false &&
		(opts.disuseGuard?.minSessions === undefined ||
			(opts.disuseGuard.sessionCount ?? 0) >= opts.disuseGuard.minSessions) &&
		(opts.disuseGuard?.minSpanDays === undefined || (opts.disuseGuard.spanDays ?? 0) >= opts.disuseGuard.minSpanDays);
	if (disuseSufficient) {
		for (const s of skills) {
			if (opts.rejectedSkills?.has(s.name)) continue;
			const ageMs = opts.now - Math.max(s.lastUsedMs, s.createdMs);
			if (ageMs > staleMs) {
				const days = Math.floor(ageMs / DAY_MS);
				archive.push({
					name: s.name,
					reason: s.useCount === 0 ? `never used, ${days}d old` : `unused for ${days}d (${s.useCount} total uses)`,
				});
			}
		}
	}
	const consolidate: CurationProposals["consolidate"] = [];
	const archiving = new Set(archive.map((a) => a.name));
	for (let i = 0; i < skills.length; i++) {
		for (let j = i + 1; j < skills.length; j++) {
			const a = skills[i];
			const b = skills[j];
			if (archiving.has(a.name) || archiving.has(b.name)) continue;
			const overlap = jaccard(a.keywords, b.keywords);
			if (overlap >= opts.overlapThreshold) consolidate.push({ names: [a.name, b.name], overlap });
		}
	}
	return { archive, consolidate };
}
interface UsageRecord {
	lastUsedMs: number;
	useCount: number;
	outcomes?: Array<{ at: number; ok: boolean }>;
}
type UsageMap = Record<string, UsageRecord>;
function isUsageRecord(value: unknown): value is UsageRecord {
	return (
		isPlainRecord(value) &&
		isNonNegativeFinite(value.lastUsedMs) &&
		isNonNegativeFinite(value.useCount) &&
		(value.outcomes === undefined ||
			(Array.isArray(value.outcomes) &&
				value.outcomes.every((o) => isPlainRecord(o) && Number.isFinite(o.at) && typeof o.ok === "boolean")))
	);
}

const KEYWORD_SOURCE_CAP = 4000;
const DEFINITION_ARCHIVE_MARKER = ".pi-definition-archive.json";
const MAX_SKILL_FILE_BYTES = MAX_ACTIVE_SKILL_BODY_BYTES + MAX_SKILL_FRONTMATTER_BYTES;
function definitionArchiveDigest(directory: string, name: string): string | undefined {
	const marker = join(directory, DEFINITION_ARCHIVE_MARKER);
	if (!existsSync(marker)) return undefined;
	const value: unknown = JSON.parse(readBoundedTextFileSync(marker, 1024, "Skill archive marker"));
	if (!isPlainRecord(value) || value.version !== 1 || value.name !== name || !isSha256Hex(value.digest)) {
		throw new Error("Invalid skill definition archive marker");
	}
	return value.digest;
}
export interface CurationDecisionRecord {
	date: string;
	name: string;
	action: "archive" | "consolidate";
	decision: "applied" | "rejected" | "deferred";
	reason?: string;
}
/** Filesystem layer over {@link computeCurationProposals}; callers inject "now". */
export class SkillCurator {
	private readonly skillsDir: string;
	private readonly archiveDir: string;
	private readonly usageFile: string;
	private readonly decisionsFile: string;
	constructor(skillsDir: string) {
		this.skillsDir = skillsDir;
		this.archiveDir = join(skillsDir, ".archive");
		this.usageFile = join(skillsDir, ".usage.json");
		this.decisionsFile = join(skillsDir, ".decisions.jsonl");
	}
	recordUse(name: string, now: number): void {
		this.updateUsage("recordUse", name, (prev) => ({ ...prev, lastUsedMs: now, useCount: prev.useCount + 1 }));
	}
	recordOutcome(name: string, ok: boolean, now: number): void {
		this.updateUsage("recordOutcome", name, (prev) => ({
			...prev,
			outcomes: [...(prev.outcomes ?? []), { at: now, ok }].slice(-MAX_OUTCOMES_PER_SKILL),
		}));
	}
	private updateUsage(op: string, name: string, mutate: (prev: UsageRecord) => UsageRecord): void {
		try {
			withFileLockSync(this.usageFile, () => {
				const loaded = this.loadUsageStrict();
				if (!loaded.ok) return;
				loaded.usage[name] = mutate(
					Object.hasOwn(loaded.usage, name) ? loaded.usage[name] : { lastUsedMs: 0, useCount: 0 },
				);
				writeFileAtomicSync(this.usageFile, JSON.stringify(loaded.usage, null, 2));
			});
		} catch (error) {
			logFailure(op, error);
		}
	}
	recordDecision(decision: Omit<CurationDecisionRecord, "date">): void {
		try {
			withFileLockSync(this.decisionsFile, () => {
				const line: CurationDecisionRecord = { date: new Date().toISOString().slice(0, 10), ...decision };
				let existing = "";
				try {
					existing = readFileSync(this.decisionsFile, "utf-8");
				} catch (error) {
					if (!isEnoent(error)) {
						logFailure("read decisions", error);
						return;
					}
				}
				const content = existing ? `${existing.trimEnd()}\n${JSON.stringify(line)}\n` : `${JSON.stringify(line)}\n`;
				writeFileAtomicSync(this.decisionsFile, content);
			});
		} catch (error) {
			logFailure("recordDecision", error);
		}
	}
	loadRejections(): Set<string> {
		const loaded = this.loadRejectionsStrict();
		return loaded.ok ? loaded.rejections : new Set();
	}
	private loadRejectionsStrict(): { ok: true; rejections: Set<string> } | { ok: false } {
		const rejections = new Set<string>();
		try {
			for (const line of readFileSync(this.decisionsFile, "utf-8").split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				const entry: unknown = JSON.parse(trimmed);
				if (
					!isPlainRecord(entry) ||
					typeof entry.name !== "string" ||
					entry.name.length === 0 ||
					typeof entry.date !== "string" ||
					(entry.action !== "archive" && entry.action !== "consolidate") ||
					(entry.decision !== "applied" && entry.decision !== "rejected" && entry.decision !== "deferred")
				)
					throw new Error("invalid decision entry");
				if (entry.action === "archive" && entry.decision === "rejected") rejections.add(entry.name);
			}
			return { ok: true, rejections };
		} catch (error) {
			if (isEnoent(error)) return { ok: true, rejections };
			logFailure("loadRejections", error);
			return { ok: false };
		}
	}
	proposeCuration(now: number, options: Partial<Omit<CuratorOptions, "now">> = {}): CurationProposals {
		const loaded = this.loadUsageStrict();
		const rejected = options.rejectedSkills
			? { ok: true as const, rejections: options.rejectedSkills }
			: this.loadRejectionsStrict();
		const sufficient = loaded.ok && rejected.ok;
		return computeCurationProposals(this.loadPromotedSkills(loaded.ok ? loaded.usage : Object.create(null)), {
			now,
			staleDays: options.staleDays ?? DEFAULT_CURATOR_OPTIONS.staleDays,
			overlapThreshold: options.overlapThreshold ?? DEFAULT_CURATOR_OPTIONS.overlapThreshold,
			disuseGuard: sufficient ? options.disuseGuard : { ...options.disuseGuard, sufficient: false },
			rejectedSkills: rejected.ok ? rejected.rejections : undefined,
		});
	}
	async autoArchiveStale(now: number, options: Partial<Omit<CuratorOptions, "now">> = {}): Promise<string[]> {
		if (!existsSync(this.skillsDir)) return [];
		try {
			return await withFileLock(
				this.skillsDir,
				() => {
					const archived: string[] = [];
					for (const a of this.proposeCuration(now, options).archive)
						if (this.archiveSkillLocked(a.name)) archived.push(a.name);
					return archived;
				},
				{ retries: 2, realpath: true },
			);
		} catch (error) {
			logFailure("autoArchiveStale", error);
			return [];
		}
	}
	archiveSkill(name: string, expectedDigest?: string): boolean {
		try {
			return withFileLockSync(this.skillsDir, () => this.archiveSkillLocked(name, expectedDigest), {
				retries: 0,
				realpath: true,
			});
		} catch (error) {
			logFailure("archiveSkill", error);
			return false;
		}
	}
	private archiveSkillLocked(name: string, expectedDigest?: string): boolean {
		try {
			const from = join(this.skillsDir, name);
			const file = join(from, "SKILL.md");
			return withSkillDefinitionLock(file, this.skillsDir, (canonicalFile) => {
				const content = readBoundedTextFileSync(canonicalFile, MAX_SKILL_FILE_BYTES, "Promoted skill");
				if (!isPromotedFrontmatter(content)) return false;
				const digest = computeSkillDigest(content);
				if (expectedDigest !== undefined && digest !== expectedDigest) return false;
				mkdirSync(this.archiveDir, { recursive: true });
				const to = join(this.archiveDir, name);
				if (expectedDigest === undefined) {
					if (existsSync(to)) {
						if (readdirSync(to).length !== 0) return false;
						rmdirSync(to);
					}
					renameSync(from, to);
				} else {
					if (existsSync(to)) {
						const entries = readdirSync(to);
						if (entries.some((entry) => entry !== DEFINITION_ARCHIVE_MARKER)) return false;
						if (entries.length > 0 && definitionArchiveDigest(to, name) !== digest) return false;
					} else {
						mkdirSync(to);
					}
					// The marker precedes the move so interrupted publication never looks like a whole-directory archive.
					writeFileAtomicSync(join(to, DEFINITION_ARCHIVE_MARKER), JSON.stringify({ version: 1, name, digest }), {
						mode: 0o600,
					});
					renameSync(canonicalFile, join(to, "SKILL.md"));
				}
				this.recordDecision({ name, action: "archive", decision: "applied", reason: "archived" });
				return true;
			});
		} catch (error) {
			logFailure("archiveSkill", error);
			return false;
		}
	}
	restoreSkill(name: string): boolean {
		try {
			return withFileLockSync(this.skillsDir, () => this.restoreSkillLocked(name), { retries: 0, realpath: true });
		} catch (error) {
			logFailure("restoreSkill", error);
			return false;
		}
	}
	private restoreSkillLocked(name: string): boolean {
		try {
			const from = join(this.archiveDir, name);
			const to = join(this.skillsDir, name);
			const file = join(from, "SKILL.md");
			if (!existsSync(file)) return false;
			return withSkillDefinitionLock(file, this.skillsDir, (canonicalFile) => {
				const definitionDigest = definitionArchiveDigest(from, name);
				if (definitionDigest === undefined) {
					if (existsSync(to)) return false;
					renameSync(from, to);
				} else {
					if (readdirSync(from).some((entry) => entry !== DEFINITION_ARCHIVE_MARKER && entry !== "SKILL.md"))
						return false;
					if (
						computeSkillDigest(readBoundedTextFileSync(canonicalFile, MAX_SKILL_FILE_BYTES, "Archived skill")) !==
						definitionDigest
					)
						return false;
					mkdirSync(to, { recursive: true });
					const restored = withSkillDefinitionLock(join(to, "SKILL.md"), this.skillsDir, (destination) => {
						if (existsSync(destination)) return false;
						renameSync(canonicalFile, destination);
						return true;
					});
					if (!restored) return false;
					try {
						unlinkSync(join(from, DEFINITION_ARCHIVE_MARKER));
						rmdirSync(from);
					} catch {
						/* Restoration already completed; leftover empty archive metadata cannot authorize replay. */
					}
				}
				this.recordDecision({ name, action: "archive", decision: "rejected", reason: "restored by user" });
				this.recordUse(name, Date.now());
				return true;
			});
		} catch (error) {
			logFailure("restoreSkill", error);
			return false;
		}
	}
	loadPromotedSkills(usage: UsageMap = this.loadUsage()): PromotedSkillInfo[] {
		const out: PromotedSkillInfo[] = [];
		let entries: string[];
		try {
			entries = readdirSync(this.skillsDir);
		} catch (error) {
			if (!isEnoent(error)) logFailure("loadPromotedSkills", error);
			return out;
		}
		for (const name of entries) {
			if (name.startsWith(".")) continue;
			const file = join(this.skillsDir, name, "SKILL.md");
			let raw: string;
			let createdMs = 0;
			try {
				raw = readFileSync(file, "utf-8");
				createdMs = statSync(file).birthtimeMs || statSync(file).mtimeMs;
			} catch (error) {
				if (!isEnoent(error)) logFailure("read promoted skill", error);
				continue;
			}
			if (!isPromotedFrontmatter(raw)) continue;
			const u = Object.hasOwn(usage, name) ? usage[name] : { lastUsedMs: 0, useCount: 0 };
			out.push({
				name,
				createdMs,
				lastUsedMs: u.lastUsedMs,
				useCount: u.useCount,
				keywords: tokenize(raw.slice(0, KEYWORD_SOURCE_CAP)),
			});
		}
		return out;
	}
	private loadUsageStrict(): { ok: true; usage: UsageMap } | { ok: false } {
		try {
			const parsed: unknown = JSON.parse(readFileSync(this.usageFile, "utf-8"));
			if (!isPlainRecord(parsed)) throw new Error("invalid usage map");
			const usage: UsageMap = Object.create(null);
			for (const [key, value] of Object.entries(parsed)) {
				if (!isUsageRecord(value)) throw new Error(`invalid usage entry: ${key}`);
				usage[key] = value;
			}
			return { ok: true, usage };
		} catch (error) {
			if (isEnoent(error)) return { ok: true, usage: Object.create(null) };
			logFailure("loadUsage", error);
			return { ok: false };
		}
	}
	private loadUsage(): UsageMap {
		const loaded = this.loadUsageStrict();
		return loaded.ok ? loaded.usage : Object.create(null);
	}
}
/** True if a SKILL.md's YAML frontmatter declares `promoted: true` (reflection-generated). */
export function isPromotedFrontmatter(content: string): boolean {
	const fm = content.match(/^---\n([\s\S]*?)\n---/);
	return !!fm && /^\s*promoted\s*:\s*true\s*$/im.test(fm[1]);
}
