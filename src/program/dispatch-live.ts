// The two ends of a webhook delivery on the Instance program. `Deliveries`, which the route calls, keeps each checked
// delivery in the inbox of its pull request or Repo. The `Dispatch` policy runs the Dispatcher of the Instance on it,
// with the Forge External System, and marks it dispatched, or schedules it again after a dispatch that failed.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { surelyIgnored } from "../dispatcher/dispatcher.ts";
import { Forge, forgeOf } from "../forge/forge.external.ts";
import { repoFullName } from "../forge/forge.ts";
import { connectsRepo } from "../instance-config/instance-config.ts";
import { errorText, ForgeAccessError } from "../shared/errors.ts";
import { Deliveries, DeliveryNotKept } from "./deliveries.ts";
import { DeliveryInbox, Dispatch, deliveryEventOf, FailDispatch, inboxIdOf, MarkDispatched, ReceiveDelivery, RetryDispatch, storedEvent } from "./delivery-inbox.ts";
import { instanceOfKey } from "./instance-id.ts";
import { RepoRunStarts } from "./repo-runs.ts";
import { InstanceRuntimes, instanceDispatcher, LateDomain } from "./review-program.ts";
import { setReviewSubscription } from "./review-saga.ts";
import { HostStoppedError, stopGate } from "./saga-runs.ts";

/**
 * The Deliveries of the Instance program: each checked delivery goes to its inbox, with the delivery ID as the command
 * ID, so a redelivery decides nothing. A delivery that the Dispatcher surely ignores, or one for a Repo that the
 * Instance does not connect, is not kept, so CI noise does not fill the inboxes.
 */
export const inboxDeliveriesLive = Layer.effect(
	Deliveries,
	Effect.gen(function* () {
		const inboxes = yield* DeliveryInbox;
		const runtimes = yield* InstanceRuntimes;
		// The context of the program holds the runtime context that a command needs, as in `bindDomain`.
		const context = (yield* Effect.context<never>()) as Context.Context<RuntimeContext>;
		return {
			deliver: (instance, delivery) =>
				Effect.gen(function* () {
					if (delivery.kind === "unhandled" || surelyIgnored(delivery)) return;
					const runtime = yield* runtimes.of(instance);
					if (!connectsRepo(runtime.config.repos, repoFullName(delivery.repo))) return;
					const receive = new ReceiveDelivery({ inbox: inboxIdOf(instance, delivery), deliveryId: delivery.deliveryId, event: storedEvent(delivery) });
					yield* inboxes.send(receive, { commandId: delivery.deliveryId }).pipe(
						// The delivery ID came before with another payload: the inbox has that delivery.
						Effect.catchTag("CommandIdReused", () => Effect.void),
					);
				}).pipe(
					Effect.provideContext(context),
					Effect.catchCause((cause) =>
						Effect.andThen(
							Effect.sync(() => console.error(`Delivery ${delivery.deliveryId} for ${instance} was not kept`, Cause.pretty(cause))),
							Effect.fail(new DeliveryNotKept({ deliveryId: delivery.deliveryId })),
						),
					),
				),
		};
	}),
);

/**
 * The waits before each new dispatch of a delivery whose dispatch failed. After the last one, the delivery is marked
 * dispatched, and a later delivery or event starts the work again.
 */
export const DISPATCH_RETRY_DELAYS: readonly Duration.Input[] = ["1 minute", "10 minutes", "1 hour"];

/**
 * The `Dispatch` policy: the Dispatcher of the Instance acts on the delivery, then the inbox marks it dispatched. A
 * dispatch that fails (a Forge that does not answer, a Domain command that fails) stays pending: the policy schedules
 * `RetryDispatch` after the next wait of `DISPATCH_RETRY_DELAYS`. The steps of the Dispatcher are safe to run again:
 * its commands have command IDs from the delivery, and its comments and reactions look before they write. Without
 * access to the Forge, the delivery is marked dispatched with a log line.
 *
 * A stop of the program interrupts the policy, and the Dispatcher makes no more Forge call (`stopGate`). A call in
 * flight may still end. The delivery is not marked, so a durable host gives the policy the event again, and the test
 * harness sends `RetryDispatch`. The policy does not wait for the Dispatcher at a stop: a call that never ends would hold
 * the lock of the policy into the next boot.
 */
export const DispatchLive = Layer.unwrap(
	Effect.gen(function* () {
		let stopped = false;
		const stop = yield* Deferred.make<void>();
		yield* Effect.addFinalizer(() =>
			Effect.andThen(
				Effect.sync(() => {
					stopped = true;
				}),
				Deferred.succeed(stop, undefined),
			),
		);
		const isStopped = () => stopped;
		return Dispatch.toLayer(
			Effect.gen(function* () {
				const inboxes = yield* DeliveryInbox;
				const runtimes = yield* InstanceRuntimes;
				const ops = yield* Forge;
				const repoRuns = yield* RepoRunStarts;
				const late = yield* LateDomain;
				return ({ source, event }) => {
					const delivery = deliveryEventOf(event);
					const { deliveryId } = event;
					const failures = event._tag === "DispatchRetried" ? event.failures : 0;
					/** The Dispatcher on the delivery: `undefined` when it finished, or the error that ended it. */
					const dispatch = Effect.gen(function* () {
						const instance = instanceOfKey(source.id);
						if (instance === undefined) return undefined;
						const runtime = yield* runtimes.of(instance);
						const forge = stopGate(yield* forgeOf(instance, runtime.forge).pipe(Effect.provideService(Forge, ops)), isStopped);
						const dispatcher = instanceDispatcher(instance, runtime, forge, repoRuns, async (pr, payer) => {
							const { prs, run } = await late.clients;
							await setReviewSubscription(prs, run, instance, pr, payer);
						});
						const error = yield* Effect.promise(() => dispatcher.dispatch(delivery).then(() => undefined, (error: unknown) => error));
						if (error === undefined || error instanceof HostStoppedError) return error;
						if (error instanceof ForgeAccessError) {
							runtime.log(`${error.message}. Open Ship did not act on this delivery.`);
							return undefined;
						}
						runtime.log(`Delivery ${deliveryId} failed: ${errorText(error)}`, error);
						return error;
					}).pipe(
						Effect.catchCause((cause) =>
							Effect.sync(() => {
								console.error(`Delivery ${deliveryId} of ${source.id} failed`, Cause.squash(cause));
								return Cause.squash(cause);
							}),
						),
					);
					/** Mark the delivery dispatched, or schedule its next dispatch after a failure. */
					const after = (error: unknown) =>
						Effect.gen(function* () {
							const delay = DISPATCH_RETRY_DELAYS[failures];
							if (error === undefined || delay === undefined) {
								yield* inboxes.send(new MarkDispatched({ inbox: source.id, deliveryId }), { commandId: `${deliveryId}/dispatched` });
								return;
							}
							yield* inboxes.send(new FailDispatch({ inbox: source.id, deliveryId }), { commandId: `${deliveryId}/failed/${failures}` });
							const at = DateTime.addDuration(yield* DateTime.now, Duration.fromInputUnsafe(delay));
							yield* inboxes.schedule(new RetryDispatch({ inbox: source.id, deliveryId }), { at, commandId: `${deliveryId}/retry/${failures}` });
						});
					return Effect.gen(function* () {
						const error = yield* dispatch;
						// A stop cut the dispatch off: the delivery stays pending for the next boot.
						if (isStopped()) return;
						yield* after(error);
					}).pipe(
						Effect.catchCause((cause) => Effect.sync(() => console.error(`Delivery ${deliveryId} of ${source.id}: not marked dispatched`, cause))),
						Effect.raceFirst(Effect.andThen(Deferred.await(stop), Effect.interrupt)),
					);
				};
			}),
		);
	}),
);
