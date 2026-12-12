import { REVIEWED_ANTIGRAVITY_INSTALLATIONS } from "../src/utils/antigravity.ts";
import { syncReviewedClientIdentity } from "./sync-client-identity-core.mjs";

await syncReviewedClientIdentity({
	command: "agy",
	label: "AGY",
	provider: "antigravity",
	versionPattern: /^(\d+\.\d+\.\d+)$/,
	reviewedInstallations: REVIEWED_ANTIGRAVITY_INSTALLATIONS,
	config: (version) => ({ version, userAgentPrefix: `antigravity/cli/${version}` }),
});
