/** Shared human input activity module relocated into its owning architectural layer. */

import type { HumanInputRequest } from "./human-input-request.ts";
import { IndependentObserverSet } from "./observer-dispatch.ts";
import { reportTerminalFailure } from "./terminal-warnings.ts";

export interface HumanInputActivity {
	phase: "waiting" | "settled";
	request: HumanInputRequest;
}
type Listener = (activity: HumanInputActivity) => void;
interface ActivityScope {
	listeners: IndependentObserverSet<Listener>;
	pending: Map<string, HumanInputRequest>;
}
const scopes = new WeakMap<object, ActivityScope>();

// One weakly held scope per session. Retiring an old listener cannot detach a newer subscription.
function activityScope(owner: object): ActivityScope {
	let scope = scopes.get(owner);
	if (!scope) {
		scope = { listeners: new IndependentObserverSet(), pending: new Map() };
		scopes.set(owner, scope);
	}
	return scope;
}

const observerFailed = (error: unknown) => reportTerminalFailure("Human input activity observer", error);

export function subscribeHumanInputActivity(owner: object, listener: Listener): () => void {
	const { listeners, pending } = activityScope(owner);
	const unsubscribe = listeners.subscribe(listener);
	for (const request of [...pending.values()]) {
		if (pending.get(request.requestId) !== request) continue;
		try {
			listener({ phase: "waiting", request });
		} catch (error) {
			observerFailed(error);
		}
	}
	return unsubscribe;
}

/** Called only by the mandatory human-input presentation owner. Observers cannot own or cancel the request. */
export function publishHumanInputActivity(owner: object, activity: HumanInputActivity): void {
	const scope = activity.phase === "waiting" ? activityScope(owner) : scopes.get(owner);
	if (!scope) return;
	if (activity.phase === "waiting") scope.pending.set(activity.request.requestId, activity.request);
	else scope.pending.delete(activity.request.requestId);
	scope.listeners.notify((listener) => listener(activity), observerFailed);
}
