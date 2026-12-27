import { expect, it } from "vitest";
import { createCredentialBlockMask, mockCredentialFields } from "../src/core/secrets/credential-content-mock.ts";
import { assessCredentialExposureAsync } from "../src/core/secrets/credential-exposure-guard.ts";
import { CredentialPathPolicy, isNeverExemptReadPath } from "../src/core/secrets/credential-path-policy.ts";
import { createNativeTaskDirectoryBackend } from "../src/core/tasks/native-task-directory-backend.ts";
import { assessToolFailure } from "../src/kernel/tool-failure-memory.ts";

it("keeps bare, suffixed and template dotenv names under the same read policy", () => {
	for (const name of [".env", "service.env", ".env.sample", ".ENV.DEV"])
		expect(isNeverExemptReadPath(name)).toBe(true);
	for (const name of ["env", ".environment", "service.env.txt"]) expect(isNeverExemptReadPath(name)).toBe(false);
});

it("keeps named reads, search roots and read-only exemptions distinct across both path authorities", async () => {
	const policy = new CredentialPathPolicy({
		cwd: "/repo",
		flavor: "posix",
		caseSensitive: true,
		protection: {
			protectedFiles: ["/repo/project.json"],
			searchableFiles: ["/repo/project.json"],
			protectedDirectories: ["/private"],
			exemptReadDirectories: ["/private/output"],
		},
		probe: {
			homeDir: "/private",
			isFile: () => true,
			canonicalPath: (path) => (path === "/repo/link/../file.txt" ? "/private/file.dat" : path),
		},
	});
	expect(policy.isProtected("project.json")).toBe(true);
	expect(await policy.queryAsync("protected", "project.json")).toBe(true);
	expect(policy.query("storage", ".")).toBe(false);
	expect(await policy.queryAsync("storage", ".")).toBe(false);
	expect(policy.isProtected("link/../file.txt")).toBe(true);
	expect(await policy.queryAsync("protected", "link/../file.txt")).toBe(true);
	const output = policy.withCwd("~/output");
	expect(output.isProtected("log.txt")).toBe(true);
	expect(output.asReadOnly().isProtected("log.txt")).toBe(false);
	expect(await output.asReadOnly().queryAsync("protected", ".env")).toBe(true);
});

it("keeps drive-relative tokens lexical and stops extension checks on sync refusal or cancellation", async () => {
	const abort = new AbortController();
	const reason = new Error("cancel");
	const probes: string[] = [];
	const policy = new CredentialPathPolicy({
		cwd: "C:\\repo",
		flavor: "win32",
		caseSensitive: false,
		probe: {
			isFile: async (path, signal) => {
				probes.push(path);
				if (signal) abort.abort(reason);
				return true;
			},
			canonicalPath: (path) => {
				probes.push(path);
				return path;
			},
		},
	});
	expect(policy.query("token", "D:.env")).toBe(true);
	expect(await policy.queryAsync("token", "D:note.txt")).toBe(false);
	expect(() => policy.query("extension", "note.txt")).toThrow(/asynchronous authority/);
	await expect(policy.queryAsync("extension", "note.txt", abort.signal)).rejects.toBe(reason);
	expect(probes).toEqual(["C:\\repo\\note.txt", "C:\\repo\\note.txt"]);
});

it("masks complete and partial quoted passwords in command output and saved output blocks", () => {
	const maskBlock = createCredentialBlockMask({ kind: "fields" });
	for (const label of ["password ", "passphrase is ", "passwd: "]) {
		const row = `legacy ${label}'sample \\'words\\' here'; record 42`;
		expect(mockCredentialFields(row)).toBe("legacy [REDACTED]; record 42");
		expect(maskBlock(`${row}\r\n`)).toBe("legacy [REDACTED]; record 42\r\n");
		expect(mockCredentialFields(`legacy ${label}"partial value\\`)).toBe("legacy [REDACTED]");
	}
	const publicText = "password policy: required\npassword is required\npasswordless authentication";
	expect(mockCredentialFields(publicText)).toBe(publicText);
});

it("checks actual paths alongside overlong Python literals and shell filters", async () => {
	const backend = createNativeTaskDirectoryBackend();
	const assess = (name: string, args: Record<string, string>) =>
		assessCredentialExposureAsync(name, args, process.cwd(), undefined, undefined, backend);
	const literal = "a".repeat(512);
	const code = `label = "${literal}"\nprint(open("package.json").read())`;
	expect((await assess("python", { code })).kind).toBe("none");
	expect((await assess("python", { code: `${code}\nprint(open(".env").read())` })).kind).toBe("content");
	expect(
		(await assess("bash", { command: `jq 'select(.label == "${literal}")' package.json` })).reason,
	).toBeUndefined();
});

it("propagates an unreadable candidate and retains a multiline errno's diagnostic", async () => {
	const denied = Object.assign(new Error("denied"), { code: "EACCES" });
	await expect(
		assessCredentialExposureAsync("python", { code: 'open("sample.txt")' }, process.cwd(), undefined, undefined, {
			canonicalPath() {
				throw denied;
			},
		}),
	).rejects.toBe(denied);
	const assessment = assessToolFailure("ENAMETOOLONG: name too long, lstat 'line one\nline two\n'", "failed", "Error");
	expect(assessment.diagnostic).toContain("ENAMETOOLONG: name too long");
});

it("inspects nested shell payloads after unresolved POSIX option expansions", async () => {
	const backend = createNativeTaskDirectoryBackend();
	const assess = (command: string) =>
		assessCredentialExposureAsync("bash", { command }, process.cwd(), undefined, undefined, backend);

	for (const command of [
		`opts=-e; bash "$opts" -c 'grep -r needle .'`,
		`opts=-e; bash $opts -c 'grep -r needle .'`,
		`opts=-c; bash "$opts" 'grep -r needle .'`,
		`bash {-e,-c} 'grep -r needle .'`,
		`bash {a..z} -c 'grep -r needle .'`,
		`bash -{a\\\n..e..2} 'grep -r needle .'`,
		`bash -{a\\\r\n..e..2} 'grep -r needle .'`,
		`bash * -c 'grep -r needle .'`,
		`opts=-e; fish "$opts" --command='grep -r needle .'`,
		`opts=-e; fish "$opts" --init-command='grep -r needle .'`,
		`opts=-e; fish "$opts" -c'grep -r needle .'`,
		`opts=-e; fish "$opts" -C'grep -r needle .'`,
		`opts=-e; fish "$opts" -ec'grep -r needle .'`,
	]) {
		const result = await assess(command);
		expect(result.kind, command).toBe("search");
		expect(result.reason, command).toBeDefined();
	}

	expect((await assess(`bash '$opts' -c 'grep -r needle .'`)).kind).toBe("none");
	expect((await assess(`bash '{-e,-c}' 'grep -r needle .'`)).kind).toBe("none");
	expect((await assess(`bash \\{-e,-c\\} 'grep -r needle .'`)).kind).toBe("none");
	expect((await assess(`bash '-{a\\\n..e..2}' 'grep -r needle .'`)).kind).toBe("none");
	expect((await assess(`bash -\\{a\\\n..e..2\\} 'grep -r needle .'`)).kind).toBe("none");
	expect((await assess(`bash -{a\\\\\n..e..2} 'grep -r needle .'`)).kind).toBe("none");
	expect((await assess(`bash -c 'echo ok' *.ts`)).kind).toBe("none");
	expect((await assess(`opts=-e; bash "$opts" -c 'echo ok'`)).kind).toBe("none");
});

it("bounds nested script candidates at the first argument that cannot disappear", async () => {
	const backend = createNativeTaskDirectoryBackend();
	const assess = (command: string) =>
		assessCredentialExposureAsync("bash", { command }, process.cwd(), undefined, undefined, backend);
	for (const operand of ["$e", '"$@"', `"\${arr[@]}"`, `"\${e:-$@}"`, "$a $b"]) {
		for (const end of ["--", "-"]) {
			const command = `bash -c ${end} ${operand} 'grep -r needle .'`;
			expect((await assess(command)).kind, command).toBe("search");
		}
	}
	for (const command of [
		`bash -c -o $e 'grep -r needle .'`,
		`bash -c -- "$e" 'grep -r needle .'`,
		`bash -c - "$e" 'grep -r needle .'`,
		`bash -c -- "\${e:-"hi"}" 'grep -r needle .'`,
		`bash -c -- $a "$b" 'grep -r needle .'`,
		`bash -- "$f" 'grep -r needle .'`,
		`fish -c "$e" 'grep -r needle .'`,
		`fish -- "$f" 'grep -r needle .'`,
	]) {
		const result = await assess(command);
		expect(result.kind, command).toBe(command.includes("-o $e") ? "search" : "none");
	}
});
