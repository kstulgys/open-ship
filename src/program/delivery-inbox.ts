// The webhook deliveries of an Instance as commands. The route checks the signature of a delivery and sends
// `ReceiveDelivery` to the inbox of its pull request (or of its Repo, for an event of a whole Repo), with the delivery
// ID as the command ID: a redelivery gets the receipt of the first one and decides nothing. The `Dispatch` policy then
// runs the Dispatcher on the delivery and marks it dispatched. A dispatch that fails stays pending and waits: the policy
// schedules `RetryDispatch`, which gives the delivery to the Dispatcher again. A delivery whose dispatch a stop cut
// off stays pending too, and a durable host gives the policy the event again, so the delivery is not lost.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { repoFullName } from "../forge/forge.ts";
import type { ForgeEvent } from "../forge/webhooks.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** A delivery that the Dispatcher can act on: every event of the Forge except `unhandled`. */
export type DispatchableEvent = Exclude<ForgeEvent, { readonly kind: "unhandled" }>;

/**
 * The event of a delivery, as `readWebhook` read it from the checked payload. It is plain JSON: a key whose value is
 * `undefined` can go, and the Dispatcher reads such a key and a missing key the same way.
 */
const DeliveryEvent = Schema.Unknown;

/**
 * A delivery that the inbox received and that the Dispatcher did not finish yet. `failures`: how many dispatches of it
 * failed. `waiting`: its last dispatch failed, and it waits for its `RetryDispatch`.
 */
const PendingDelivery = Schema.Struct({ deliveryId: Schema.String, event: DeliveryEvent, failures: Schema.Int, waiting: Schema.Boolean });

/**
 * The inbox of a delivery: the pull request that it is about (`<instance>/owner/repo#n`), or the Repo
 * (`<instance>/owner/repo`) for a push, a merge group, a check suite or a check run.
 */
export function inboxIdOf(instance: InstanceId, event: DispatchableEvent): string {
	const number = "pullRequest" in event ? event.pullRequest.number : "number" in event ? event.number : undefined;
	const repo = repoFullName(event.repo);
	return objectKey(instance, number === undefined ? repo : `${repo}#${number}`);
}

export class DeliveryReceived extends Domain.Event("DeliveryReceived", { deliveryId: Schema.String, event: DeliveryEvent }) {}
export class DeliveryDispatched extends Domain.Event("DeliveryDispatched", { deliveryId: Schema.String }) {}
/** A dispatch of a delivery failed: the delivery waits for its retry. */
export class DispatchFailed extends Domain.Event("DispatchFailed", { deliveryId: Schema.String }) {}
/** A pending delivery goes to the Dispatcher again. `failures`: how many dispatches of it failed before. */
export class DispatchRetried extends Domain.Event("DispatchRetried", { deliveryId: Schema.String, event: DeliveryEvent, failures: Schema.Int }) {}

/** A webhook delivery whose signature the route checked. Send it with the delivery ID as the command ID. */
export class ReceiveDelivery extends Domain.Command("ReceiveDelivery", {
	input: { inbox: Schema.String, deliveryId: Schema.String, event: DeliveryEvent },
	events: [DeliveryReceived],
}) {}

/** The Dispatcher finished with a delivery. */
export class MarkDispatched extends Domain.Command("MarkDispatched", {
	input: { inbox: Schema.String, deliveryId: Schema.String },
	events: [DeliveryDispatched],
}) {}

/** A dispatch of a delivery failed. The `Dispatch` policy then schedules its `RetryDispatch`. */
export class FailDispatch extends Domain.Command("FailDispatch", {
	input: { inbox: Schema.String, deliveryId: Schema.String },
	events: [DispatchFailed],
}) {}

/**
 * Give a pending delivery to the Dispatcher again. The `Dispatch` policy schedules it after a dispatch that failed. A
 * durable host gives the policy the event again by itself when a stop cuts a dispatch off. The in-memory host of the
 * tests does not, so its harness sends this command at a boot.
 */
export class RetryDispatch extends Domain.Command("RetryDispatch", {
	input: { inbox: Schema.String, deliveryId: Schema.String },
	events: [DispatchRetried],
}) {}

export class DeliveryInbox extends Domain.Aggregate("DeliveryInbox", {
	id: Schema.String,
	state: Schema.Struct({ pending: Schema.Array(PendingDelivery) }),
	initial: { pending: [] },
	commands: [ReceiveDelivery, MarkDispatched, FailDispatch, RetryDispatch],
	keyOf: (command) => command.inbox,
	decide: {
		ReceiveDelivery: (state, { deliveryId, event }) =>
			state.pending.some((p) => p.deliveryId === deliveryId) ? [] : [new DeliveryReceived({ deliveryId, event })],
		MarkDispatched: (state, { deliveryId }) =>
			state.pending.some((p) => p.deliveryId === deliveryId) ? [new DeliveryDispatched({ deliveryId })] : [],
		FailDispatch: (state, { deliveryId }) =>
			state.pending.some((p) => p.deliveryId === deliveryId && !p.waiting) ? [new DispatchFailed({ deliveryId })] : [],
		RetryDispatch: (state, { deliveryId }) => {
			const pending = state.pending.find((p) => p.deliveryId === deliveryId);
			return pending === undefined ? [] : [new DispatchRetried({ deliveryId, event: pending.event, failures: pending.failures })];
		},
	},
	evolve: {
		DeliveryReceived: (state, { deliveryId, event }) => ({ pending: [...state.pending, { deliveryId, event, failures: 0, waiting: false }] }),
		DeliveryDispatched: (state, { deliveryId }) => ({ pending: state.pending.filter((p) => p.deliveryId !== deliveryId) }),
		DispatchFailed: (state, { deliveryId }) => ({
			pending: state.pending.map((p) => (p.deliveryId === deliveryId ? { ...p, failures: p.failures + 1, waiting: true } : p)),
		}),
		DispatchRetried: (state, { deliveryId }) => ({ pending: state.pending.map((p) => (p.deliveryId === deliveryId ? { ...p, waiting: false } : p)) }),
	},
}) {}

/** Runs the Dispatcher on each delivery that an inbox received, in order per inbox, at least once. */
export class Dispatch extends Domain.Policy("Dispatch", {
	from: DeliveryInbox,
	on: [DeliveryReceived, DispatchRetried],
}) {}

/** The event of a delivery as JSON, as the inbox keeps it: a key whose value is `undefined` goes. */
export function storedEvent(event: DispatchableEvent): unknown {
	return JSON.parse(JSON.stringify(event));
}

/** The event of a delivery, as the route sent it. */
export function deliveryEventOf(event: DeliveryReceived | DispatchRetried): DispatchableEvent {
	return event.event as DispatchableEvent;
}
