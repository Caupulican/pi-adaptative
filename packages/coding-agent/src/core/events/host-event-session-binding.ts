/**
 * Opens the host-event binding of a session (`HostEventSessionController`) over its coordinator's ports: the binding is the
 * session's, fenced to the session manager, id and file it was opened for, and every accepted event lands in the shared
 * task ledger. The coordinator (`BackgroundLaneController`) keeps the open bindings and the last root delivery.
 */

import type { WorkerDelegationController } from "../delegation/worker-delegation-controller.ts";
import { captureWorkerReceiptOrigin } from "../delegation/worker-receipt-origin.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import { type ParentWakeDelivery, parentTurnWakes, parentWakeDelivery } from "../proactivity/proactivity-controller.ts";
import { captureSessionBinding, isSessionBindingCurrent } from "../storage/session-snapshot.ts";
import type { CiAttemptTerminalEvent } from "./host-event-contract.ts";
import { HostEventSessionController, type HostEventSessionControllerDeps } from "./host-event-session-controller.ts";

export interface HostEventSessionBindingPorts {
	readonly deps: BackgroundLaneControllerDeps;
	aggregateDay(): ReturnType<BackgroundLaneControllerDeps["aggregateUsageWindow"]>;
	/** The shared task ledger's runtime; read once the binding is known current. */
	runtime(): DurableTaskRuntime;
	workerController(): Pick<WorkerDelegationController, "getAgentControl">;
	rootDelivered(delivery: ParentWakeDelivery): void;
	/** The parent-input port a root delivery is appended through (the coordinator's outward call site). */
	deliverParent: HostEventSessionControllerDeps["deliverParent"];
	/**
	 * Whether a CI result reaches the session through one of its own watches, which makes its root delivery a copy. A
	 * delivery whose input the transcript already holds is the delivery's to reconcile, never settled as a copy.
	 */
	reportedByWatch(event: CiAttemptTerminalEvent): boolean;
	warn(message: string): void;
	retired(controller: HostEventSessionController): void;
}

export function openHostEventSessionBinding(
	ports: HostEventSessionBindingPorts,
	signal: AbortSignal,
): HostEventSessionController {
	const { deps } = ports;
	const binding = captureSessionBinding(deps.getSessionManager());
	const { session: manager, sessionId } = binding;
	const assertCurrent = () => {
		signal.throwIfAborted();
		if (deps.isDisposed() || !isSessionBindingCurrent(deps.getSessionManager(), binding))
			throw new Error("Host events belong to a retired session.");
	};
	assertCurrent();
	return new HostEventSessionController({
		runtime: ports.runtime(),
		agentDir: deps.getAgentDir(),
		sessionId,
		signal,
		assertCurrent,
		captureOrigin: () => captureWorkerReceiptOrigin(manager, assertCurrent),
		canDeliver: () => !deps.isDisposed() && deps.getSettingsManager().getProactivitySettings().enabled,
		subscribeContext: (listener) => deps.subscribeForegroundActivity(listener),
		subscribeSettings: (listener) => deps.getSettingsManager().subscribeChanges(listener),
		admitRootDelivery: async (deliveryId) => {
			// A replay must repeat the saved metadata, so a saved delivery is never measured again.
			const saved = manager.getParentInput(deliveryId);
			if (saved) return { mode: saved.metadata.mode };
			return parentWakeDelivery(
				parentTurnWakes(await ports.aggregateDay()),
				deps.getSettingsManager().getProactivitySettings().maxTurnWakesPerDay,
			);
		},
		rootDelivered: (delivery) => ports.rootDelivered(delivery),
		reportedByWatch: (event, deliveryId) =>
			manager.getParentInput(deliveryId) === undefined && ports.reportedByWatch(event),
		deliverParent: (input, options) => ports.deliverParent(input, options),
		heldParentInputs: () =>
			manager.getPendingParentInputs("next-owner-turn").map((input) => input.metadata.deliveryId),
		skipParentInput: (deliveryId, reason) => manager.skipPendingParentInput(deliveryId, reason),
		deliverTask: async (delivery, active) => {
			const control = ports.workerController().getAgentControl();
			return control.deliverHostEvent ? control.deliverHostEvent(delivery, active) : "unavailable";
		},
		reconcileTask: (delivery) => {
			const control = ports.workerController().getAgentControl();
			if (!control.reconcileHostEventDelivery) throw new Error("Host event reconciliation is unavailable.");
			control.reconcileHostEventDelivery(delivery);
		},
		observeNotice: (kind, read) => deps.observeHarnessNotice?.(kind, read),
		warn: (message) => ports.warn(message),
		retired: (retired) => ports.retired(retired),
	});
}
