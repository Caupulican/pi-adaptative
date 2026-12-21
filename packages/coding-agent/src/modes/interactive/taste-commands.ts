/**
 * `/taste`: the owner's learned taste (how they want code and other work products written) as Markdown, on screen or in
 * a file. It reads accepted `taste` records through the owner's knowledge controls; changes stay with `/knowledge`.
 * It also holds the owner's decisions on proposals: a proposal is a candidate fact that waits, and only
 * `/taste accept` states it, by the owner's own command, after the owner confirms its exact text.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { KnowledgeOwnerControls } from "../../core/memory/knowledge-admission.ts";
import type { KnowledgeProposal } from "../../core/memory/knowledge-proposal-journal.ts";
import {
	isKnowledgePrefix,
	type KnowledgeKind,
	type KnowledgeRecord,
	MAX_KNOWLEDGE_PAGE_SIZE,
} from "../../core/memory/knowledge-record.ts";
import { isSha256Hex } from "../../core/util/value-guards.ts";
import { isRelativeLabel } from "../../kernel/utils/paths.ts";
import { bounded, confirmKnowledgeChange, type KnowledgeCommandHost } from "./knowledge-commands.ts";

export interface TasteCommandHost extends KnowledgeCommandHost {
	/** The working directory a relative export path is held inside. */
	readonly cwd: string;
}

export const TASTE_COMMAND_USAGE =
	"/taste [<after-id>] · /taste export [path] · /taste proposals · /taste accept <id> · /taste reject <id>";

const TASTE_PAGE = 20;
const TASTE_KIND = "taste";
const SHORT_ID = 8;
const DEFAULT_EXPORT_PATH = ".pi/taste.md";
function basisWords(record: KnowledgeRecord): string {
	const words = interfaceText().knowledgeCommands.taste;
	return record.basis === "explicit" ? words.basisStated : words.basisInferred;
}

function bullet(controls: KnowledgeOwnerControls, record: KnowledgeRecord): string {
	const words = interfaceText().knowledgeCommands.taste;
	const sources = controls.store.sourceCount(record.id);
	return words.bullet(
		bounded(record.text, 400),
		basisWords(record),
		words.sourceCount(sources),
		record.lastEvidencedAt.slice(0, 10),
		record.id.slice(0, SHORT_ID),
	);
}

function section(controls: KnowledgeOwnerControls, heading: string, records: readonly KnowledgeRecord[]): string[] {
	if (records.length === 0) return [];
	const bySubject = new Map<string, KnowledgeRecord[]>();
	for (const record of records) {
		const subject = bounded(record.subject, 80);
		bySubject.set(subject, [...(bySubject.get(subject) ?? []), record]);
	}
	return [
		`## ${heading}`,
		"",
		...[...bySubject].flatMap(([subject, group]) => [
			`### ${subject}`,
			"",
			...group.map((record) => bullet(controls, record)),
			"",
		]),
	];
}

function markdown(controls: KnowledgeOwnerControls, records: readonly KnowledgeRecord[]): string {
	const words = interfaceText().knowledgeCommands.taste;
	const project = records.filter((record) => record.scope.project !== "");
	const global = records.filter((record) => record.scope.project === "");
	return [
		words.title,
		"",
		...section(controls, words.projectHeading, project),
		...section(controls, words.globalHeading, global),
	]
		.join("\n")
		.trimEnd();
}

function page(controls: KnowledgeOwnerControls, after: string | undefined, limit: number): KnowledgeRecord[] {
	return controls.store.list(controls.scope, { kind: "taste", after, limit });
}

function allRecords(controls: KnowledgeOwnerControls): KnowledgeRecord[] {
	const records: KnowledgeRecord[] = [];
	for (let after: string | undefined; ; after = records.at(-1)!.id) {
		const next = page(controls, after, MAX_KNOWLEDGE_PAGE_SIZE);
		records.push(...next);
		if (next.length < MAX_KNOWLEDGE_PAGE_SIZE) return records;
	}
}

/** A relative path stays inside the working directory; an absolute path is the owner's explicit choice. */
function exportTarget(cwd: string, requested: string | undefined): string | undefined {
	const target = resolve(cwd, requested ?? DEFAULT_EXPORT_PATH);
	if (isAbsolute(requested ?? "")) return target;
	const inside = relative(resolve(cwd), target);
	return inside && isRelativeLabel(inside) ? target : undefined;
}

function exportCommand(host: TasteCommandHost, controls: KnowledgeOwnerControls, requested: string | undefined): void {
	const words = interfaceText().knowledgeCommands.taste;
	const target = exportTarget(host.cwd, requested);
	if (!target) {
		host.showError(words.exportRelativePath);
		return;
	}
	const records = allRecords(controls);
	const body = records.length === 0 ? words.empty : markdown(controls, records);
	const header = words.exportHeader(new Date().toISOString().slice(0, 10));
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, `${header}\n\n${body}\n`);
	host.showStatus(words.exported(target));
}

function isTaste(proposal: KnowledgeProposal): boolean {
	return proposal.kind === TASTE_KIND;
}

function proposalBlock(proposal: KnowledgeProposal): string {
	const words = interfaceText().knowledgeCommands.taste;
	const content = proposal.content!;
	const evidence = content.evidence.map((entry) => `  - \`${bounded(entry.ref, 80)}\` ${bounded(entry.note, 200)}`);
	const scope = proposal.project ? words.proposalScopeProject : words.proposalScopeGlobal;
	return [
		words.proposalHead(bounded(content.text, 400), proposal.id.slice(0, SHORT_ID)),
		words.proposalMeta(scope, bounded(proposal.origin, 60), proposal.offeredAt.slice(0, 10)),
		...(evidence.length ? [words.proposalEvidence, ...evidence] : []),
	].join("\n");
}

export function proposalsText(controls: KnowledgeOwnerControls, tasteOnly = true): string {
	const words = interfaceText().knowledgeCommands.taste;
	const pending = controls.store.proposals.listPending(controls.scope.project);
	const filtered = tasteOnly ? pending.filter(isTaste) : pending;
	if (filtered.length === 0) return words.noProposals;
	return [words.proposalsTitle, "", words.proposalsIntro, "", ...filtered.map(proposalBlock)].join("\n");
}

/** One proposal by id prefix, still pending; an unknown, ambiguous or decided one is an error that changes nothing. */
function pendingProposal(
	controls: KnowledgeOwnerControls,
	token: string | undefined,
	tasteOnly = true,
): KnowledgeProposal | string {
	const words = interfaceText().knowledgeCommands.taste;
	if (!token || !isKnowledgePrefix(token)) return words.needProposalId;
	const found = controls.store.proposals.resolve(controls.scope.project, token);
	if (found.length === 0) return words.noProposalStartsWith(token);
	if (found.length > 1) return words.ambiguousProposal(token);
	const [proposal] = found;
	if (tasteOnly && !isTaste(proposal!)) return words.notTasteProposal(token.slice(0, SHORT_ID));
	return proposal!.status === "pending" ? proposal! : words.alreadyDecided(token.slice(0, SHORT_ID), proposal!.status);
}

function requirePendingProposal(
	host: KnowledgeCommandHost,
	controls: KnowledgeOwnerControls,
	token: string | undefined,
	tasteOnly: boolean,
) {
	const proposal = pendingProposal(controls, token, tasteOnly);
	if (typeof proposal !== "string") return proposal;
	host.showError(proposal);
	return undefined;
}

export async function acceptProposalCommand(
	host: KnowledgeCommandHost,
	controls: KnowledgeOwnerControls,
	command: string,
	token: string | undefined,
	tasteOnly = true,
): Promise<void> {
	const words = interfaceText().knowledgeCommands.taste;
	const proposal = requirePendingProposal(host, controls, token, tasteOnly);
	if (!proposal) return;
	const content = proposal.content!;
	const scope = proposal.project ? "project" : "global";
	const confirmed = await confirmKnowledgeChange(host, command, words.acceptTitle, () =>
		words.acceptQuestion(
			proposal.kind,
			scope === "project" ? words.scopeProject : words.scopeEveryProject,
			bounded(content.text, 400),
		),
	);
	if (!confirmed) return;
	// The dialog can stay open while another session decides the same proposal.
	const current = pendingProposal(controls, proposal.id, tasteOnly);
	if (typeof current === "string") {
		host.showError(words.unchanged(current));
		return;
	}
	// Fact first, mark second: the same statement in the same scope is one operation, so repeating this command after
	// a crash between the two replays the fact's receipt and then marks the proposal.
	const outcome = controls.command({
		action: "state",
		kind: (tasteOnly ? TASTE_KIND : proposal.kind) as KnowledgeKind,
		scope,
		subject: content.subject,
		key: content.key,
		text: content.text,
		command,
	});
	if (outcome.status === "held") {
		host.showError(words.held(outcome.reason));
		return;
	}
	controls.store.proposals.decide(proposal.id, "accepted");
	host.showStatus(words.accepted(proposal.id.slice(0, SHORT_ID), outcome.id.slice(0, SHORT_ID)));
}

export function rejectProposalCommand(
	host: KnowledgeCommandHost,
	controls: KnowledgeOwnerControls,
	token: string | undefined,
	tasteOnly = true,
): void {
	const words = interfaceText().knowledgeCommands.taste;
	const proposal = requirePendingProposal(host, controls, token, tasteOnly);
	if (!proposal) return;
	controls.store.proposals.decide(proposal.id, "rejected");
	host.showStatus(words.rejected(proposal.id.slice(0, SHORT_ID)));
}

const acceptCommand = acceptProposalCommand;
const rejectCommand = rejectProposalCommand;

export async function handleTasteCommand(host: TasteCommandHost, text: string): Promise<void> {
	const args = text
		.replace(/^\/taste\b/, "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	const controls = host.session.memoryOperator.getKnowledgeOwnerControls();
	if (!controls) {
		host.showError(interfaceText().knowledgeCommands.taste.unavailable);
		return;
	}
	try {
		if (args[0] === "export" && args.length <= 2) {
			exportCommand(host, controls, args[1]);
			return;
		}
		if (args[0] === "proposals" && args.length === 1) {
			host.showText(proposalsText(controls));
			return;
		}
		if ((args[0] === "accept" || args[0] === "reject") && args.length === 2) {
			if (args[0] === "accept") await acceptCommand(host, controls, text.trim(), args[1]);
			else rejectCommand(host, controls, args[1]);
			return;
		}
		const after = args[0];
		if (args.length > 1 || (after !== undefined && !isSha256Hex(after))) {
			host.showError(TASTE_COMMAND_USAGE);
			return;
		}
		const records = page(controls, after, TASTE_PAGE);
		if (records.length === 0) {
			host.showText(
				after ? interfaceText().knowledgeCommands.taste.noMore : interfaceText().knowledgeCommands.taste.empty,
			);
			return;
		}
		host.showText(
			[
				markdown(controls, records),
				...(records.length === TASTE_PAGE
					? [interfaceText().knowledgeCommands.taste.more(records.at(-1)!.id)]
					: []),
			].join("\n"),
		);
	} catch (error) {
		host.showError(
			interfaceText().knowledgeCommands.taste.failed(error instanceof Error ? error.message : String(error)),
		);
	}
}
