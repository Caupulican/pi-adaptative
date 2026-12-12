/** Builds host context records with byte-stable identity across planning retries. */

import { createCustomMessage } from "../../kernel/messages.ts";
import { sha256Prefix } from "../../kernel/utils/sha256.ts";

export function providerTransient(kind: string, content: string, details?: unknown) {
	return createCustomMessage(kind, content, false, details, new Date(sha256Prefix(content, 6)).toISOString());
}
