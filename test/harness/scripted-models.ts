import {
	type AuthInteraction,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type FauxProviderHandle,
	type FauxResponseStep,
	type OAuthCredential,
	type Provider,
} from "@earendil-works/pi-ai";

/** A Finding as a Lens reports it to Open Ship. */
export type ScriptedFinding = {
	readonly path: string;
	readonly line: number;
	readonly body: string;
};

/**
 * Scripted model replies for one Model role, on the pi-ai faux provider. Each role gets its own provider, so
 * parallel requests of different roles do not take each other's replies.
 */
export class ScriptedRole {
	readonly provider: string;
	readonly faux: FauxProviderHandle;
	/** The pi-ai provider that tests register with the Instance. */
	readonly piProvider: Provider;

	constructor(provider: string) {
		this.provider = provider;
		this.faux = fauxProvider({ provider, models: [{ id: "scripted" }] });
		this.piProvider = this.faux.provider;
	}

	get modelId(): string {
		return "scripted";
	}

	/** Number of model requests this role received. */
	get calls(): number {
		return this.faux.state.callCount;
	}

	get pending(): number {
		return this.faux.getPendingResponseCount();
	}

	reply(...steps: FauxResponseStep[]): void {
		this.faux.appendResponses(steps);
	}

	/** The next request ends by reporting these Findings. */
	replyWithFindings(findings: readonly ScriptedFinding[]): void {
		this.reply(fauxAssistantMessage([fauxToolCall("submit_findings", { findings })], { stopReason: "toolUse" }));
	}

	/**
	 * The next request waits until `release()` (or until the request is aborted, as when the Instance stops).
	 * `reached` resolves when the request arrives.
	 */
	hold(): { reached: Promise<void>; release: (findings: readonly ScriptedFinding[]) => void } {
		let reached!: () => void;
		let release!: (findings: readonly ScriptedFinding[]) => void;
		const reachedPromise = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const released = new Promise<readonly ScriptedFinding[]>((resolve) => {
			release = resolve;
		});
		this.reply(async (_context, options) => {
			reached();
			const findings = await new Promise<readonly ScriptedFinding[]>((resolve, reject) => {
				released.then(resolve);
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return fauxAssistantMessage([fauxToolCall("submit_findings", { findings })], { stopReason: "toolUse" });
		});
		return { reached: reachedPromise, release };
	}
}

/**
 * A scripted model behind a Subscription sign-in: a pi-ai provider with an OAuth flow. Login asks for a pasted code;
 * the access token is `access-<code>`. Refresh returns `access-refreshed-<n>`. Each request records the token it was
 * sent with.
 */
export class ScriptedSubscription extends ScriptedRole {
	/** How long a fresh token from login lives, in ms. Negative: login returns a token that has already expired. */
	signInLifetimeMs = 3_600_000;
	/** A refresh waits this long, so two Runs can reach it at the same time. */
	refreshDelayMs = 50;
	/** When set, a refresh fails with this message. */
	refreshError: string | undefined;
	refreshes = 0;
	/** The access token of each model request, in order. */
	readonly accessTokens: (string | undefined)[] = [];

	constructor(provider: string) {
		super(provider);
		const base = this.faux.provider;
		const record = (options: { apiKey?: string } | undefined) => this.accessTokens.push(options?.apiKey);
		const subscription = this;
		(this as { piProvider: Provider }).piProvider = {
			...base,
			auth: {
				oauth: {
					name: `${provider} (subscription)`,
					isSubscription: true,
					async login(interaction) {
						interaction.notify({ type: "auth_url", url: `https://login.example/${provider}` });
						const code = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
						return {
							type: "oauth",
							access: `access-${code}`,
							refresh: `refresh-${code}`,
							expires: Date.now() + subscription.signInLifetimeMs,
						};
					},
					async refresh(credential: OAuthCredential): Promise<OAuthCredential> {
						await new Promise((resolve) => setTimeout(resolve, subscription.refreshDelayMs));
						if (subscription.refreshError) throw new Error(subscription.refreshError);
						const n = ++subscription.refreshes;
						return { ...credential, access: `access-refreshed-${n}`, refresh: `refresh-${n}`, expires: Date.now() + 3_600_000 };
					},
					async toAuth(credential) {
						return { apiKey: credential.access };
					},
				},
			},
			stream: (model, context, options) => {
				record(options);
				return base.stream(model, context, options);
			},
			streamSimple: (model, context, options) => {
				record(options);
				return base.streamSimple(model, context, options);
			},
		};
	}
}

/** A login interaction that answers every prompt: the first option of a select, `code` for anything typed. */
export function scriptedInteraction(code: string): AuthInteraction & { readonly urls: string[] } {
	const urls: string[] = [];
	return {
		urls,
		async prompt(prompt) {
			return prompt.type === "select" ? prompt.options[0]!.id : code;
		},
		notify(event) {
			if (event.type === "auth_url") urls.push(event.url);
		},
	};
}
