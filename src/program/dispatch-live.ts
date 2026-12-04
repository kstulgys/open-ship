// The two ends of a webhook delivery on the Instance program. `Deliveries`, which the route calls, keeps each checked
// delivery in the inbox of its pull request or Repo. The `Dispatch` policy runs the Dispatcher of the Instance on it,
// with the Forge External System, and marks it dispatched.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { surelyIgnored } from "../dispatcher/dispatcher.ts";
import { Forge, forgeOf } from "../forge/forge.external.ts";
import { repoFullName } from "../forge/forge.ts";
import { connectsRepo } from "../instance-config/instance-config.ts";
import { errorText, ForgeAccessError } from "../shared/errors.ts";
import { Deliveries, DeliveryNotKept } from "./deliveries.ts";
import { DeliveryInbox, Dispatch, deliveryEventOf, inboxIdOf, MarkDispatched, ReceiveDelivery, storedEvent } from "./delivery-inbox.ts";
import { instanceOfKey } from "./instance-id.ts";
import { RepoRunStarts } from "./repo-runs.ts";
import { InstanceRuntimes, instanceDispatcher, LateDomain } from "./review-program.ts";
import { setReviewSubscription } from "./review-saga.ts";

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
 * The `Dispatch` policy: the Dispatcher of the Instance acts on the delivery, then the inbox marks it dispatched. A
 * dispatch that fails writes a log line, as a later delivery or event starts the work again. A dispatch that a stop of
 * the program cuts off is not marked: a durable host gives the policy the event again, and the test harness sends
 * `RetryDispatch`.
 */
export const DispatchLive = Layer.unwrap(
	Effect.gen(function* () {
		const stopped = yield* Deferred.make<void>();
		yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
		return Dispatch.toLayer(
			Effect.gen(function* () {
				const inboxes = yield* DeliveryInbox;
				const runtimes = yield* InstanceRuntimes;
				const ops = yield* Forge;
				const repoRuns = yield* RepoRunStarts;
				const late = yield* LateDomain;
				return ({ source, event }) => {
					const delivery = deliveryEventOf(event);
					const dispatch = Effect.gen(function* () {
						const instance = instanceOfKey(source.id);
						if (instance === undefined) return;
						const runtime = yield* runtimes.of(instance);
						const forge = yield* forgeOf(instance, runtime.forge).pipe(Effect.provideService(Forge, ops));
						yield* Effect.promise(() =>
							instanceDispatcher(instance, runtime, forge, repoRuns, async (pr, payer) => {
								const { prs, run } = await late.clients;
								await setReviewSubscription(prs, run, instance, pr, payer);
							})
								.dispatch(delivery)
								.catch((error: unknown) => {
									if (error instanceof ForgeAccessError) runtime.log(`${error.message}. Open Ship did not act on this delivery.`);
									else runtime.log(`Delivery ${delivery.deliveryId} failed: ${errorText(error)}`, error);
								}),
						);
					}).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`Delivery ${delivery.deliveryId} of ${source.id} failed`, Cause.squash(cause)))));
					const done = inboxes
						.send(new MarkDispatched({ inbox: source.id, deliveryId: event.deliveryId }), { commandId: `${event.deliveryId}/dispatched` })
						.pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`Delivery ${delivery.deliveryId} of ${source.id}: not marked dispatched`, cause))));
					return Effect.andThen(dispatch, done).pipe(Effect.raceFirst(Effect.andThen(Deferred.await(stopped), Effect.interrupt)));
				};
			}),
		);
	}),
);
