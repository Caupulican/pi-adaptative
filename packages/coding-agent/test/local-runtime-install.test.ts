import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BONSAI_27B, PrismLlamaCppRuntime } from "../src/core/models/llamacpp-runtime.ts";
import { OllamaRuntime } from "../src/core/models/local-runtime.ts";
import { NeedleRuntime } from "../src/core/models/needle-runtime.ts";
import { ensurePrismModelFilesThenServe } from "../src/core/models/prism-llamacpp-lifecycle.ts";
import { writeRuntimeManifest } from "../src/core/models/runtime-process.ts";

let agentDir: string;
beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-runtime-install-"));
});
afterEach(() => rmSync(agentDir, { recursive: true, force: true }));

it("keeps the two install formats distinct and never serves a missing Prism binary", async () => {
	const fetchFn = vi.fn<typeof fetch>();
	const prism = new PrismLlamaCppRuntime({ agentDir, deps: { fetchFn } });
	const needle = new NeedleRuntime({ agentDir, deps: { hasCommand: () => false } });
	for (const dir of [prism.runtimeDir(), needle.runtimeDir()]) {
		mkdirSync(dir, { recursive: true });
		writeRuntimeManifest(dir, { release: "pinned", binaryRelPath: "llama-server", backend: "cuda" });
	}
	expect((await needle.detect()).commit).toBeUndefined();
	expect(await prism.detect()).toMatchObject({ release: "pinned", runtimeInstalled: false });
	expect(await prism.serve({ modelPath: "file", modelAlias: "alias", port: 8911, numCtx: 512 })).toEqual({
		ok: false,
		error: "binary-missing",
	});
	expect(fetchFn).not.toHaveBeenCalled();
	writeFileSync(join(prism.runtimeDir(), "llama-server"), "");
	expect((await prism.detect()).runtimeInstalled).toBe(true);
	writeRuntimeManifest(prism.runtimeDir(), { commit: "needle", entryCommand: "needle" });
	expect(await prism.detect()).toEqual({ runtimeInstalled: false });
});

it("applies the same pin to fresh and cached Needle weights without replacing a rejected cache entry", async () => {
	const fetchFn = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response("bad"))
		.mockResolvedValueOnce(new Response("pin"));
	const runtime = new NeedleRuntime({
		agentDir,
		deps: {
			fetchFn,
			weightsIntegrity: {
				bytes: 3,
				sha256: createHash("sha256").update("pin").digest("hex"),
			},
		},
	});
	const rejected = { ok: false, error: expect.stringMatching(/^integrity-fail:/) };
	expect(await runtime.downloadWeights()).toEqual(rejected);
	expect(await runtime.downloadWeights()).toEqual({ ok: true, path: runtime.checkpointPath() });
	expect(await runtime.downloadWeights()).toMatchObject({ ok: true, skipped: true });
	writeFileSync(runtime.checkpointPath(), "bad");
	expect(await runtime.downloadWeights()).toEqual(rejected);
	expect(readFileSync(runtime.checkpointPath(), "utf8")).toBe("bad");
	expect(fetchFn).toHaveBeenCalledTimes(2);
});

it("imports manifests before blobs and counts only successful blob copies on a cross-device fallback", () => {
	const linkFile = vi.fn(() => {
		expect(readFileSync(join(agentDir, "models", "ollama", "manifests", "item"), "utf8")).toBe("manifests");
		throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
	});
	const runtime = new OllamaRuntime({ agentDir, deps: { homeDir: agentDir, linkFile } });
	for (const kind of ["manifests", "blobs"]) {
		const dir = join(runtime.userModelsDir(), kind);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "item"), kind);
	}
	expect(runtime.importUserModels()).toMatchObject({ manifestsImported: 1, blobsCopied: 1, bytesImported: 5 });
	expect(runtime.importUserModels()).toMatchObject({ manifestsSkipped: 1, blobsSkipped: 1, bytesImported: 0 });
	expect(linkFile).toHaveBeenCalledTimes(1);
});

it("preserves Ollama's terminal error even after success and without a trailing newline", async () => {
	const response = new Response('{"status":"success"}\n{"error":"rejected"}');
	const runtime = new OllamaRuntime({ agentDir, deps: { fetchFn: async () => response } });
	expect(await runtime.pull("test")).toEqual({ ok: false, error: "rejected" });
	expect(response.body?.locked).toBe(false);
});

it("refuses a running or foreign runtime and honors cancellation while detecting it", async () => {
	const runtime = new OllamaRuntime({ agentDir });
	const errors = { running: "already running", binary: "foreign binary" };
	const abort = new AbortController();
	const idle = {
		serverUp: false,
		binarySource: "pi-owned",
		serverUrl: "unused",
		managedByPi: false,
		ownedModelsDir: agentDir,
		userModelsDir: agentDir,
		ownedStore: { kind: "pi-owned", path: agentDir, modelCount: 0 },
		userStore: { kind: "user", path: agentDir, modelCount: 0 },
		serverModels: [],
	} satisfies Awaited<ReturnType<typeof runtime.detect>>;
	const detect = vi.spyOn(runtime, "detect").mockResolvedValue(idle);
	const start = vi.spyOn(runtime, "start").mockResolvedValue({ started: true, reason: "" });
	detect.mockResolvedValueOnce({ ...idle, serverUp: true }).mockResolvedValueOnce({ ...idle, binarySource: "system" });
	await expect(runtime.startExclusiveOwned(abort.signal, errors)).rejects.toThrow(errors.running);
	await expect(runtime.startExclusiveOwned(abort.signal, errors)).rejects.toThrow(errors.binary);
	const pending = runtime.startExclusiveOwned(abort.signal, errors);
	abort.abort();
	await expect(pending).rejects.toBe(abort.signal.reason);
	expect(start).not.toHaveBeenCalled();
	await runtime.startExclusiveOwned(new AbortController().signal, errors);
	expect(start).toHaveBeenCalledExactlyOnceWith({ retainForOperation: true });
	start.mockResolvedValueOnce({ started: false, reason: "busy" });
	await expect(runtime.startExclusiveOwned(new AbortController().signal, errors)).rejects.toThrow(
		"Ollama start: busy",
	);
});

it("keeps live inventory errors separate from listener failure and strict list reads", async () => {
	const fetchFn = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ models: [{ name: "ok", size: 20, digest: "a" }] }))
		.mockResolvedValueOnce(Response.json({ models: "bad" }))
		.mockResolvedValueOnce(new Response("bad"));
	const runtime = new OllamaRuntime({ agentDir, deps: { fetchFn, existsFn: () => false } });
	expect(await runtime.detect()).toMatchObject({
		serverUp: true,
		serverModels: [{ name: "ok", sizeBytes: 20, digest: "a" }],
	});
	expect(await runtime.detect()).toMatchObject({
		serverUp: true,
		serverModels: [],
		serverModelsError: expect.stringContaining("Invalid Ollama"),
	});
	await expect(runtime.list()).rejects.toThrow();
});

it("stopping during a Prism download prevents projector work and a late serve", async () => {
	const runtime = new PrismLlamaCppRuntime({ agentDir });
	const download = vi.spyOn(runtime, "downloadModel").mockResolvedValue({ ok: true, path: "weights" });
	const serve = vi.spyOn(runtime, "serve").mockRejectedValue(new Error("unexpected serve"));
	const pending = ensurePrismModelFilesThenServe(runtime, BONSAI_27B, { port: 8090, numCtx: 4096 }, () => {});
	runtime.stop();
	await expect(pending).resolves.toMatchObject({ ok: false, error: "serve_cancelled" });
	expect(download).toHaveBeenCalledTimes(1);
	expect(serve).not.toHaveBeenCalled();
});
