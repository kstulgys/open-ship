// Why a Run ends before its next step: a Spend limit, a Run that nothing pays for, a Personal sign-in that the
// provider rejected, or a model call that the provider refused with HTTP 402. The saga or the session of the Run
// stops the Run, or pauses it when the limit can lift later.
import * as Schema from "effect/Schema";
import type { PaidBy } from "../models/models.ts";
import type { SpendStop } from "../spend/spend.ts";

/**
 * Why a Run ends before its next step. `spend`: a Spend limit; `not-paid`: nothing pays for the Run (`PaidBy` `none`),
 * so it does not start; `sign-in-rejected`: the provider rejected the Personal sign-in that pays for it; `payment`: a
 * model provider refused a model call with HTTP 402. `message` says why (it names the Spend limit, or the Payer and the
 * "My AI subscription" page); `title` is a short form for a Check title.
 */
export interface RunStop {
	readonly reason: "spend" | "not-paid" | "sign-in-rejected" | "payment";
	readonly title: string;
	readonly message: string;
	/**
	 * A limit that can lift later: a monthly Spend limit (Spend starts again in the next calendar month, UTC) or the
	 * model payment limit. A Run that can wait (a Steward session) pauses at it and does not end.
	 */
	readonly pausable?: boolean;
}

/** A `RunStop` as a Schema, for a saga that keeps a stop in its journal. */
export const RunStopSchema = Schema.Struct({
	reason: Schema.Literals(["spend", "not-paid", "sign-in-rejected", "payment"]),
	title: Schema.String,
	message: Schema.String,
	pausable: Schema.optional(Schema.Boolean),
});

/**
 * A model provider refused a model call with HTTP 402: the model payment limit of the account that pays for the call
 * is reached. The message names no provider. The Run is not tried again until the next event.
 */
const PAYMENT_STOP: RunStop = {
	reason: "payment",
	title: "Stopped: model payment limit reached",
	message:
		"the model payment limit is reached. The model provider refused a model call because of payment (HTTP 402). The account that pays for the model calls must raise its limit or add credit. Open Ship calls the model again at the next event.",
	pausable: true,
};

/** The stop of a Spend limit. A monthly limit lifts in the next calendar month, so a Run can pause at it. */
export function spendStop(limit: SpendStop): RunStop {
	return { reason: "spend", title: "Stopped: Spend limit reached", message: limit.message, ...(limit.monthly && { pausable: true }) };
}

type PersonalPaidBy = Extract<PaidBy, { type: "personal" }>;

/**
 * An error that stops a Run with a `RunStop` and does not fail it. An agent call of a Run throws one. A step that
 * catches errors must throw it on, so that the saga stops the Run (or pauses it, for a pausable stop).
 */
export abstract class RunStopError extends Error {
	/** The stop that ends the Run. `mySignInUrl` is the "My AI subscription" page of the dashboard. */
	abstract runStop(mySignInUrl: string): RunStop;
}

/** The provider rejected the Personal sign-in that pays for the Run, so the Member must connect again. */
export class PersonalSignInRejected extends RunStopError {
	readonly paidBy: PersonalPaidBy;
	constructor(paidBy: PersonalPaidBy) {
		super(`The provider rejected the Personal sign-in of ${paidBy.login}`);
		this.paidBy = paidBy;
	}
	runStop(mySignInUrl: string): RunStop {
		return rejectedStop(this.paidBy, mySignInUrl);
	}
}

/**
 * A model response of an agent reached a Spend limit of its Run, so the agent was stopped before its next model
 * call. The Run ends with the Spend limit comment.
 */
export class SpendLimitReached extends RunStopError {
	readonly stop: SpendStop;
	constructor(stop: SpendStop) {
		super(`Spend limit reached: ${stop.message}`);
		this.stop = stop;
	}
	runStop(): RunStop {
		return spendStop(this.stop);
	}
}

/** A model provider refused a model call of an agent with HTTP 402. The Run stops or pauses, as at a monthly Spend limit. */
export class ModelPaymentRefused extends RunStopError {
	constructor() {
		super("The model payment limit is reached");
	}
	runStop(): RunStop {
		return PAYMENT_STOP;
	}
}

/** How a Run that `stop` ended says so: a Run that nothing pays for did not start; the others stopped. */
export function stopVerb(stop: RunStop): string {
	return stop.reason === "not-paid" ? "did not start" : "stopped";
}

export function notPaidStop(paidBy: Extract<PaidBy, { type: "none" }>, mySignInUrl: string): RunStop {
	const { payer, role, provider } = paidBy;
	let message: string;
	if (paidBy.fallbackPayer && role !== undefined) {
		message = `@${payer} is the Fallback Payer of this Instance, and the Personal sign-in of @${payer} (${provider}) has no model for the ${role} role. The Operator can map a model of ${provider} to the ${role} role, or @${payer} can connect a subscription of a provider that each role has a model for, on My AI subscription: ${mySignInUrl}`;
	} else if (paidBy.fallbackPayer) {
		message = `@${payer} is the Fallback Payer of this Instance and has no working Personal sign-in. @${payer}, connect your subscription on My AI subscription, then start the Run again: ${mySignInUrl}`;
	} else if (payer === undefined) {
		message = `No Member pays for this Run: no Member caused it, or a bot did. On this Instance only Personal sign-ins pay for Runs, and a Member's Personal sign-in pays only for the Runs that the Member causes. See My AI subscription: ${mySignInUrl}`;
	} else if (role !== undefined) {
		message = `The Personal sign-in of @${payer} (${provider}) has no model for the ${role} role, and on this Instance only Personal sign-ins pay for Runs. The Operator can map a model of ${provider} to the ${role} role, or @${payer} can connect a subscription of a provider that each role has a model for, on My AI subscription: ${mySignInUrl}`;
	} else {
		message = `@${payer} has no working Personal sign-in, and on this Instance only Personal sign-ins pay for Runs. @${payer}, connect your subscription on My AI subscription, then start the Run again: ${mySignInUrl}`;
	}
	return { reason: "not-paid", title: "Not started: no Personal sign-in pays", message };
}

function rejectedStop(paidBy: PersonalPaidBy, mySignInUrl: string): RunStop {
	return {
		reason: "sign-in-rejected",
		title: "Stopped: Personal sign-in rejected",
		message: `${paidBy.provider} rejected the Personal sign-in of @${paidBy.login}, so this Run ended. @${paidBy.login}, connect your subscription again on My AI subscription: ${mySignInUrl}`,
	};
}
