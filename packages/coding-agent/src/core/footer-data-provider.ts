import { type ExecFileException, execFile, spawnSync } from "child_process";
import { existsSync, type FSWatcher, readFileSync, type Stats, unwatchFile, watchFile } from "fs";
import { dirname, join } from "path";
import type { ReadonlyFooterDataProvider } from "../kernel/footer-data-contract.ts";
import { IndependentObserverSet } from "../kernel/observer-dispatch.ts";
import { findRepositoryGitPaths } from "../kernel/path-scope.ts";
import { closeWatcher, FS_WATCH_RETRY_DELAY_MS, watchWithErrorHandler } from "../utils/fs-watch.ts";
import { type AutonomyStatusSnapshot, formatAutonomyStatus } from "./autonomy/status.ts";

type GitPaths = {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
};

function findGitPaths(cwd: string): GitPaths | null {
	const repo = findRepositoryGitPaths(cwd);
	if (!repo?.commonDir) return null;
	const headPath = join(repo.gitDirs[0], "HEAD");
	return existsSync(headPath) ? { repoDir: repo.root, commonGitDir: repo.commonDir, headPath } : null;
}

const BRANCH_ARGS = ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"];

/** Ask git for the current branch. Display HEAD when Git cannot name the branch. */
function resolveBranchWithGitSync(repoDir: string): string {
	const result = spawnSync("git", BRANCH_ARGS, {
		cwd: repoDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 2_000,
	});
	const branch = result.status === 0 ? result.stdout.trim() : "";
	return branch || "HEAD";
}

/** Ask git for the current branch asynchronously. Display HEAD when Git cannot name the branch. */
function resolveBranchWithGitAsync(repoDir: string): Promise<string | null> {
	return new Promise<string>((resolvePromise) => {
		execFile(
			"git",
			BRANCH_ARGS,
			{
				cwd: repoDir,
				encoding: "utf8",
				timeout: 2_000,
			},
			(error: ExecFileException | null, stdout: string) => resolvePromise(error ? "HEAD" : stdout.trim() || "HEAD"),
		);
	}).catch(() => null);
}

function isWslEnvironment(): boolean {
	return process.platform === "linux" && !!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
}

function isWindowsMountedRepoPath(repoDir: string): boolean {
	return /^\/mnt\/[a-z](?:\/|$)/i.test(repoDir);
}

function shouldPollGitHead(repoDir: string): boolean {
	return isWslEnvironment() && isWindowsMountedRepoPath(repoDir);
}

function readHeadBranch<T>(paths: GitPaths | null, reftable: (repoDir: string) => T): string | null | T {
	if (!paths) return null;
	try {
		const content = readFileSync(paths.headPath, "utf8").trim();
		const branch = content.startsWith("ref: refs/heads/") ? content.slice(16) : "HEAD";
		return branch === ".invalid" ? reftable(paths.repoDir) : branch;
	} catch {
		return null;
	}
}

/**
 * Provides git branch and extension statuses - data not otherwise accessible to extensions.
 * Token stats, model info available via ctx.sessionManager and ctx.model.
 */
export class FooterDataProvider implements ReadonlyFooterDataProvider {
	private cwd: string;
	private static readonly WATCH_DEBOUNCE_MS = 500;

	private readonly statusChanges = new IndependentObserverSet<() => void>();
	private extensionStatuses = new Map<string, string>();
	private cachedBranch: string | null | undefined = undefined;
	private autonomyStatus: string | undefined;
	private gitPaths: GitPaths | null;
	private headWatcher: FSWatcher | null = null;
	private headWatchFilePath: string | null = null;
	private readonly onGitFileChange = (current: Stats, previous: Stats) => {
		if (
			current.mtimeMs !== previous.mtimeMs ||
			current.ctimeMs !== previous.ctimeMs ||
			current.size !== previous.size
		)
			this.scheduleRefresh();
	};
	private reftableWatcher: FSWatcher | null = null;
	private reftableTablesListWatcher: FSWatcher | null = null;
	private reftableTablesListPath: string | null = null;
	private branchChangeCallbacks = new Set<() => void>();
	private availableProviderCount = 0;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private gitWatcherRetryTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshInFlight = false;
	private refreshPending = false;
	private disposed = false;
	private readonly watchGit: boolean;

	constructor(cwd: string, options: { watchGit?: boolean } = {}) {
		this.cwd = cwd;
		this.watchGit = options.watchGit ?? true;
		this.gitPaths = findGitPaths(cwd);
		this.setupGitWatcher();
	}

	onStatusChange(listener: () => void): () => void {
		return this.statusChanges.subscribe(listener);
	}

	private statusChanged(): void {
		this.statusChanges.notify(
			(listener) => listener(),
			() => {},
		);
	}

	getAutonomyStatus(): string | undefined {
		return this.autonomyStatus;
	}

	setAutonomyStatusSnapshot(snapshot: AutonomyStatusSnapshot | undefined): void {
		const previous = this.autonomyStatus;
		if (snapshot === undefined) {
			this.autonomyStatus = undefined;
		} else {
			// Cost already has one compact, authoritative rendering in FooterComponent's
			// stats line. Keep this provider scoped to autonomy-only status so the same
			// CURRENT/TODAY/SUBAGENTS summary is not rendered again on a third line.
			const footerSnapshot: AutonomyStatusSnapshot = { ...snapshot, costSummary: undefined };
			const hasAutonomyStatus =
				footerSnapshot.latestRoute !== undefined ||
				footerSnapshot.latestGate !== undefined ||
				footerSnapshot.activeGoal !== undefined ||
				footerSnapshot.activeLaneCount !== undefined;
			this.autonomyStatus = hasAutonomyStatus ? formatAutonomyStatus(footerSnapshot) : undefined;
		}
		if (previous !== this.autonomyStatus) this.statusChanged();
	}

	/** Current git branch, null if not in repo, "detached" if detached HEAD */
	getGitBranch(): string | null {
		const ref = this.getGitHeadRef();
		return ref === "HEAD" ? "detached" : ref;
	}

	/** Short branch name, HEAD for a detached checkout, or null outside a repository. */
	getGitHeadRef(): string | null {
		if (this.cachedBranch === undefined) {
			this.cachedBranch = readHeadBranch(this.gitPaths, resolveBranchWithGitSync);
		}
		return this.cachedBranch;
	}

	/** Extension status texts set via ctx.ui.setStatus() */
	getExtensionStatuses(): ReadonlyMap<string, string> {
		return this.extensionStatuses;
	}

	/** Subscribe to git branch changes. Returns unsubscribe function. */
	onBranchChange(callback: () => void): () => void {
		this.branchChangeCallbacks.add(callback);
		return () => this.branchChangeCallbacks.delete(callback);
	}

	/** Internal: set extension status */
	setExtensionStatus(key: string, text: string | undefined): void {
		if (text === this.extensionStatuses.get(key)) return;
		if (text === undefined) {
			this.extensionStatuses.delete(key);
		} else {
			this.extensionStatuses.set(key, text);
		}
		this.statusChanged();
	}

	/** Internal: clear extension statuses */
	clearExtensionStatuses(): void {
		if (!this.extensionStatuses.size) return;
		this.extensionStatuses.clear();
		this.statusChanged();
	}

	/** Number of unique providers with available models (for footer display) */
	getAvailableProviderCount(): number {
		return this.availableProviderCount;
	}

	/** Internal: update available provider count */
	setAvailableProviderCount(count: number): void {
		this.availableProviderCount = count;
	}

	setCwd(cwd: string): void {
		if (this.cwd === cwd) {
			return;
		}

		this.cwd = cwd;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearGitWatchers();
		this.cachedBranch = undefined;
		this.refreshPending = false;
		this.gitPaths = findGitPaths(cwd);
		this.setupGitWatcher();
		this.notifyBranchChange();
	}

	/** Internal: cleanup */
	dispose(): void {
		this.disposed = true;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearGitWatchers();
		this.branchChangeCallbacks.clear();
	}

	private notifyBranchChange(): void {
		for (const callback of [...this.branchChangeCallbacks]) {
			try {
				void Promise.resolve(callback()).catch(() => {});
			} catch {
				// Branch state is authoritative; one advisory observer cannot interrupt later delivery.
			}
		}
	}

	private scheduleRefresh(): void {
		if (this.disposed || this.refreshTimer) return;
		if (this.refreshInFlight) {
			this.refreshPending = true;
			return;
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			void this.refreshGitBranchAsync();
		}, FooterDataProvider.WATCH_DEBOUNCE_MS);
	}

	private async refreshGitBranchAsync(): Promise<void> {
		if (this.disposed) return;
		if (this.refreshInFlight) {
			this.refreshPending = true;
			return;
		}

		this.refreshInFlight = true;
		try {
			const paths = this.gitPaths;
			const nextBranch = await readHeadBranch(paths, resolveBranchWithGitAsync);
			if (this.disposed || paths !== this.gitPaths) return;
			if (this.cachedBranch !== undefined && this.cachedBranch !== nextBranch) {
				this.cachedBranch = nextBranch;
				this.notifyBranchChange();
				return;
			}
			this.cachedBranch = nextBranch;
		} finally {
			this.refreshInFlight = false;
			if (this.refreshPending && !this.disposed) {
				this.refreshPending = false;
				this.scheduleRefresh();
			}
		}
	}

	private clearGitWatchers(): void {
		closeWatcher(this.headWatcher);
		this.headWatcher = null;
		if (this.headWatchFilePath) {
			unwatchFile(this.headWatchFilePath, this.onGitFileChange);
			this.headWatchFilePath = null;
		}
		closeWatcher(this.reftableWatcher);
		this.reftableWatcher = null;
		closeWatcher(this.reftableTablesListWatcher);
		this.reftableTablesListWatcher = null;
		if (this.reftableTablesListPath) {
			unwatchFile(this.reftableTablesListPath, this.onGitFileChange);
			this.reftableTablesListPath = null;
		}
		if (this.gitWatcherRetryTimer) {
			clearTimeout(this.gitWatcherRetryTimer);
			this.gitWatcherRetryTimer = null;
		}
	}

	private scheduleGitWatcherRetry(): void {
		if (this.disposed || this.gitWatcherRetryTimer) {
			return;
		}

		this.gitWatcherRetryTimer = setTimeout(() => {
			this.gitWatcherRetryTimer = null;
			this.setupGitWatcher();
		}, FS_WATCH_RETRY_DELAY_MS);
	}

	private handleGitWatcherError(): void {
		this.clearGitWatchers();
		this.scheduleGitWatcherRetry();
	}

	private setupGitWatcher(): void {
		this.clearGitWatchers();
		if (!this.gitPaths || !this.watchGit) return;

		const pollGitHead = shouldPollGitHead(this.gitPaths.repoDir);

		// Watch the directory containing HEAD, not HEAD itself.
		// Git uses atomic writes (write temp, rename over HEAD), which changes the inode.
		// fs.watch on a file stops working after the inode changes.
		this.headWatcher = watchWithErrorHandler(
			dirname(this.gitPaths.headPath),
			(_eventType, filename) => {
				if (!filename || filename === "HEAD") {
					this.scheduleRefresh();
				}
			},
			() => this.handleGitWatcherError(),
		);
		if (pollGitHead) {
			this.headWatchFilePath = this.gitPaths.headPath;
			watchFile(this.headWatchFilePath, { interval: 1000 }, this.onGitFileChange);
		}
		if (!this.headWatcher && !pollGitHead) {
			return;
		}

		// In reftable repos, branch switches update files in the reftable directory
		// instead of HEAD. Watch it separately so the footer picks up those changes.
		const reftableDir = join(this.gitPaths.commonGitDir, "reftable");
		if (existsSync(reftableDir)) {
			this.reftableWatcher = watchWithErrorHandler(
				reftableDir,
				() => {
					this.scheduleRefresh();
				},
				() => this.handleGitWatcherError(),
			);
			if (!this.reftableWatcher) {
				return;
			}

			const tablesListPath = join(reftableDir, "tables.list");
			if (existsSync(tablesListPath)) {
				this.reftableTablesListPath = tablesListPath;
				this.reftableTablesListWatcher = watchWithErrorHandler(
					tablesListPath,
					() => {
						this.scheduleRefresh();
					},
					() => this.handleGitWatcherError(),
				);
				if (!this.reftableTablesListWatcher) {
					return;
				}
				watchFile(tablesListPath, { interval: 250 }, this.onGitFileChange);
			}
		}
	}
}
