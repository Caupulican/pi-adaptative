/**
 * Deterministic Candidate Discovery for Semantic Deduplication.
 * Implements S1A-203..S1A-207, S1A-214, S1A-215, and PH-134..PH-139.
 * Bounded candidate limit: 12.
 */

import type { ResponsibilityRegistry } from "./responsibility-registry.ts";
import type { ResponsibilityCandidate, ResponsibilityStatement } from "./types.ts";

export const CANDIDATE_LIMIT = 12;

export interface CandidateDiscoveryCoverage {
	readonly attemptedMethods: readonly string[];
	readonly succeededMethods: readonly string[];
	readonly failures: readonly { readonly method: string; readonly error: string }[];
	readonly candidateCount: number;
	readonly coverageClass: "full" | "degraded" | "failed";
}

export interface DiscoveredCandidates extends Array<ResponsibilityCandidate> {
	readonly coverage: CandidateDiscoveryCoverage;
}

export interface CandidateDiscoveryDeps {
	readonly registry: ResponsibilityRegistry;
	readonly codeSearcher?: {
		searchKeywords(keywords: readonly string[]): Promise<readonly { file: string; line: number; snippet: string }[]>;
	};
	readonly cloneChecker?: {
		findClones(location: string, content?: string): Promise<readonly { targetFile: string; similarity: number }[]>;
	};
	readonly symbolGraph?: {
		findReferences(symbol: string): Promise<readonly { file: string; line: number }[]>;
	};
	readonly astAnalyzer?: {
		findStructuralMatches(signature: string): Promise<readonly { file: string; matchType: string }[]>;
	};
	readonly semanticIndex?: {
		searchSemantic(query: string): Promise<readonly { id: string; text: string; score: number }[]>;
	};
}

interface DiscoverySource {
	readonly method: string;
	readonly matchMethod: ResponsibilityCandidate["matchMethod"];
	readonly needsSymbols?: boolean;
	discover(
		proposed: ResponsibilityStatement,
		symbols: readonly string[],
		add: (
			id: string,
			statement: string,
			locations: readonly string[],
			score: number,
			compact: Record<string, unknown>,
		) => void,
	): void | Promise<void>;
}

const REGISTRY = "responsibility_registry";

export class CandidateDiscoveryService {
	private readonly sources: readonly DiscoverySource[];
	readonly discoveryMethods: readonly string[];

	constructor({
		registry,
		codeSearcher,
		cloneChecker,
		symbolGraph,
		astAnalyzer,
		semanticIndex,
	}: CandidateDiscoveryDeps) {
		const sources: DiscoverySource[] = [
			{
				method: REGISTRY,
				matchMethod: REGISTRY,
				discover({ statement, targetLocation }, _symbols, add) {
					for (const rec of registry.findCandidates(statement, targetLocation)) {
						add(rec.responsibility_id, rec.statement, rec.owner_locations, 0.95, {
							statement: rec.statement,
							locations: rec.owner_locations,
							source_revision: rec.source_revision,
						});
					}
				},
			},
		];
		if (codeSearcher)
			sources.push({
				method: "repo_search",
				matchMethod: "repo_search",
				needsSymbols: true,
				async discover(_proposed, symbols, add) {
					for (const { file, line, snippet } of await codeSearcher.searchKeywords(symbols.slice(0, 4))) {
						add(`search_${file}_${line}`, snippet, [file], 0.8, { file, line, snippet });
					}
				},
			});
		if (cloneChecker)
			sources.push({
				method: "textual_clone",
				matchMethod: "textual_clone",
				async discover({ targetLocation }, _symbols, add) {
					for (const { targetFile, similarity } of await cloneChecker.findClones(targetLocation)) {
						add(
							`clone_${targetFile}`,
							`Textual clone in ${targetFile} with similarity ${similarity}`,
							[targetFile],
							similarity,
							{ targetFile, similarity },
						);
					}
				},
			});
		if (symbolGraph)
			sources.push({
				method: "symbol_graph",
				matchMethod: "symbol_reference",
				needsSymbols: true,
				async discover(_proposed, symbols, add) {
					for (const symbol of symbols.slice(0, 2)) {
						for (const { file, line } of await symbolGraph.findReferences(symbol)) {
							add(`sym_${file}_${line}`, `Symbol reference '${symbol}' in ${file}`, [file], 0.75, {
								file,
								line,
								symbol,
							});
						}
					}
				},
			});
		if (astAnalyzer)
			sources.push({
				method: "structural_ast",
				matchMethod: "structural_fingerprint",
				async discover({ statement }, _symbols, add) {
					for (const { file, matchType } of await astAnalyzer.findStructuralMatches(statement)) {
						add(`ast_${file}`, `Structural AST match (${matchType}) in ${file}`, [file], 0.85, {
							file,
							matchType,
						});
					}
				},
			});
		if (semanticIndex)
			sources.push({
				method: "semantic_index",
				matchMethod: "repo_search",
				async discover({ statement }, _symbols, add) {
					for (const { id, text, score } of await semanticIndex.searchSemantic(statement)) {
						add(`sem_${id}`, text, [], score, { text, score });
					}
				},
			});
		this.sources = sources;
		this.discoveryMethods = Object.freeze(sources.map(({ method }) => method));
	}

	async findCandidates(proposed: ResponsibilityStatement): Promise<DiscoveredCandidates> {
		const candidates = new Map<string, ResponsibilityCandidate>();
		const attemptedMethods: string[] = [];
		const succeededMethods: string[] = [];
		const failures: { method: string; error: string }[] = [];
		let symbols: string[] | undefined;

		// Preserve source order for tied scores and keep earlier hits even if a later symbol lookup fails.
		for (const source of this.sources) {
			if (source.needsSymbols) {
				symbols ??= proposed.statement
					.toLowerCase()
					.split(/\W+/)
					.filter(
						(word) =>
							word.length > 2 &&
							!["the", "and", "for", "only", "when", "with", "from", "that", "this"].includes(word),
					);
				if (!symbols.length) continue;
			}
			const { method, matchMethod } = source;
			attemptedMethods.push(method);
			try {
				const pending = source.discover(proposed, symbols ?? [], (id, statement, locations, score, compact) => {
					if (method !== REGISTRY && candidates.has(id)) return;
					candidates.set(id, { id, statement, locations, score, matchMethod, compact: { id, ...compact } });
				});
				if (pending) await pending;
				succeededMethods.push(method);
			} catch (error) {
				failures.push({ method, error: error instanceof Error ? error.message : String(error) });
			}
		}

		const sorted = [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, CANDIDATE_LIMIT);
		const coverage: CandidateDiscoveryCoverage = {
			attemptedMethods,
			succeededMethods,
			failures,
			candidateCount: sorted.length,
			coverageClass: !succeededMethods.length
				? "failed"
				: failures.length || !succeededMethods.some((method) => method !== REGISTRY)
					? "degraded"
					: "full",
		};
		return Object.assign(sorted, { coverage });
	}
}
