// Fixture states of the "My AI subscription" page (`/me/sign-in`): each state of the Member's Personal sign-in, each
// fallback, and each step of a connect flow.
import { type MyAiSubscriptionData, renderMyAiSubscription } from "../../src/dashboard/pages/my-ai-subscription.ts";
import { DAY, GITHUB, NOW } from "./data.ts";
import type { Fixture } from "./fixture.ts";

const BASE: MyAiSubscriptionData = {
	fallback: "instance",
	csrf: "fixture-csrf",
	providers: [
		{ id: "anthropic", name: "Claude Pro or Max" },
		{ id: "openai-codex", name: "ChatGPT Plus or Pro" },
	],
	signIn: null,
	flow: null,
};
const CONNECTED = { provider: "anthropic", connectedAt: new Date(NOW - 12 * DAY).toISOString(), state: "working" };
const NEEDS_RECONNECT = { ...CONNECTED, connectedAt: new Date(NOW - 40 * DAY).toISOString(), state: "needs-reconnect" };

/** One state of the page. */
function state(name: string, data: Partial<MyAiSubscriptionData>): Fixture {
	return { page: "my-ai-subscription", state: name, html: () => renderMyAiSubscription(GITHUB, { ...BASE, ...data } as MyAiSubscriptionData) };
}

export const fixtures: readonly Fixture[] = [
	state("not connected", {}),
	state("not connected, no AI", { fallback: "none" }),
	state("not connected, another payer pays", { fallback: "payer", fallbackPayer: "someone" }),
	state("connected", { signIn: CONNECTED }),
	state("needs reconnect", { fallback: "payer", fallbackPayer: "someone", signIn: NEEDS_RECONNECT }),
	state("backup subscription", { fallback: "payer", fallbackPayer: "kstulgys", signIn: CONNECTED }),
	state("backup subscription, not connected", { fallback: "payer", fallbackPayer: "kstulgys" }),
	state("flow with a link", { flow: { provider: "anthropic", status: "waiting", authUrl: "https://auth.example/authorize?client_id=open-ship" } }),
	state("flow with a device code", {
		flow: {
			provider: "openai-codex",
			status: "waiting",
			deviceCode: { userCode: "ABCD-1234", verificationUri: "https://auth.example/device" },
			progress: "Waiting for you to enter the code.",
		},
	}),
	state("flow with a prompt", {
		fallback: "none",
		flow: {
			provider: "anthropic",
			status: "prompt",
			authUrl: "https://auth.example/authorize",
			prompt: { message: "Paste the code from the provider page", placeholder: "code#state" },
		},
	}),
	state("flow that waits", { signIn: NEEDS_RECONNECT, flow: { provider: "anthropic", status: "waiting", progress: "Exchanging the code." } }),
	state("failed flow", { flow: { provider: "anthropic", status: "failed", error: "Device flow failed: access_denied" } }),
];
