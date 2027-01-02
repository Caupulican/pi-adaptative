/** Windows push coverage. Every entry must also run in the complete release suite. */
const WINDOWS_BOUNDARY_FILES = [
	// Combined root, plan and fleet journeys exercise Windows lifecycle and handoffs.
	"packages/coding-agent/test/harness-interactions.test.ts",
	"packages/coding-agent/test/harness-interactions-standalone-off.test.ts",
	"packages/coding-agent/test/harness-interactions-orchestration.test.ts",
	"packages/coding-agent/test/harness-interactions-plans-fleet.test.ts",
	"packages/coding-agent/test/harness-calibration-and-multirepo-regressions.test.ts",
	"packages/coding-agent/test/project-rule-delivery-tags-5b1.test.ts",
	"packages/coding-agent/test/project-rule-delivery-5b4c-5b5.test.ts",
	"packages/coding-agent/test/project-rule-delivery-5b6-5b7.test.ts",
	"packages/coding-agent/test/project-rule-delivery-5b8b-5b3.test.ts",
	"packages/coding-agent/test/project-rule-composition-core.test.ts",
	"packages/coding-agent/test/repo-tier-and-test-guard.test.ts",
	"packages/coding-agent/test/codemode-tools.test.ts",
	"packages/coding-agent/test/sdk-public-surface-r29-r37.test.ts",
	"packages/coding-agent/test/sdk-public-surface-paths-tx.test.ts",
	"packages/coding-agent/test/verification-cross-repo-and-storage.test.ts",
	"packages/coding-agent/test/worker-lane-isolation-relocation.test.ts",

	// File locking, ACLs, named pipes, PowerShell and process termination.
	"packages/coding-agent/test/continuous-chat-scheduler-win32-ebusy.test.ts",
	"packages/coding-agent/test/crash-durability-and-ci-dedupe.test.ts",
	"packages/coding-agent/test/windows-user-acl.test.ts",
	"packages/coding-agent/test/virtual-windows-acl.test.ts",
	"packages/coding-agent/test/chat-state.test.ts",
	"packages/coding-agent/test/chat-transport.test.ts",
	"packages/coding-agent/test/lesson-candidates.test.ts",
	"packages/coding-agent/test/process-termination-protection.test.ts",
	"packages/coding-agent/test/composition-contract.test.ts",
	"packages/coding-agent/test/credential-path-probe.test.ts",
	"packages/coding-agent/test/metacognitive-receipts.test.ts",

	// Child processes, daemons, IPC, RPC and local socket/DNS boundaries.
	"packages/coding-agent/test/linked-daemon-crash.test.ts",
	"packages/coding-agent/test/rpc-client-turns.test.ts",
	"packages/coding-agent/test/interactive-startup.test.ts",
	"packages/coding-agent/test/web-client-and-cache.test.ts",
	"packages/coding-agent/test/lan-local-endpoint.test.ts",
	"packages/coding-agent/test/outbox-site-ratchet.test.ts",

	// Git, worktree sync and workspace write-scope boundaries.
	"packages/coding-agent/test/worktree-sync-scoped-commit.test.ts",
	"packages/coding-agent/test/git-filter-display.test.ts",
	"packages/coding-agent/test/session-work-diff.test.ts",
	"packages/coding-agent/test/publication-secrets.test.ts",
	"packages/coding-agent/test/repo-read-local-environment.test.ts",
	"packages/coding-agent/test/worker-write-overlap.test.ts",
	"packages/coding-agent/test/worker-write-reservation-scope.test.ts",

	// Filesystem layout, symlinks, permissions, discovery and SQLite handle disposal.
	"packages/coding-agent/test/migration-layout.test.ts",
	"packages/coding-agent/test/runtime-artifact-store.test.ts",
	"packages/coding-agent/test/bundled-skills-superiority.test.ts",
	"packages/coding-agent/test/jev-calibration-and-evolution.test.ts",
	"packages/coding-agent/test/file-range-digest.test.ts",
	"packages/coding-agent/test/bundled-skill-refresh.test.ts",
	"packages/coding-agent/test/skill-discovery-hygiene-and-reliability.test.ts",
	"packages/coding-agent/test/peer-consultation.test.ts",
	"packages/coding-agent/test/cache-expiry-policy.test.ts",
	"packages/coding-agent/test/state-store-retention.test.ts",
	"packages/coding-agent/test/continuous-chat-scheduler-retry-budget.test.ts",

	// Critical session persistence, recovery, shutdown, auth, compaction and disk-backed UI boundaries.
	"packages/coding-agent/test/agent-session-runtime.test.ts",
	"packages/coding-agent/test/auth-command-persistence.test.ts",
	"packages/coding-agent/test/resource-profile-persistence.test.ts",
	"packages/coding-agent/test/session-recovery-reader.test.ts",
	"packages/coding-agent/test/session-shutdown.test.ts",
	"packages/coding-agent/test/session-history-page.test.ts",
	"packages/coding-agent/test/session-selector-cache.test.ts",
	"packages/coding-agent/test/session-accounting-history.test.ts",
	"packages/coding-agent/test/session-prompt-ledger.test.ts",
	"packages/coding-agent/test/compaction-owner-history.test.ts",
	"packages/coding-agent/test/compaction-run-handoff.test.ts",
	"packages/coding-agent/test/continuous-chat-restart-cost-witness.test.ts",
	"packages/coding-agent/test/continuous-chat-spend-durable.test.ts",
	"packages/coding-agent/test/cowork-session-binding.test.ts",
	"packages/coding-agent/test/clipboard-paste-lifetime.test.ts",
	"packages/coding-agent/test/extension-external-editor.test.ts",

	// Client discovery and loopback OAuth.
	"packages/ai/test/client-identity-sync.test.ts",
	"packages/ai/test/anthropic-oauth.test.ts",
	"packages/ai/test/command-code-oauth.test.ts",
];

export function windowsBoundaryFiles(ordinary) {
	const selected = new Set(WINDOWS_BOUNDARY_FILES);
	if (selected.size !== WINDOWS_BOUNDARY_FILES.length) throw new Error("Duplicate Windows boundary test");
	for (const file of selected) {
		if (!ordinary.has(file)) throw new Error("Unregistered Windows boundary test: " + file);
	}
	return [...selected];
}
