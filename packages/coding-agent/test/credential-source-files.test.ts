/** Synthetic bootstrap and migration documents exercise the same bounded reader. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { discoverMachineCredentialSession } from "../src/core/secrets/credential-machine-session.ts";
import {
	readBoundedCredentialFile,
	resolveCredentialMigrationSources,
} from "../src/core/secrets/credential-migration-source.ts";
import { MAX_DOTENV_VALUE_BYTES } from "../src/core/secrets/secret-dotenv.ts";

const openFile = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (load) => {
	const fs = await load<typeof import("node:fs/promises")>();
	return { ...fs, open: openFile.mockImplementation(fs.open) };
});

it("clears a partial read before closing on cancellation", async () => {
	const controller = new AbortController();
	let partial: Buffer | undefined;
	const close = vi.fn(async () => partial?.equals(Buffer.alloc(5)));
	const read = vi.fn(async (buffer: Buffer) => {
		partial = buffer;
		buffer.fill(42);
		controller.abort();
		return { bytesRead: 2 };
	});
	openFile.mockResolvedValueOnce({ stat: async () => ({ isFile: () => true, size: 4 }), read, close });
	await expect(readBoundedCredentialFile("synthetic", 4, controller.signal)).rejects.toMatchObject({
		code: "source_unavailable",
		message: "Credential migration cancelled.",
	});
	expect(read).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
	await expect(close.mock.results[0]?.value).resolves.toBe(true);
});

it("skips oversized bootstrap files while migration reports an invalid source", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-credential-source-"));
	try {
		const path = join(root, "input");
		const fallback = join(root, "fallback");
		const environment = { XDG_CONFIG_HOME: root };
		const source = { kind: "file", path: "input", variable: "EXAMPLE" } as const;
		await writeFile(path, "x".repeat(MAX_DOTENV_VALUE_BYTES + 1));
		await writeFile(fallback, "BW_SESSION=synthetic");
		await expect(
			discoverMachineCredentialSession({ environment, candidateFiles: [path, fallback] }),
		).resolves.toEqual({ provider: "bitwarden_password_manager", sessionKey: "synthetic" });
		await expect(resolveCredentialMigrationSources([source], root, undefined, environment)).rejects.toMatchObject({
			code: "invalid_source",
		});
		const value = "x".repeat(MAX_DOTENV_VALUE_BYTES);
		await writeFile(path, value);
		await expect(resolveCredentialMigrationSources([source], root, undefined, environment)).resolves.toEqual([
			{ name: source.variable, value },
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
