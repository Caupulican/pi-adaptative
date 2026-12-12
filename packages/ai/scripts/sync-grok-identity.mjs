import { REVIEWED_XAI_INSTALLATIONS } from "../src/providers/xai-cli-identity.ts";
import { syncReviewedClientIdentity } from "./sync-client-identity-core.mjs";

await syncReviewedClientIdentity({
	command: "grok",
	label: "Grok",
	provider: "xai",
	versionPattern: /^grok (\d+\.\d+\.\d+) \([0-9a-f]+\)(?: \[(?:stable|alpha)\])?$/,
	reviewedInstallations: REVIEWED_XAI_INSTALLATIONS,
	config: (version) => ({ version }),
});
