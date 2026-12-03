// Fixture states of the "My sign-in" page (`/me/sign-in`).
import { type MySignInData, renderMySignIn } from "../../src/dashboard/pages/my-ai-subscription.ts";
import { GITHUB, NOW } from "./data.ts";
import type { Fixture } from "./fixture.ts";

const BASE: MySignInData = {
	fallback: "instance",
	csrf: "fixture-csrf",
	providers: [
		{ id: "anthropic", name: "Claude Pro or Max" },
		{ id: "openai-codex", name: "ChatGPT Plus or Pro" },
	],
	signIn: null,
	flow: null,
};
const CONNECTED = { provider: "anthropic", connectedAt: new Date(NOW - 86_400_000).toISOString(), state: "working" };

export const fixtures: readonly Fixture[] = [
	{ page: "my-ai-subscription", state: "not connected", html: () => renderMySignIn(GITHUB, BASE) },
	{ page: "my-ai-subscription", state: "connected", html: () => renderMySignIn(GITHUB, { ...BASE, signIn: CONNECTED }) },
	{
		page: "my-ai-subscription",
		state: "needs reconnect",
		html: () => renderMySignIn(GITHUB, { ...BASE, fallback: "payer", fallbackPayer: "someone", signIn: { ...CONNECTED, state: "needs-reconnect" } }),
	},
	{
		page: "my-ai-subscription",
		state: "backup subscription",
		html: () => renderMySignIn(GITHUB, { ...BASE, fallback: "payer", fallbackPayer: "kstulgys", signIn: CONNECTED }),
	},
	{
		page: "my-ai-subscription",
		state: "flow with a device code",
		html: () =>
			renderMySignIn(GITHUB, {
				...BASE,
				flow: { provider: "openai-codex", status: "waiting", deviceCode: { userCode: "ABCD-1234", verificationUri: "https://auth.example/device" }, progress: "Waiting for you to enter the code." },
			}),
	},
	{
		page: "my-ai-subscription",
		state: "flow with a prompt",
		html: () =>
			renderMySignIn(GITHUB, {
				...BASE,
				fallback: "none",
				flow: { provider: "anthropic", status: "prompt", authUrl: "https://auth.example/authorize", prompt: { message: "Paste the code from the provider page", placeholder: "code#state" } },
			}),
	},
	{
		page: "my-ai-subscription",
		state: "failed flow",
		html: () => renderMySignIn(GITHUB, { ...BASE, flow: { provider: "anthropic", status: "failed", error: "Device flow failed: access_denied" } }),
	},
];
