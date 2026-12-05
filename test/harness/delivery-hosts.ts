// The webhook deliveries on the in-memory hosts of the test harness: whether the Dispatcher still works on a delivery,
// and the retry of each delivery whose dispatch a stop cut off. A durable host gives the `Dispatch` policy such an
// event again by itself; the in-memory platform does not, so the harness sends `RetryDispatch` at a boot.
import * as Effect from "effect/Effect";
import { DeliveryInbox, RetryDispatch } from "../../src/program/delivery-inbox.ts";
import type { InMemoryDomain } from "./program-hosts.ts";

/** The inboxes that received a delivery on this platform. */
function inboxesOf(domain: InMemoryDomain): Set<string> {
	return new Set(domain.control.commits.filter((c) => c.aggregate === "DeliveryInbox").map((c) => c.id));
}

/** Whether the Dispatcher works on the delivery `deliveryId`: an inbox has it, and it does not wait for a retry. */
export function deliveryPending(domain: InMemoryDomain, deliveryId: string) {
	return Effect.gen(function* () {
		const inboxes = yield* DeliveryInbox;
		for (const id of inboxesOf(domain)) {
			if ((yield* inboxes.get(id)).pending.some((p) => p.deliveryId === deliveryId && !p.waiting)) return true;
		}
		return false;
	}).pipe(Effect.orDie);
}

/**
 * Give each pending delivery to the Dispatcher again, as a durable host does after a stop. A delivery that waits for
 * its retry keeps its scheduled `RetryDispatch`.
 */
export function resumeDeliveries(domain: InMemoryDomain) {
	return Effect.gen(function* () {
		const inboxes = yield* DeliveryInbox;
		for (const id of inboxesOf(domain)) {
			for (const { deliveryId, waiting } of (yield* inboxes.get(id)).pending) if (!waiting) yield* inboxes.send(new RetryDispatch({ inbox: id, deliveryId }));
		}
	}).pipe(Effect.orDie);
}
