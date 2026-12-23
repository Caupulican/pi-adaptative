import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ActiveSessionContext, AgentSessionRuntimeResource } from "../../core/agent-session-runtime.ts";
import type { CiStatusSource, CiStatusView } from "../../core/ci-status-view.ts";
import type { CiFailureEvidenceReader } from "../../core/proactivity/act-ahead-record.ts";
import type { GithubWatchReader } from "../../core/watches/github-watch-source.ts";
import { IndependentObserverSet } from "../../kernel/observer-dispatch.ts";
import { HostEventSessionResource } from "../host-event-session-resource.ts";
import { createCiHostRuntime } from "./ci-host-event-source.ts";
import { CI_WORKFLOW, sameCiWorkflow } from "./ci-provider.ts";
import { type CiGitPaths, ciDiagnostic, readCiStatusView, resolveCiGitPathsAsync } from "./ci-status-record.ts";
import { CiWorkflowTriggers } from "./ci-workflow-triggers.ts";
import { createCiCommandPort } from "./github-actions-ci-provider.ts";
import { GithubWatchHostReader } from "./github-watch-reader.ts";

const STATUS_CACHE_MS = 1000;
const MAX_MULTI_REPO_CHILDREN = 16;

function discoverChildCiRepos(parentCwd: string): string[] {
	try {
		return readdirSync(parentCwd, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith("."))
			.map((entry) => join(parentCwd, entry.name))
			.filter((dir) => existsSync(join(dir, ".git")) && existsSync(join(dir, ".github", "workflows", CI_WORKFLOW)));
	} catch {
		return [];
	}
}

function probeCommit(
	root: string,
	sha: string,
	cache: Map<string, boolean | Promise<boolean>>,
	onFound: () => void,
): boolean | Promise<boolean> {
	const key = `${root}\0${sha}`;
	const known = cache.get(key);
	if (known !== undefined) return known;
	const pending = new Promise<boolean>((resolve) => {
		execFile("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root, timeout: 5_000 }, (err) => {
			const found = !err;
			cache.set(key, found);
			if (found) onFound();
			resolve(found);
		});
	});
	cache.set(key, pending);
	return pending;
}

/**
 * The interactive host owns process/network discovery and publishes only typed facts to the core.
 * The footer verdict reads the local status record alone: it needs no provider, network or source.
 */
export class CiSessionResource implements AgentSessionRuntimeResource, CiStatusSource {
	private readonly events: HostEventSessionResource;
	private readonly listeners = new IndependentObserverSet<() => void>();
	private readonly onDiagnostic: (message: string) => void;
	private paths: CiGitPaths | undefined;
	private statusCache?: { at: number; view: CiStatusView | undefined };

	constructor(onDiagnostic: (message: string) => void) {
		this.onDiagnostic = onDiagnostic;
		this.events = new HostEventSessionResource({
			openSink: (session, signal) => session.backgroundLanes.openHostEventSession(signal),
			createSources: async (session, active, signal) => {
				const cwd = active.sessionManager.getCwd();
				const paths = await resolveCiGitPathsAsync(cwd, signal);
				signal.throwIfAborted();
				this.setPaths(paths);
				signal.addEventListener("abort", () => this.setPaths(undefined), { once: true });
				const watches = session.backgroundLanes.githubWatches;
				const ciEnabled = active.services.settingsManager.getProactivitySettings().ciEvents;
				const attachRepo = async (
					repoCwd: string,
					repoPaths: CiGitPaths,
					filterShas: (shas: readonly string[]) => readonly string[],
					provideEvidence: (ev: CiFailureEvidenceReader) => () => void,
					existing?: {
						commands: ReturnType<typeof createCiCommandPort>;
						reader: GithubWatchHostReader;
					},
					multiRepo?: { connectionScope: string },
				) => {
					const repoCommands = existing?.commands ?? createCiCommandPort(repoCwd, onDiagnostic);
					const repoReader = existing?.reader ?? new GithubWatchHostReader(repoCommands);
					const runtime = await createCiHostRuntime({
						cwd: repoCwd,
						paths: repoPaths,
						signal,
						onDiagnostic,
						...(multiRepo ? { connectionScope: multiRepo.connectionScope, suppressPassiveNotices: true } : {}),
						getSubscribedSubjects: () => [
							...session.backgroundLanes.getHostEventSubjects(),
							...repoReader.ciSubjects(filterShas(watches.ciShas())),
						],
						subscribeSubjects: (listener) => {
							const stops = [
								session.backgroundLanes.subscribeOrchestrationStore(listener),
								watches.subscribe(listener),
								repoReader.subscribe(listener),
							];
							return () => {
								for (const stop of stops) stop();
							};
						},
						getGithubInterests: () => session.backgroundLanes.getGithubInterests(),
						subscribeGithubInterests: (listener) => session.backgroundLanes.subscribeRoutineDefinitions(listener),
						provideFailureEvidence: provideEvidence,
					});
					signal.throwIfAborted();
					return runtime ? { runtime, repoCommands, repoReader } : undefined;
				};
				const followRepo = (
					repoPaths: CiGitPaths,
					repoCommands: ReturnType<typeof createCiCommandPort>,
					repoReader: GithubWatchHostReader,
				) => {
					signal.addEventListener(
						"abort",
						watches.followCi(new CiWorkflowTriggers(repoCommands), {
							root: repoPaths.root,
							matchesIdentity: (identity) => {
								const repo = repoReader.currentCiRepository();
								return repo !== undefined && sameCiWorkflow(repo, identity);
							},
						}),
						{ once: true },
					);
				};
				if (paths) {
					const commands = createCiCommandPort(cwd, onDiagnostic);
					const reader = new GithubWatchHostReader(commands);
					signal.addEventListener("abort", watches.provideReader(reader), { once: true });
					if (!ciEnabled) return [];
					const attached = await attachRepo(
						cwd,
						paths,
						(shas) => shas,
						(ev) => session.backgroundLanes.provideCiFailureEvidence(ev),
						{ commands, reader },
					);
					if (!attached) return [];
					signal.addEventListener(
						"abort",
						attached.runtime.subscribeStatus(() => this.notify()),
						{ once: true },
					);
					followRepo(paths, attached.repoCommands, attached.repoReader);
					return [attached.runtime.source];
				}
				const fallbackReader = new GithubWatchHostReader(createCiCommandPort(cwd, onDiagnostic));
				const children = ciEnabled ? discoverChildCiRepos(cwd) : [];
				if (children.length === 0) {
					signal.addEventListener("abort", watches.provideReader(fallbackReader), { once: true });
					return [];
				}
				const commitCache = new Map<string, boolean | Promise<boolean>>();
				const ownsCommit = (root: string, sha: string) =>
					probeCommit(root, sha, commitCache, () => watches.changed()) === true;
				const repoEntries: Array<{ root: string; reader: GithubWatchHostReader }> = [];
				const evidenceReaders: CiFailureEvidenceReader[] = [];
				const sources = [];
				const resolvedChildren: CiGitPaths[] = [];
				for (const childDir of children) {
					const childPaths = await resolveCiGitPathsAsync(childDir, signal);
					signal.throwIfAborted();
					if (childPaths) resolvedChildren.push(childPaths);
				}
				resolvedChildren.sort((a, b) => {
					const aMain = a.gitDir === a.commonDir ? 0 : 1;
					const bMain = b.gitDir === b.commonDir ? 0 : 1;
					return aMain - bMain || a.root.localeCompare(b.root);
				});
				const usedLabels = new Set<string>();
				const uniqueRepoLabel = (root: string): string => {
					const base = basename(root) || root;
					let label = base;
					for (let n = 2; usedLabels.has(label); n++) label = `${base}-${n}`;
					usedLabels.add(label);
					return label;
				};
				const attachedByStatusDir = new Map<
					string,
					{ attached: NonNullable<Awaited<ReturnType<typeof attachRepo>>>; roots: string[] }
				>();
				for (const childPaths of resolvedChildren.slice(0, MAX_MULTI_REPO_CHILDREN)) {
					const shared = attachedByStatusDir.get(childPaths.statusDir);
					if (shared) {
						shared.roots.push(childPaths.root);
						repoEntries.push({ root: childPaths.root, reader: shared.attached.repoReader });
						followRepo(childPaths, shared.attached.repoCommands, shared.attached.repoReader);
						continue;
					}
					const roots = [childPaths.root];
					const attached = await attachRepo(
						childPaths.root,
						childPaths,
						(shas) => shas.filter((sha) => roots.some((root) => ownsCommit(root, sha))),
						(ev) => {
							evidenceReaders.push(ev);
							return () => {
								const index = evidenceReaders.indexOf(ev);
								if (index >= 0) evidenceReaders.splice(index, 1);
							};
						},
						undefined,
						{ connectionScope: `ci:${uniqueRepoLabel(childPaths.root)}` },
					);
					if (!attached) continue;
					attachedByStatusDir.set(childPaths.statusDir, { attached, roots });
					repoEntries.push({ root: childPaths.root, reader: attached.repoReader });
					followRepo(childPaths, attached.repoCommands, attached.repoReader);
					attached.repoReader.primeCiRepository();
					sources.push(attached.runtime.source);
				}
				if (sources.length === 0) {
					signal.addEventListener("abort", watches.provideReader(fallbackReader), { once: true });
					return [];
				}
				signal.addEventListener(
					"abort",
					session.backgroundLanes.provideCiFailureEvidence(async (event, evSignal) => {
						for (const ev of evidenceReaders) {
							const found = await ev(event, evSignal);
							if (found !== undefined) return found;
						}
						return undefined;
					}),
					{ once: true },
				);
				const compositeReader: GithubWatchReader = {
					observe: (repo, items, obsSignal) => fallbackReader.observe(repo, items, obsSignal),
					observeCi: async (sha, carried, obsSignal) => {
						let owner = fallbackReader;
						for (const entry of repoEntries) {
							if (await probeCommit(entry.root, sha, commitCache, () => watches.changed())) {
								owner = entry.reader;
								break;
							}
						}
						return owner.observeCi(sha, carried, obsSignal);
					},
					failedCiJob: async (identity, jobSignal) =>
						(
							repoEntries.find((entry) => {
								const repo = entry.reader.currentCiRepository();
								return repo !== undefined && sameCiWorkflow(repo, identity);
							})?.reader ?? fallbackReader
						).failedCiJob(identity, jobSignal),
					runsCreatedSince: (repo, since, narrow, listSignal) =>
						fallbackReader.runsCreatedSince(repo, since, narrow, listSignal),
					releasedBefore: (repo, tag, since, relSignal) =>
						fallbackReader.releasedBefore(repo, tag, since, relSignal),
				};
				signal.addEventListener("abort", watches.provideReader(compositeReader), { once: true });
				return sources;
			},
		});
	}

	readStatus(): CiStatusView | undefined {
		if (!this.paths) return undefined;
		const now = Date.now();
		if (this.statusCache && now - this.statusCache.at < STATUS_CACHE_MS) return this.statusCache.view;
		this.statusCache = { at: now, view: readCiStatusView(this.paths, now) };
		return this.statusCache.view;
	}

	subscribeStatus(listener: () => void): () => void {
		return this.listeners.subscribe(listener);
	}

	/** Session activation never waits for git, the provider or the network, and never fails on them. */
	start(session: AgentSession, active: ActiveSessionContext): Promise<void> {
		void this.events.start(session, active).catch((error: unknown) => {
			this.onDiagnostic(`CI event source inactive: ${ciDiagnostic(error)}`);
		});
		return Promise.resolve();
	}

	stop(): Promise<void> {
		return this.events.stop();
	}

	private setPaths(paths: CiGitPaths | undefined): void {
		this.paths = paths;
		this.notify();
	}

	private notify(): void {
		this.statusCache = undefined;
		this.listeners.notify(
			(listener) => listener(),
			(error) => this.onDiagnostic(`CI status observer failed: ${String(error).slice(0, 512)}`),
		);
	}
}
