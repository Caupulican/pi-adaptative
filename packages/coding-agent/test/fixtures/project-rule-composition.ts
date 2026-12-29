import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { createRepoGitDelivery } from "../../src/core/objective-execution/delivery-proof.ts";
import { withoutInheritedGitLocation } from "../../src/core/util/exec.ts";

const isAmbientGitKey = (key: string) =>
	key === "GIT_CONFIG" ||
	key === "GIT_CONFIG_COUNT" ||
	key === "GIT_CONFIG_GLOBAL" ||
	key === "GIT_CONFIG_NOSYSTEM" ||
	key === "GIT_CONFIG_PARAMETERS" ||
	key.startsWith("GIT_CONFIG_KEY_") ||
	key.startsWith("GIT_CONFIG_VALUE_");

export async function withIsolatedGitEnv<T>(
	dir: string,
	run: (ctx: {
		readonly gitEnv: NodeJS.ProcessEnv;
		readonly runGit: (cwd: string, ...args: string[]) => string;
		readonly configureRepoLocalGit: (cwd: string) => void;
	}) => Promise<T>,
): Promise<T> {
	const emptyGitConfig = join(dir, "empty.gitconfig");
	writeFileSync(emptyGitConfig, "", "utf-8");
	const savedGitEnv: Record<string, string | undefined> = {};
	for (const key of Object.keys(process.env)) {
		if (isAmbientGitKey(key)) {
			savedGitEnv[key] = process.env[key];
			delete process.env[key];
		}
	}
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
	const gitEnv: NodeJS.ProcessEnv = {
		...withoutInheritedGitLocation(process.env),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: emptyGitConfig,
	};
	delete gitEnv.GIT_CONFIG;
	delete gitEnv.GIT_CONFIG_PARAMETERS;
	const gitCmdArgs = [
		"-c",
		"user.email=test@example.com",
		"-c",
		"user.name=Test User",
		"-c",
		"commit.gpgsign=false",
		"-c",
		"core.hooksPath=/dev/null",
	];
	const runGit = (cwd: string, ...args: string[]) =>
		execFileSync("git", [...gitCmdArgs, ...args], { cwd, env: gitEnv, encoding: "utf8" });
	const configureRepoLocalGit = (cwd: string) => {
		runGit(cwd, "config", "--local", "user.email", "test@example.com");
		runGit(cwd, "config", "--local", "user.name", "Test User");
		runGit(cwd, "config", "--local", "commit.gpgsign", "false");
		runGit(cwd, "config", "--local", "core.hooksPath", "/dev/null");
	};
	try {
		return await run({ gitEnv, runGit, configureRepoLocalGit });
	} finally {
		for (const key of Object.keys(process.env)) {
			if (isAmbientGitKey(key) && !(key in savedGitEnv)) delete process.env[key];
		}
		for (const [key, value] of Object.entries(savedGitEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

export const FAKE_PGP_BEGIN = ["-----BEGIN PGP", " SIGNATURE-----"].join("");
export const FAKE_PGP_END = ["-----END PGP", " SIGNATURE-----"].join("");

export function createNodeFakeGpgHelper(
	dir: string,
	tagRepo: string,
	runGit: (cwd: string, ...args: string[]) => string,
) {
	const writeNodeFakeGpg = (name: string, sideEffectJs: string): string => {
		const helperPath = join(dir, `${name}.mjs`);
		writeFileSync(
			helperPath,
			[
				'import { execFileSync } from "node:child_process";',
				'import { readFileSync, writeFileSync } from "node:fs";',
				"readFileSync(0);",
				sideEffectJs,
				'process.stderr.write("[GNUPG:] SIG_CREATED D 1 8 00 0 0\\n");',
				`process.stdout.write(${JSON.stringify(`${FAKE_PGP_BEGIN}\n\nfake\n${FAKE_PGP_END}\n`)});`,
				"",
			].join("\n"),
			"utf-8",
		);
		const wrapperPath = join(dir, process.platform === "win32" ? `${name}.cmd` : `${name}.sh`);
		if (process.platform === "win32") {
			writeFileSync(wrapperPath, `@"${process.execPath}" "${helperPath}" %*\r\n`, "utf-8");
		} else {
			writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${helperPath}" "$@"\n`, "utf-8");
			chmodSync(wrapperPath, 0o755);
		}
		return wrapperPath.replaceAll("\\", "/");
	};
	const clearGitLocationJs = [
		"const cleanEnv = { ...process.env };",
		'for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete cleanEnv[k];',
	].join("\n");
	const runWithSigner = async (gpgProgram: string, fn: () => Promise<void>) => {
		try {
			runGit(tagRepo, "config", "tag.gpgSign", "true");
			runGit(tagRepo, "config", "gpg.program", gpgProgram);
			await fn();
		} finally {
			for (const key of ["tag.gpgSign", "gpg.program"]) {
				try {
					runGit(tagRepo, "config", "--unset", key);
				} catch {}
			}
		}
	};
	return { writeNodeFakeGpg, clearGitLocationJs, runWithSigner };
}

export function initR20DeliveryDriftFixture(
	dir: string,
	runGit: (cwd: string, ...args: string[]) => string,
	configureRepoLocalGit: (cwd: string) => void,
) {
	const bareA = join(dir, "bare-a.git").replaceAll("\\", "/");
	const bareB = join(dir, "bare-b.git").replaceAll("\\", "/");
	const bareAUrl = pathToFileURL(bareA).href;
	const bareBUrl = pathToFileURL(bareB).href;
	const repo = join(dir, "repo");
	for (const bare of [bareA, bareB]) {
		mkdirSync(bare, { recursive: true });
		runGit(bare, "init", "--bare");
		configureRepoLocalGit(bare);
	}
	mkdirSync(repo, { recursive: true });
	runGit(repo, "init");
	configureRepoLocalGit(repo);
	runGit(repo, "checkout", "-B", "main");
	writeFileSync(join(repo, "file.txt"), "base\n", "utf-8");
	runGit(repo, "add", ".");
	runGit(repo, "commit", "-m", "base");
	const baseSha = runGit(repo, "rev-parse", "HEAD").trim();
	runGit(repo, "remote", "add", "origin", bareA);
	runGit(repo, "push", "-u", "origin", "main");

	writeFileSync(join(repo, "file.txt"), "next\n", "utf-8");
	runGit(repo, "add", ".");
	runGit(repo, "commit", "-m", "next");
	const nextSha = runGit(repo, "rev-parse", "HEAD").trim();
	runGit(repo, "tag", "-m", "r20 tag", "v-r20-drift", nextSha);
	const driftTagObj = runGit(repo, "rev-parse", "refs/tags/v-r20-drift").trim();
	const unsetConfig = (key: string) => {
		try {
			runGit(repo, "config", "--local", "--unset-all", key);
		} catch {}
	};
	const repoDelivery = createRepoGitDelivery(repo);
	const assertDriftRejectsBoth = async (
		delivery: ReturnType<typeof createRepoGitDelivery>,
		endpoint: string,
		mutate: () => void,
		restore: () => void,
		mutateOnCall?: 1 | 2 | 3,
	) => {
		try {
			if (mutateOnCall === undefined) mutate();
			let pushCalls = 0;
			await expect(
				delivery.push(
					{ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint },
					undefined,
					mutateOnCall !== undefined
						? () => {
								pushCalls += 1;
								if (pushCalls === mutateOnCall) mutate();
							}
						: undefined,
				),
			).rejects.toThrow("push_upstream_drift");
			if (mutateOnCall !== undefined) expect(pushCalls).toBe(mutateOnCall);
			expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
			expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
		} finally {
			restore();
		}
		try {
			if (mutateOnCall === undefined) mutate();
			let tagCalls = 0;
			await expect(
				delivery.pushTag(
					{
						remote: "origin",
						name: "v-r20-drift",
						expectedSha: nextSha,
						expectedObjectSha: driftTagObj,
						endpoint,
					},
					undefined,
					mutateOnCall !== undefined
						? () => {
								tagCalls += 1;
								if (tagCalls === mutateOnCall) mutate();
							}
						: undefined,
				),
			).rejects.toThrow("tag_push_upstream_drift");
			if (mutateOnCall !== undefined) expect(tagCalls).toBe(mutateOnCall);
			expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
			expect(() => runGit(bareB, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
		} finally {
			restore();
		}
	};
	return {
		bareA,
		bareB,
		bareAUrl,
		bareBUrl,
		repo,
		baseSha,
		nextSha,
		driftTagObj,
		unsetConfig,
		repoDelivery,
		assertDriftRejectsBoth,
	};
}

export function createIsolatedCommitRepo(
	dir: string,
	runGit: (cwd: string, ...args: string[]) => string,
	configureRepoLocalGit: (cwd: string) => void,
	name: string,
) {
	const commitRepo = join(dir, name);
	mkdirSync(commitRepo, { recursive: true });
	runGit(commitRepo, "init");
	mkdirSync(join(commitRepo, ".git", "hooks"), { recursive: true });
	configureRepoLocalGit(commitRepo);
	runGit(commitRepo, "checkout", "-B", "main");
	writeFileSync(join(commitRepo, "owned.txt"), "initial\n", "utf-8");
	runGit(commitRepo, "add", "owned.txt");
	runGit(commitRepo, "commit", "-m", "initial");
	const initialHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
	const adapter = createRepoGitDelivery(commitRepo);
	writeFileSync(join(commitRepo, "owned.txt"), "certified\n", "utf-8");
	return { commitRepo, initialHead, adapter };
}
