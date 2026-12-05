// Connect flows of Personal sign-ins. A flow runs the pi-ai sign-in of one provider for one Member in the Instance
// process. The "My AI subscription" page reads the state of the flow and posts what the Member types. Each Member has at most
// one flow. A flow that waits more than 15 minutes is cancelled. Flows are held in memory only: a restart drops an open
// flow, and the Member starts again.
import type { Clock } from "../durable/durable.ts";
import type { AuthInteraction, PersonalSignIns } from "../models/models.ts";

/** What the "My AI subscription" page shows of a flow. */
export interface FlowView {
	readonly provider: string;
	/** `waiting`: the flow needs nothing from the Member now. `prompt`: it waits for the Member's answer. */
	readonly status: "waiting" | "prompt" | "failed";
	/** The page of the provider where the Member signs in. */
	readonly authUrl?: string;
	readonly instructions?: string;
	/** The code that the Member enters on the page of the provider, in a device-code flow. */
	readonly deviceCode?: { readonly userCode: string; readonly verificationUri: string };
	readonly prompt?: { readonly message: string; readonly placeholder?: string };
	readonly progress?: string;
	/** Why the flow failed. */
	readonly error?: string;
}

interface Flow {
	view: FlowView;
	/** Set while the flow waits for the Member's answer. */
	answer?: (value: string) => void;
	readonly abort: AbortController;
	/** Why Open Ship ended the flow, when it did. */
	ended?: string;
	/** Stops the timer of the 15-minute limit. */
	disarm?: (() => void) | undefined;
	/** Called at each change of the flow, and when it ends. */
	readonly listeners: Set<() => void>;
}

/** How long a connect or an answer request waits for the flow to move on, so the page it opens next is current. */
const SETTLE_MS = 5_000;
/** How long a flow can wait, for the Member or for the provider, before Open Ship cancels it. */
const FLOW_LIMIT_MS = 15 * 60_000;
const FLOW_LIMIT_ERROR = "The sign-in waited more than 15 minutes, so Open Ship cancelled it. Start it again.";

export class ConnectFlows {
	readonly #signIns: PersonalSignIns;
	readonly #clock: Clock;
	readonly #flows = new Map<string, Flow>();

	constructor(signIns: PersonalSignIns, clock: Clock) {
		this.#signIns = signIns;
		this.#clock = clock;
	}

	/** The flow of a Member: open, or failed and not started again; `undefined` when there is none. */
	view(login: string): FlowView | undefined {
		return this.#flows.get(login.toLowerCase())?.view;
	}

	/**
	 * Start a flow for a Member, then wait until it shows something or ends. `busy`: the Member has an open flow.
	 */
	async start(login: string, provider: string): Promise<"started" | "busy"> {
		const key = login.toLowerCase();
		const earlier = this.#flows.get(key);
		if (earlier && earlier.view.status !== "failed") return "busy";
		const flow: Flow = { view: { provider, status: "waiting" }, abort: new AbortController(), listeners: new Set() };
		this.#flows.set(key, flow);
		const moved = this.#nextChange(flow);
		const change = (view: Partial<FlowView>) => {
			flow.view = { ...flow.view, ...view };
			for (const listener of [...flow.listeners]) listener();
		};
		flow.disarm = this.#clock.setTimer(
			() => {
				if (this.#flows.get(key) !== flow) return;
				flow.ended = FLOW_LIMIT_ERROR;
				flow.abort.abort();
				const { prompt: _, ...rest } = flow.view;
				flow.answer = undefined;
				flow.view = rest;
				change({ status: "failed", error: FLOW_LIMIT_ERROR });
			},
			FLOW_LIMIT_MS,
			true,
		);
		const interaction: AuthInteraction = {
			signal: flow.abort.signal,
			notify(event) {
				if (event.type === "auth_url") change({ authUrl: event.url, ...(event.instructions && { instructions: event.instructions }) });
				else if (event.type === "device_code") change({ deviceCode: { userCode: event.userCode, verificationUri: event.verificationUri } });
				else if (event.type === "progress") change({ progress: event.message });
			},
			prompt(prompt) {
				return new Promise<string>((resolve, reject) => {
					flow.abort.signal.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
					flow.answer = (value) => {
						flow.answer = undefined;
						const { prompt: _, ...rest } = flow.view;
						flow.view = { ...rest, status: "waiting" };
						resolve(value);
					};
					change({
						status: "prompt",
						prompt: { message: prompt.message, ...("placeholder" in prompt && prompt.placeholder && { placeholder: prompt.placeholder }) },
					});
				});
			},
		};
		this.#signIns.connect(login, provider, interaction, () => this.#clock.now()).then(
			() => {
				flow.disarm?.();
				if (this.#flows.get(key) === flow) this.#flows.delete(key);
				for (const listener of [...flow.listeners]) listener();
			},
			(error: unknown) => {
				flow.disarm?.();
				const message = flow.ended ?? (error instanceof Error ? error.message : String(error));
				if (this.#flows.get(key) === flow) change({ status: "failed", error: message });
			},
		);
		await moved;
		return "started";
	}

	/** Give the Member's answer to the prompt of their flow, then wait until the flow moves on. False: no prompt waits. */
	async answer(login: string, value: string): Promise<boolean> {
		const flow = this.#flows.get(login.toLowerCase());
		if (!flow?.answer) return false;
		const moved = this.#nextChange(flow);
		flow.answer(value);
		await moved;
		return true;
	}

	/**
	 * Cancel the Member's open flow, or clear the failed one. A cancelled flow stores no sign-in, also when the provider
	 * answers later. False: the Member has no flow.
	 */
	cancel(login: string): boolean {
		const key = login.toLowerCase();
		const flow = this.#flows.get(key);
		if (!flow) return false;
		this.#flows.delete(key);
		flow.disarm?.();
		flow.abort.abort();
		return true;
	}

	/** End every open flow, as the Instance stops. */
	close(): void {
		for (const flow of this.#flows.values()) {
			flow.disarm?.();
			flow.abort.abort();
		}
		this.#flows.clear();
	}

	/** Resolves at the next change of `flow`, or after `SETTLE_MS` on the Instance clock. */
	#nextChange(flow: Flow): Promise<void> {
		return new Promise((resolve) => {
			let disarm: (() => void) | undefined;
			const done = () => {
				disarm?.();
				flow.listeners.delete(done);
				resolve();
			};
			flow.listeners.add(done);
			disarm = this.#clock.setTimer(done, SETTLE_MS, true);
		});
	}
}
