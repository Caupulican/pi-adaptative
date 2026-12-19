import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel, registerBuiltInApiProviders } from "@caupulican/pi-ai";
import { streamSimple } from "@caupulican/pi-ai/stream";
import { expect, it, vi } from "vitest";
import { ModelAdaptationStore } from "../src/core/models/adaptation-store.ts";
import { openProviderAdmission } from "../src/core/provider-admission/gate.ts";
import { isolatedProviderSession } from "../src/core/provider-session-identity.ts";
import { buildSessionStreamFn, markGuardedProviderHandoffStream } from "../src/core/session-stream-chain.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { SYSTEM_TIMER_SOURCE } from "../src/core/util/timer-port.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("keeps one native owner through the raw and guarded stream chains without dispatching a stale child", async () => {
	registerBuiltInApiProviders();
	const model = getModel("command-code", "claude-sonnet-4-6");
	if (!model) throw new Error("Expected the Command Code fixture model.");
	const dir = mkdtempSync(join(tmpdir(), "pi-cc-chain-"));
	const adaptation = new ModelAdaptationStore(join(dir, "adaptation.json"));
	try {
		const sessionManager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const sessionId = sessionManager.getSessionId();
		const admission = openProviderAdmission(dir, sessionId, SYSTEM_TIMER_SOURCE);
		const shared = {
			settingsManager: SettingsManager.inMemory(),
			sessionManager,
			modelAdaptationStore: adaptation,
			providerAdmissionLedger: admission.ledger,
			providerLimitStore: admission.limits,
			modelExhaustion: () => undefined,
			agentDir: dir,
			authStorage: AuthStorage.inMemory(),
			getRepetitionGuardRepeats: () => 0,
			getStreamIdleOptionsOverride: () => undefined,
		};
		const raw = buildSessionStreamFn({ ...shared, baseStreamFn: streamSimple });
		const guarded = buildSessionStreamFn({
			...shared,
			baseStreamFn: markGuardedProviderHandoffStream((target, context, options) =>
				streamSimple(target, context, options),
			),
		});
		const posts: Array<{ owner: string | null; thread: string }> = [];
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			posts.push({
				owner: new Headers(init.headers).get("x-session-id"),
				thread: JSON.parse(String(init.body)).threadId,
			});
			return new Response('{"type":"text-delta","text":"ok"}\n{"type":"finish","finishReason":"stop"}\n');
		});
		const context = { messages: [{ role: "user" as const, content: "Inspect.", timestamp: 1 }] };
		const auth = { apiKey: "fixture-key", maxRetries: 0 };
		const child = isolatedProviderSession(model, sessionId, { conversationId: "child", systemPrompt: "Inspect." });
		for (const send of [raw, guarded]) {
			for (const identity of [{ sessionId }, child]) {
				const stream = await send(model, context, { ...auth, ...identity });
				expect((await stream.result()).stopReason).toBe("stop");
			}
		}
		expect(posts.map((post) => post.owner)).toEqual(Array(4).fill(sessionId));
		expect(posts[0].thread).toBe(sessionId);
		expect(posts[1].thread).toMatch(/^[\da-f-]{36}$/);
		expect(posts[1].thread).not.toBe(sessionId);
		expect(posts.slice(2)).toEqual(posts.slice(0, 2));

		sessionManager.newSession();
		const stale = await guarded(model, context, { ...auth, ...child });
		expect((await stale.result()).errorMessage).toContain("Command Code session changed");
		expect(posts).toHaveLength(4);
	} finally {
		vi.unstubAllGlobals();
		adaptation.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
