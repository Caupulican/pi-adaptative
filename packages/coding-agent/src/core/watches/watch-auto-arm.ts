/** The host's own arming of the session's waits on what its tool calls start outside it: a `git push` from the session's checkout arms a `ci` watch on each commit it pushed (while the host's CI source follows the checkout, and unless the CI workflow's triggers settle that it does not run for the push, which the armer is told instead), a pushed version tag a `release` watch, and a `gh workflow run` or a release script (`npm run release*` and its pnpm, yarn and bun forms) a `github_run` watch on each Actions run URL its output names that GitHub created after the call began (a run or a release only while the host offers its reader of GitHub). A `gh workflow run` whose output names no run (older gh prints none) is followed by listing that workflow's dispatched runs created since the call began, a few times over two minutes, until GitHub lists one. A pushed tag whose release existed before the call arms nothing. Each is armed once per subject and recipient (a subject already watched by a watch that wakes the same recipient is left alone), for whoever made the call: the session, under the authority of the turn the call ran in and charged to the entry it was made at (both read when the call started), or a worker runtime, in its own slots and under ids of its own, its wakes going to it, so a worker is woken by its own watch though the session waits on the same subject. Each tells its result on the owner's phone besides waking its armer, the result told once however many watches wait on its subject (a commit's CI armed though its triggers did not settle a run tells its timeout to the armer only: the owner was promised no result). A call that began before an owner's stop arms nothing after the stop, and nothing of that call is told to anyone once the stop applied, whether the stop refused an arming ({@link OwnerStopArmingRefusal}) or came while the call's arming was in flight ({@link WatchAutoArmPort.stopEnded}): the stop is the owner's decision, not a subject the armer must act on. A session's note told before the stop and not yet taken by a run is taken back from its queue when the stop is applied, and one told while a stop of the bot waits to be taken is held until it is ({@link SessionAutoWatchPort.tellNote}). What was armed, what is still looked for and what was not armed (and why: nothing reads it, it was there before the call, the slots are full) is told to the armer in one note per call, its lines split by whether they ask anything of the armer ({@link WatchAutoArmNote}). Arms are made one call at a time, in the order the calls ended, so two calls naming one subject arm it once; a read of GitHub that waits for a run to be listed waits outside that order. A session's call handed off to the background is read when its task reaches its terminal, from the task's output; a worker's lane hands no call off, and reads each call when its body ends, from its own result. */

import { execFile } from "node:child_process";
import nodePath from "node:path";
import { lexShellCommand } from "../../kernel/git-shell-lexer.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { englishText } from "../language/interface-text.ts";
import { toolCallPushesGitAtCwd } from "../objective-execution/local-commit-delivery.ts";
import type { SteeredMessage } from "../orchestration/session-contracts.ts";
import { monotonicNow, OWNER_STOP_CLOCK, type TimerPort } from "../util/timer-port.ts";
import { NO_CI_SOURCE, NO_READER } from "./github-watch-poller.ts";
import {
	type CiPushTriggers,
	type CiPushVerdict,
	describeGithubWatchSource,
	type GithubCreatedRun,
	type GithubWatchReader,
	type GithubWatchSource,
	githubWatchSubject,
} from "./github-watch-source.ts";
import { OwnerStopArmingRefusal } from "./owner-stop-refusal.ts";
import type { SessionWatchArmer, SessionWatchServed } from "./session-watch-ledger.ts";
import type { SessionWatchView } from "./session-watch-service.ts";

/** The note telling the model which watches the host armed after one of its calls; the host's own words. */
export const WATCH_AUTO_ARM_CUSTOM_TYPE = "watch-auto-arm";

const MINUTE_MS = 60_000;
/** How long a pushed commit's CI, a dispatched run and a release are waited on. */
const CI_DEADLINE_MS = 60 * MINUTE_MS;
const DISPATCHED_RUN_DEADLINE_MS = 60 * MINUTE_MS;
const RELEASE_DEADLINE_MS = 120 * MINUTE_MS;
/** Distinct subjects one call's output arms at most; the session's watch slots bound the rest. */
const MAX_SUBJECTS_PER_CALL = 8;
const GIT_TIMEOUT_MS = 5_000;
/** When GitHub is asked again for the run a `gh workflow run` started, after the call ended: GitHub creates a dispatched run a few seconds after accepting the dispatch, so the first listing may hold none yet. */
const DISPATCH_LISTING_DELAYS_MS = [3_000, 10_000, 30_000, 60_000] as const;
const DISPATCH_LISTING_TIMEOUT_MS = 60_000;

/** A tag a release is cut from: a version, optionally v-prefixed, with a pre-release or build suffix. */
const VERSION_TAG = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u;
/** One updated ref of `git push`'s report: its flag (fast-forward, forced, new), summary, source and destination. */
const PUSHED_REF =
	/^ ?([ +*]) +(\[new (?:branch|tag|reference)\]|[0-9a-f]{4,40}\.{2,3}([0-9a-f]{4,40})) +(\S+) -> (\S+)/gmu;
const RUN_URL = /https:\/\/[A-Za-z0-9.-]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d{1,19})/gu;
/** A revision a push names that may be handed to `git rev-parse`: a ref name or an abbreviated sha, never an option. */
const REVISION = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./+-]{0,254}$/u;
/** A repository `gh -R` names: owner/name, optionally behind a host. */
const REPO_ARGUMENT = /^(?:[A-Za-z0-9.-]+\/)?([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})$/u;
/** `gh workflow run` options that take a value, besides the ones read here (`--ref`, `--repo`). */
const DISPATCH_VALUE_OPTIONS = new Set(["-f", "--field", "-F", "--raw-field"]);
const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const LEADING_WRAPPERS = new Set(["sudo", "command", "exec", "nohup", "time", "nice", "doas", "env"]);

/** One arming the host makes for the session. */
export interface AutoWatchRequest {
	readonly watchId: string;
	readonly onFire: string;
	readonly condition: GithubWatchSource;
	readonly expiresAt: number;
	readonly parentToolName: string;
	/** When the call it follows began, on `OWNER_STOP_CLOCK`: an owner's stop made since refuses the arming. */
	readonly callStartedAt: number;
	/** CI was not known to run for the commit: the owner was promised no result, so its timeout is not told to the phone. */
	readonly ciRunUnknown?: true;
}

/** Whom an arming answers to, read when the call starts: the session under the authority of the turn the call runs in and the transcript entry it was made at (its wakes are charged to that entry's spend window), so a call read only at its background terminal still arms for the turn that made it; or the worker runtime that made the call. */
export interface AutoArmContext {
	readonly armer: Extract<SessionWatchArmer, { readonly kind: "auto" | "worker" }>;
	readonly served?: SessionWatchServed;
}

/** The session's watches as the host arms them (`SessionWatchService`, for the session or a worker, telling the owner). */
export interface WatchAutoArmPort {
	/** How the host reads whether the checkout's CI workflow runs for a push, while its CI source follows the checkout (a `ci` watch is read from that source); undefined while it does not. */
	ciTriggers(dir?: string): CiPushTriggers | undefined;
	/** The host's reader of GitHub while it offers one: a run or a release watch is read through it, and what a call started is told apart through it from what was there before the call. */
	github(): GithubWatchReader | undefined;
	armingContext(): AutoArmContext;
	/** The watch on what `source` names that wakes `armer`'s recipient (the session, or that worker runtime), live or ended. */
	armedOn(source: GithubWatchSource, armer: AutoArmContext["armer"]): SessionWatchView | undefined;
	arm(request: AutoWatchRequest, context: AutoArmContext): Promise<SessionWatchView>;
	/** The session's routines clock: a watch's end time is on it, and the host's waits for a dispatched run are timed on it. */
	readonly timers: TimerPort;
	/** Aborted once the session's watches stop (the session disposes): every read of GitHub an arming makes ends with it. */
	readonly closing: AbortSignal;
	/** Whether an owner's stop applied in the session ended the work of a call begun at `callStartedAt` (`OWNER_STOP_CLOCK`). */
	stopEnded(callStartedAt: number): boolean;
}

/** The session's own watches as the host arms them after the session's calls, its notes told through them. */
export interface SessionAutoWatchPort extends WatchAutoArmPort {
	/** Tells the session the note on its call begun at `callStartedAt`, queued through `steer` (`SessionWatchService.tellArmingNote`): held while an owner's stop of the bot waits to be taken, and taken back from the session's queue by a stop applied that ends the call's work, since neither the stop's abort nor the next run clears that queue. Resolves once durable, or with nothing once a stop took it back or dropped it. */
	tellNote(callStartedAt: number, steer: () => SteeredMessage): Promise<void>;
}

/** One note the host tells an armer after a call, its model-facing lines in two parts: `informational` only reports what the host armed or still looks for and asks nothing of the armer, since each armed watch's own wake names its id and its result; `action` names a subject the host left unwatched (or could not arm at all), which the armer waits on itself if its work needs the result. A recipient that can no longer act (a worker whose attempt ended) is told only the second. */
export interface WatchAutoArmNote {
	readonly informational: readonly string[];
	readonly action: readonly string[];
}

/** A note's whole text, as an armer that still works reads it: what was armed first, then what was not. */
export function watchAutoArmNoteText(note: WatchAutoArmNote): string {
	return [...note.informational, ...note.action].join("\n");
}

export interface WatchAutoArmDeps {
	/** Undefined where the session holds no watches (before its routine runtime is built, or a session without one). */
	port(): WatchAutoArmPort | undefined;
	cwd(): string;
	/** Tells the armer the model-facing note (never an empty one) about the call begun at `callStartedAt` (on `OWNER_STOP_CLOCK`); resolves once it is durable, or once an owner's stop that ended the call's work took it back or dropped it before any run read it. */
	note(note: WatchAutoArmNote, callStartedAt: number): Promise<void>;
	/** Arming for the call begun at `callStartedAt`, or its note, failed while the session is not disposed: the owner is told. */
	failed(error: unknown, callStartedAt: number): void;
	disposed(): boolean;
}

/** What a call may start outside the session that a watch can wait on. */
interface StartedCall {
	readonly toolName: string;
	/** Set when the call starts in a session that holds watches. */
	readonly context?: AutoArmContext;
	/** When the call began, on the process's monotonic clock (`monotonicNow`): the reader of GitHub places it on GitHub's clock (`GithubWatchReader.runsCreatedSince`), so a run or release GitHub created before it was not started by the call. */
	readonly startedAt: number;
	/** When the call began on `OWNER_STOP_CLOCK`, the clock an owner's stop is dated on: what it started after a stop is not armed. */
	readonly stopClockStartedAt: number;
	readonly pushes: boolean;
	readonly pushDirs: readonly string[];
	readonly dispatches: readonly DispatchedWorkflow[];
	readonly releases: boolean;
}

/** What one `gh workflow run` dispatches: the workflow, and the ref and repository when it names them. */
export interface DispatchedWorkflow {
	readonly workflow: string;
	readonly ref?: string;
	readonly repo?: string;
}

interface PlannedWatch {
	readonly source: GithubWatchSource;
	readonly deadlineMs: number;
	/** Why the watch may never see a result: CI was not known to run for the commit when it was armed. */
	readonly caveat?: string;
}

/** What a call's output was read as: the watches to arm, the subjects armed nowhere and why, the pushed commits CI does not run for, the dispatches looked for. */
interface CallPlan {
	readonly planned: readonly PlannedWatch[];
	readonly unwatched: readonly string[];
	readonly noCi: readonly string[];
	readonly dispatched: readonly DispatchedWorkflow[];
}

/** The command segments a call runs: a shell call's lexed segments, or a process call's executable and arguments. */
function commandSegments(toolName: string, args: unknown): readonly (readonly string[])[] {
	const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const name = toolName.toLowerCase();
	if (name === "bash" || name === "shell" || name === "powershell") {
		if (typeof record.command !== "string") return [];
		const lexed = lexShellCommand(record.command);
		return lexed.ok ? lexed.segments : [];
	}
	if (name === "run_process" || name === "run-process") {
		if (typeof record.executable !== "string") return [];
		const processArgs = Array.isArray(record.args)
			? record.args.filter((item): item is string => typeof item === "string")
			: [];
		return [[record.executable, ...processArgs]];
	}
	return [];
}

/** A segment's tokens past its leading wrappers (`sudo`, `env`, ...) and their options and assignments. */
function invoked(segment: readonly string[]): readonly string[] {
	let index = 0;
	let wrapped = false;
	while (index < segment.length) {
		const token = segment[index] ?? "";
		if (LEADING_WRAPPERS.has(token.toLowerCase())) wrapped = true;
		else if (!(wrapped && token.startsWith("-")) && !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) break;
		index += 1;
	}
	return segment.slice(index).map((token, position) => (position === 0 ? executableName(token) : token));
}

function executableName(token: string): string {
	const base = token.split(/[\\/]/u).pop() ?? token;
	return base.replace(/\.(?:exe|cmd)$/iu, "").toLowerCase();
}

/** `gh workflow run <workflow> [--ref ref] [-R repo]`: the workflow it dispatches; undefined for any other command. */
function dispatchedWorkflow(tokens: readonly string[]): DispatchedWorkflow | undefined {
	if (tokens[0] !== "gh" || tokens[1] !== "workflow" || tokens[2] !== "run") return undefined;
	let workflow: string | undefined;
	let ref: string | undefined;
	let repo: string | undefined;
	for (let index = 3; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		const [flag = "", inline] = token.startsWith("--") ? token.split(/=(.*)/su, 2) : [token, undefined];
		const value = () => inline ?? tokens[++index];
		if (flag === "--ref" || flag === "-r") ref = value();
		else if (flag === "--repo" || flag === "-R") repo = REPO_ARGUMENT.exec(value() ?? "")?.[1];
		else if (DISPATCH_VALUE_OPTIONS.has(flag)) value();
		else if (!flag.startsWith("-") && workflow === undefined) workflow = token;
	}
	if (workflow === undefined || workflow.length === 0) return undefined;
	return {
		workflow,
		...(ref !== undefined && REVISION.test(ref) ? { ref } : {}),
		...(repo === undefined ? {} : { repo }),
	};
}

/** A package script whose name starts with `release` (`npm run release:patch`, `pnpm release`, `yarn run release`). */
function runsReleaseScript(tokens: readonly string[]): boolean {
	if (!PACKAGE_RUNNERS.has(tokens[0] ?? "")) return false;
	const verb = tokens[1] ?? "";
	const script = verb === "run" || verb === "run-script" ? tokens[2] : tokens[0] === "npm" ? undefined : verb;
	return script !== undefined && /^release(?:$|[:._-])/u.test(script);
}

/** What a call starting now may start outside the session; undefined for a call that starts nothing a watch reads. */
function resolveGitPushDir(segment: readonly string[], currentCwd: string): string | undefined {
	if (segment[0] !== "git") return undefined;
	let dir = currentCwd;
	for (let i = 1; i < segment.length; i++) {
		const token = segment[i] ?? "";
		if (token === "--") {
			i++;
			return segment[i]?.toLowerCase() === "push" ? dir : undefined;
		}
		if (token === "-C" && segment[i + 1]) {
			dir = nodePath.resolve(dir, segment[++i]!);
			continue;
		}
		if (token.startsWith("-C") && token.length > 2) {
			dir = nodePath.resolve(dir, token.slice(2));
			continue;
		}
		if (
			token === "-c" ||
			token === "--git-dir" ||
			token === "--work-tree" ||
			token === "--namespace" ||
			token === "--exec-path"
		) {
			i++;
			continue;
		}
		if (token.startsWith("-")) continue;
		return token.toLowerCase() === "push" ? dir : undefined;
	}
	return undefined;
}

function pushDirectories(toolName: string, args: unknown, baseCwd: string): readonly string[] {
	const name = toolName.toLowerCase();
	if (name === "run_process" || name === "run-process") {
		const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
		const exe = typeof rec.executable === "string" ? executableName(rec.executable) : "";
		const procArgs = Array.isArray(rec.args) ? rec.args.filter((x): x is string => typeof x === "string") : [];
		const cwd = typeof rec.cwd === "string" && rec.cwd ? nodePath.resolve(baseCwd, rec.cwd) : baseCwd;
		const dir = resolveGitPushDir([exe, ...procArgs], cwd);
		return dir ? [dir] : [];
	}
	const dirs: string[] = [];
	let currentCwd = baseCwd;
	for (const seg of commandSegments(toolName, args).map(invoked)) {
		if (seg[0] === "cd" && seg[1] && !seg[1].startsWith("-")) {
			currentCwd = nodePath.resolve(currentCwd, seg[1]);
			continue;
		}
		const dir = resolveGitPushDir(seg, currentCwd);
		if (dir && !dirs.includes(dir)) dirs.push(dir);
	}
	return dirs;
}

export function classifyStartedCall(
	toolName: string,
	args: unknown,
	cwd = process.cwd(),
): Omit<StartedCall, "startedAt" | "stopClockStartedAt"> | undefined {
	const segments = commandSegments(toolName, args).map(invoked);
	const pushDirs = pushDirectories(toolName, args, cwd);
	const call = {
		toolName,
		pushes: pushDirs.length > 0 || toolCallPushesGitAtCwd(toolName, args),
		pushDirs,
		dispatches: segments.flatMap((segment) => {
			const dispatch = dispatchedWorkflow(segment);
			return dispatch ? [dispatch] : [];
		}),
		releases: segments.some(runsReleaseScript),
	};
	return call.pushes || call.dispatches.length > 0 || call.releases ? call : undefined;
}

/** One ref a push updated: a version tag it created, or the revision a branch now points at. */
type PushedRef =
	| { readonly kind: "tag"; readonly tag: string }
	| { readonly kind: "commit"; readonly revision: string; readonly destination: string };

/** The refs `git push`'s report says it created or updated; rejected, deleted and up-to-date refs are none. */
export function pushedRefs(output: string): PushedRef[] {
	const refs: PushedRef[] = [];
	for (const match of output.matchAll(PUSHED_REF)) {
		const [, , summary = "", newSha, source = "", destination = ""] = match;
		const tag =
			summary === "[new tag]"
				? destination
				: destination.startsWith("refs/tags/")
					? destination.slice(10)
					: undefined;
		if (tag !== undefined) {
			refs.push({ kind: "tag", tag });
			continue;
		}
		const revision = newSha ?? source.split(":")[0] ?? "";
		if (REVISION.test(revision)) refs.push({ kind: "commit", revision, destination });
	}
	return refs;
}

/** The GitHub Actions runs a call's output links to: repository and run id. */
export function actionRunsNamed(output: string): { readonly repo: string; readonly runId: number }[] {
	const runs = new Map<string, { repo: string; runId: number }>();
	for (const match of output.matchAll(RUN_URL)) {
		const [, repo = "", id = ""] = match;
		const runId = Number(id);
		if (Number.isSafeInteger(runId) && runId > 0) runs.set(`${repo}#${runId}`, { repo, runId });
	}
	return [...runs.values()];
}

/** The full sha a revision names in the checkout at `cwd`; undefined when it names no commit there. */
function resolveCommit(cwd: string, revision: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`],
			{ cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true },
			(error, stdout) => {
				const sha = error ? "" : stdout.trim();
				resolve(/^[0-9a-f]{40}$/u.test(sha) ? sha : undefined);
			},
		);
	});
}

function resultText(result: unknown): string {
	const content = result && typeof result === "object" ? Reflect.get(result, "content") : undefined;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) =>
			block && typeof block === "object" && block.type === "text" && typeof block.text === "string"
				? [block.text]
				: [],
		)
		.join("\n");
}

/** The stub a call handed off to the background ends with (`BackgroundToolTaskController.handoff`): its task, running. */
function isBackgroundHandoff(result: unknown): boolean {
	const details = result && typeof result === "object" ? Reflect.get(result, "details") : undefined;
	return (
		details !== null &&
		typeof details === "object" &&
		typeof Reflect.get(details, "taskId") === "string" &&
		Reflect.get(details, "status") === "running"
	);
}

/** Whether CI runs for a pushed commit; a reading cut short (the plan's bound) is not known. */
async function ciRunsFor(
	triggers: CiPushTriggers,
	sha: string,
	ref: string,
	signal: AbortSignal,
): Promise<CiPushVerdict> {
	try {
		return await triggers.runsOnPush({ sha, ref }, signal);
	} catch (error) {
		return {
			verdict: "unknown",
			why: `whether its workflow runs for the push could not be read: ${causeHeadline(error)}`,
		};
	}
}

function shortHash(text: string): string {
	return sha256Hex(text).slice(0, 12);
}

function watchIdOf(source: GithubWatchSource, armer: AutoArmContext["armer"]): string {
	const subject =
		source.type === "ci"
			? `ci-${source.sha.slice(0, 12)}`
			: source.type === "github_run"
				? `run-${source.runId}`
				: `release-${shortHash(githubWatchSubject(source))}`;
	// A worker's wait on a subject is a record of its own beside the session's, so its id names the worker's runtime.
	return armer.kind === "worker" ? `auto-w${shortHash(armer.runtimeId).slice(0, 8)}-${subject}` : `auto-${subject}`;
}

/** What a source waits on, in the words of the note the armer reads. */
function subjectOf(source: GithubWatchSource): string {
	return describeGithubWatchSource(source, englishText().chat.watch.github);
}

const ON_FIRE =
	"Read the result. On a failure, inspect the failed job and repair its cause; once it succeeded, continue the work that waited on it. When the deadline passes first, find out why it has not finished.";

function dispatchText(dispatch: DispatchedWorkflow): string {
	return `workflow ${dispatch.workflow}${dispatch.ref === undefined ? "" : ` on ${dispatch.ref}`}${dispatch.repo === undefined ? "" : ` of ${dispatch.repo}`}`;
}

export class WatchAutoArm {
	private readonly deps: WatchAutoArmDeps;
	private readonly started = new Map<string, StartedCall>();
	private queue: Promise<void> = Promise.resolve();

	constructor(deps: WatchAutoArmDeps) {
		this.deps = deps;
	}

	/** A tool call starts: one that may start outside work is remembered until it ends. */
	noteStart(toolCallId: string, toolName: string, args: unknown): void {
		const call = classifyStartedCall(toolName, args, this.deps.cwd());
		const port = call && this.deps.port();
		if (call && port)
			this.started.set(toolCallId, {
				...call,
				context: port.armingContext(),
				startedAt: monotonicNow(),
				stopClockStartedAt: OWNER_STOP_CLOCK.now(),
			});
	}

	/** A tool call ended: what its output says it started is armed after the arms of the calls that ended before it. A call handed off to the background ended with a stub; it is read at its terminal instead ({@link noteTerminal}). */
	noteEnd(toolCallId: string, result: unknown): void {
		if (!isBackgroundHandoff(result)) this.armAfter(toolCallId, resultText(result));
	}

	/** A call's body ended with `result`, as a lane reports its calls (`LaneToolExecutionObserver.end`): a lane hands no call off to the background, so its result is the call's own output and is read whatever it holds. */
	noteFinished(toolCallId: string, result: unknown): void {
		this.armAfter(toolCallId, resultText(result));
	}

	/** A call handed off to the background reached its terminal with `output`. */
	noteTerminal(toolCallId: string, output: string): void {
		this.armAfter(toolCallId, output);
	}

	private armAfter(toolCallId: string, output: string): void {
		const call = this.started.get(toolCallId);
		if (!call) return;
		this.started.delete(toolCallId);
		this.enqueue(call, () => this.armFor(call, output));
	}

	/** Runs one arming step for `call` after the ones before it; a failure is the owner's to hear, never the queue's end. */
	private enqueue(call: StartedCall, step: () => Promise<void>): void {
		this.queue = this.queue.then(step).catch((error: unknown) => {
			if (!this.silenced(call)) this.deps.failed(error, call.stopClockStartedAt);
		});
	}

	/** Whether the armer is gone or the session's watches stopped: what a read ended by that says is no one's to hear. */
	private closed(port: WatchAutoArmPort | undefined): boolean {
		return this.deps.disposed() || port?.closing.aborted === true;
	}

	/** Whether nothing of `call` is told: its armer is gone, the watches stopped, or an owner's stop ended its work. */
	private silenced(call: StartedCall): boolean {
		const port = this.deps.port();
		return this.closed(port) || port?.stopEnded(call.stopClockStartedAt) === true;
	}

	private async armFor(call: StartedCall, output: string): Promise<void> {
		const port = this.deps.port();
		const { context } = call;
		if (!port || !context || this.closed(port)) return;
		const plan = await this.plan(call, output, port);
		// A read the close ended is no subject left unwatched: nothing is armed or told after it.
		if (this.closed(port)) return;
		const { armed, missed, stopped } = await this.armPlanned(plan.planned, call, port, context);
		// A close during the arming ends its arms as failures: they are no subjects left unwatched, and no one hears them.
		if (stopped || this.closed(port)) return;
		this.tell(call, {
			informational: [
				...(armed.length === 0
					? []
					: [
							`The host armed watches for what your last ${call.toolName} call started: ${armed.join("; ")}. Each result wakes you and is told to the owner; keep working instead of polling it, and arm no second watch on it.`,
						]),
				...(plan.dispatched.length === 0
					? []
					: [
							`Your ${call.toolName} call named no run it started, so the host is asking GitHub for the run of ${plan.dispatched.map(dispatchText).join("; ")} created since the call began, for up to two minutes, and arms a watch on it once listed; you are told then.`,
						]),
			],
			action: [
				...(plan.noCi.length === 0
					? []
					: [
							`CI does not run for ${plan.noCi.join("; ")}, so the host armed no watch on it; arm one yourself if a run of it starts later (a pull request you open, a dispatch).`,
						]),
				...this.missedLines([...plan.unwatched, ...missed]),
			],
		});
		for (const dispatch of plan.dispatched) this.followDispatch(call, dispatch, 0);
	}

	private async armPlanned(
		planned: readonly PlannedWatch[],
		call: StartedCall,
		port: WatchAutoArmPort,
		context: AutoArmContext,
	): Promise<{ armed: string[]; missed: string[]; stopped?: true }> {
		const armed: string[] = [];
		const missed: string[] = [];
		for (const { source, deadlineMs, caveat } of planned) {
			if (port.armedOn(source, context.armer)) continue;
			const watchId = watchIdOf(source, context.armer);
			try {
				await port.arm(
					{
						watchId,
						onFire: ON_FIRE,
						condition: source,
						expiresAt: port.timers.now() + deadlineMs,
						parentToolName: call.toolName,
						callStartedAt: call.stopClockStartedAt,
						...(caveat === undefined ? {} : { ciRunUnknown: true as const }),
					},
					context,
				);
				armed.push(
					`${watchId} on ${subjectOf(source)} (deadline in ${deadlineMs / MINUTE_MS} minutes${caveat === undefined ? "" : `; CI may not run for it: ${caveat}; so its timeout is told to you, not the owner, unless CI came to a result by then`})`,
				);
			} catch (error) {
				// The owner's stop ended the call's work: what it armed before ends with it, and nothing of it is told.
				if (error instanceof OwnerStopArmingRefusal) return { armed: [], missed: [], stopped: true };
				missed.push(`${subjectOf(source)}: ${causeHeadline(error)}`);
			}
		}
		return { armed, missed };
	}

	private missedLines(missed: readonly string[]): string[] {
		return missed.length === 0
			? []
			: [`The host armed no watch on: ${missed.join("; ")}. Wait on it yourself if your work needs its result.`];
	}

	/** Tells the armer the note on `call`, without holding the arms of later calls: it may land only at a later boundary. Nothing is told of a call an owner's stop ended, whichever armer made it: checked here when the note is told, and for a note told before the stop, by its armer's own path (the session's takes it back from its queue when the stop is applied, `SessionAutoWatchPort.tellNote`; a worker's is its attempt's to read, failed once that stops reading, `worker-host-tools.ts`). */
	private tell(call: StartedCall, note: WatchAutoArmNote): void {
		if ((note.informational.length === 0 && note.action.length === 0) || this.silenced(call)) return;
		void this.deps.note(note, call.stopClockStartedAt).catch((error: unknown) => {
			if (!this.silenced(call)) this.deps.failed(error, call.stopClockStartedAt);
		});
	}

	/** Asks GitHub, after the next delay, for the runs of a dispatched workflow created since the call began, outside the arming order; the oldest one no watch of the session holds yet is armed in that order. Asked again after each delay until one is listed, then the armer is told none was. */
	private followDispatch(call: StartedCall, dispatch: DispatchedWorkflow, attempt: number): void {
		const port = this.deps.port();
		const delay = DISPATCH_LISTING_DELAYS_MS[attempt];
		if (!port || delay === undefined || this.closed(port)) return;
		port.timers.setTimeout(() => {
			void this.listDispatched(call, dispatch, attempt);
		}, delay);
	}

	private async listDispatched(call: StartedCall, dispatch: DispatchedWorkflow, attempt: number): Promise<void> {
		const port = this.deps.port();
		const reader = port?.github();
		if (!port || this.closed(port)) return;
		const retryOrReport = (detail: unknown): void => {
			if (attempt + 1 < DISPATCH_LISTING_DELAYS_MS.length) this.followDispatch(call, dispatch, attempt + 1);
			else
				this.tell(call, {
					informational: [],
					action: this.missedLines([`the run of ${dispatchText(dispatch)}: ${causeHeadline(detail)}`]),
				});
		};
		let runs: readonly GithubCreatedRun[];
		try {
			if (!reader) throw new Error(NO_READER);
			runs = await reader.runsCreatedSince(
				dispatch.repo,
				call.startedAt,
				{
					workflow: dispatch.workflow,
					event: "workflow_dispatch",
					...(dispatch.ref === undefined ? {} : { branch: dispatch.ref }),
				},
				AbortSignal.any([AbortSignal.timeout(DISPATCH_LISTING_TIMEOUT_MS), port.closing]),
			);
		} catch (error) {
			if (this.closed(port)) return;
			return retryOrReport(error);
		}
		this.enqueue(call, async () => {
			const { context } = call;
			if (!context || this.closed(port)) return;
			const run = [...runs]
				.sort((a, b) => a.createdAt - b.createdAt || a.runId - b.runId)
				.map((entry): GithubWatchSource => ({ type: "github_run", repo: entry.repo, runId: entry.runId }))
				.find((source) => !port.armedOn(source, context.armer));
			if (!run) return retryOrReport(`GitHub listed none created since your ${call.toolName} call began`);
			const { armed, missed, stopped } = await this.armPlanned(
				[{ source: run, deadlineMs: DISPATCHED_RUN_DEADLINE_MS }],
				call,
				port,
				context,
			);
			if (stopped || this.closed(port)) return;
			this.tell(call, {
				informational:
					armed.length === 0
						? []
						: [
								`The host armed a watch on the run your earlier ${call.toolName} call started (${dispatchText(dispatch)}): ${armed.join("; ")}. Its result wakes you and is told to the owner; keep working instead of polling it.`,
							],
				action: this.missedLines(missed),
			});
		});
	}

	/** The subjects a call's output names, at most {@link MAX_SUBJECTS_PER_CALL}, each once: a commit's CI only while the CI source follows the checkout and unless its workflow's triggers settle that it does not run for the push, a run or a release only while the host offers its reader of GitHub, so no watch is armed that nothing can read or that cannot fire; a run only when GitHub created it after the call began, a tag's release only when none existed before it. Every subject left out is named with why, and a commit CI was not known to run for is armed with why. */
	private async plan(call: StartedCall, output: string, port: WatchAutoArmPort): Promise<CallPlan> {
		const planned = new Map<string, PlannedWatch>();
		const unwatched: string[] = [];
		const noCi: string[] = [];
		const add = (source: GithubWatchSource, deadlineMs: number, caveat?: string) => {
			const subject = githubWatchSubject(source);
			if (planned.size < MAX_SUBJECTS_PER_CALL && !planned.has(subject))
				planned.set(subject, { source, deadlineMs, ...(caveat === undefined ? {} : { caveat }) });
		};
		const leave = (source: GithubWatchSource, why: string) => unwatched.push(`${subjectOf(source)} (${why})`);
		const reader = port.github();
		const signal = AbortSignal.any([AbortSignal.timeout(DISPATCH_LISTING_TIMEOUT_MS), port.closing]);
		if (call.pushes || call.releases)
			for (const ref of pushedRefs(output)) {
				if (ref.kind === "tag") {
					if (!VERSION_TAG.test(ref.tag)) continue;
					const source: GithubWatchSource = { type: "release", tag: ref.tag };
					if (!reader) {
						leave(source, NO_READER);
						continue;
					}
					try {
						if (await reader.releasedBefore(undefined, ref.tag, call.startedAt, signal))
							leave(source, "it was published before your call began");
						else add(source, RELEASE_DEADLINE_MS);
					} catch (error) {
						leave(source, `whether it existed before your call could not be read: ${causeHeadline(error)}`);
					}
					continue;
				}
				let sha: string | undefined;
				let resolvedDir: string | undefined;
				for (const dir of [...call.pushDirs, this.deps.cwd()]) {
					sha = await resolveCommit(dir, ref.revision);
					if (sha) {
						resolvedDir = dir;
						break;
					}
				}
				if (!sha) continue;
				const source: GithubWatchSource = { type: "ci", sha };
				const ciTriggers = port.ciTriggers(resolvedDir);
				if (!ciTriggers) {
					leave(source, NO_CI_SOURCE);
					continue;
				}
				const runs = await ciRunsFor(ciTriggers, sha, ref.destination, signal);
				if (runs.verdict === "none") noCi.push(`${subjectOf(source)} (${runs.why})`);
				else add(source, CI_DEADLINE_MS, runs.verdict === "unknown" ? runs.why : undefined);
			}
		const named = call.dispatches.length > 0 || call.releases ? actionRunsNamed(output) : [];
		const deadlineMs = call.releases ? RELEASE_DEADLINE_MS : DISPATCHED_RUN_DEADLINE_MS;
		for (const repo of new Set(named.map((run) => run.repo))) {
			const runs = named
				.filter((run) => run.repo === repo)
				.map((run): GithubWatchSource => ({ type: "github_run", repo, runId: run.runId }));
			if (!reader) {
				for (const source of runs) leave(source, NO_READER);
				continue;
			}
			let created: ReadonlySet<number>;
			try {
				created = new Set(
					(await reader.runsCreatedSince(repo, call.startedAt, {}, signal)).map((run) => run.runId),
				);
			} catch (error) {
				for (const source of runs)
					leave(
						source,
						`whether GitHub created it after your call began could not be read: ${causeHeadline(error)}`,
					);
				continue;
			}
			for (const source of runs)
				if (source.type === "github_run" && created.has(source.runId)) add(source, deadlineMs);
				else leave(source, "GitHub created it before your call began");
		}
		// A dispatch whose output names no run (an older gh prints none) is looked for by listing its workflow's runs.
		const dispatched = named.length === 0 ? call.dispatches : [];
		if (!reader)
			for (const dispatch of dispatched) unwatched.push(`the run of ${dispatchText(dispatch)} (${NO_READER})`);
		return { planned: [...planned.values()], unwatched, noCi, dispatched: reader ? dispatched : [] };
	}
}
