// The webhook deliveries on the in-memory hosts of the test harness: whether the Dispatcher finished with a delivery,
// and the retry of each delivery whose dispatch a stop cut off. A durable host gives the `Dispatch` policy such an
// event again by itself; the in-memory platform does not, so the harness sends `RetryDispatch` at a boot.
import * as Effect from "effect/Effect";
import { DeliveryInbox, RetryDispatch } from "../../src/program/delivery-inbox.ts";
import type { InMemoryDomain } from "./program-hosts.ts";

/** The inboxes that received a delivery on this platform. */
function inboxesOf(domain: InMemoryDomain): Set<string> {
	return new Set(domain.control.commits.filter((c) => c.aggregate === "DeliveryInbox").map((c) => c.id));
}

/** Whether an inbox has the delivery `deliveryId` and the Dispatcher did not finish with it. */
export function deliveryPending(domain: InMemoryDomain, deliveryId: string) {
	return Effect.gen(function* () {
		const inboxes = yield* DeliveryInbox;
		for (const id of inboxesOf(domain)) {
			if ((yield* inboxes.get(id)).pending.some((p) => p.deliveryId === deliveryId)) return true;
		}
		return false;
	}).pipe(Effect.orDie);
}

/** Give each pending delivery to the Dispatcher again, as a durable host does after a stop. */
export function resumeDeliveries(domain: InMemoryDomain) {
	return Effect.gen(function* () {
		const inboxes = yield* DeliveryInbox;
		for (const id of inboxesOf(domain)) {
			for (const { deliveryId } of (yield* inboxes.get(id)).pending) yield* inboxes.send(new RetryDispatch({ inbox: id, deliveryId }));
		}
	}).pipe(Effect.orDie);
}
