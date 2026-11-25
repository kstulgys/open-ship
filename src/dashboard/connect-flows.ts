// Connect flows of Personal sign-ins. A flow runs the pi-ai sign-in of one provider for one Member in the Instance
// process. The "My sign-in" page reads the state of the flow and posts what the Member types. Each Member has at most
// one flow. Flows are held in memory only: a restart drops an open flow, and the Member starts again.
import type { AuthInteraction, PersonalSignIns } from "../models/models.ts";

/** What the "My sign-in" page shows of a flow. */
export interface FlowView {
	readonly provider: string;
	/** `waiting`: the flow needs nothing from the Member now. `prompt`: it waits for the Member's answer. */
	readonly status: "waiting" | "prompt" | "failed";
	/** The page of the provider where the Member signs in. */
	readonly authUrl?: string;
	readonly instructions?: string;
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
	/** Called at each change of the flow, and when it ends. */
	readonly listeners: Set<() => void>;
}

/** How long a connect or an answer request waits for the flow to move on, so the page it opens next is current. */
const SETTLE_MS = 5_000;

export class ConnectFlows {
	readonly #signIns: PersonalSignIns;
	readonly #now: () => number;
	readonly #flows = new Map<string, Flow>();

	constructor(signIns: PersonalSignIns, now: () => number) {
		this.#signIns = signIns;
		this.#now = now;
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
		const interaction: AuthInteraction = {
			signal: flow.abort.signal,
			notify(event) {
				if (event.type === "auth_url") change({ authUrl: event.url, ...(event.instructions && { instructions: event.instructions }) });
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
		this.#signIns.connect(login, provider, interaction, this.#now).then(
			() => {
				if (this.#flows.get(key) === flow) this.#flows.delete(key);
				for (const listener of [...flow.listeners]) listener();
			},
			(error: unknown) => {
				if (this.#flows.get(key) === flow) change({ status: "failed", error: error instanceof Error ? error.message : String(error) });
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

	/** End every open flow, as the Instance stops. */
	close(): void {
		for (const flow of this.#flows.values()) flow.abort.abort();
		this.#flows.clear();
	}

	/** Resolves at the next change of `flow`, or after `SETTLE_MS`. */
	#nextChange(flow: Flow): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				flow.listeners.delete(done);
				resolve();
			};
			const timer = setTimeout(done, SETTLE_MS);
			flow.listeners.add(done);
		});
	}
}
