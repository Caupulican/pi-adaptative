/** A short local sign-in state for the login dialog and model pickers. */

import { interfaceText } from "../core/language/interface-text.ts";
import type { AuthStatus } from "../core/storage/auth-storage.ts";
import type { StoredOAuthStatus } from "../core/storage/oauth-credential-status.ts";

function oauthWarning(status: StoredOAuthStatus | undefined): string | undefined {
	if (!status) return undefined;
	const words = interfaceText().dialogs.oauth;
	if (status.status === "error") return words.unusable;
	if (status.refreshRefused) return words.refreshRefused;
	if (status.status === "expired") return status.refreshable ? words.refreshPending : words.expired;
	if (status.metadataStale) return words.metadataStale;
	if (status.status === "expiring_soon") return words.expiring;
	return undefined;
}

export function authStatusDetail(status: AuthStatus): { text: string; warning: boolean } | undefined {
	const warning = oauthWarning(status.oauth);
	const words = interfaceText().dialogs.oauth;
	if (status.source === "session") {
		const label = status.oauth ? words.sessionSubscription : words.sessionApiKey;
		return { text: warning ? label + " · " + warning : label, warning: true };
	}
	if (warning) return { text: warning, warning: true };
	return status.oauth?.permanent ? { text: words.noExpiry, warning: false } : undefined;
}
