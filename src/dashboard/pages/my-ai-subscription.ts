// The "My AI subscription" page (`/me/sign-in`) of the signed-in Member (ADR 0004). A state card comes first: the
// Member's Personal sign-in (Connected, Not connected or Needs reconnect) and what pays for the Runs that the Member
// causes while they have none. Then the connect flow in progress as one step card, the risk of the provider terms as an
// alert, and one button for each provider that the Member can connect. The page words for the glossary terms come from
// the dashboard spec: a Personal sign-in is "your AI subscription", the Fallback Payer is "the backup subscription" and
// the Instance Credential is "the AI account of this Open Ship".
import type { PersonalFallback } from "../../instance-config/instance-config.ts";
import { escapeHtml } from "../../shared/html.ts";
import type { FlowView } from "../connect-flows.ts";
import { layout, type PageContext } from "./layout.ts";
import { alert, badge, buttonClass, card, field, icon, linkButton, timeTag } from "./parts.ts";

/** The "My AI subscription" page of the signed-in Member. The fallback tells what pays when the Member has no working Personal sign-in. */
export type MyAiSubscriptionData = PersonalFallback & {
	readonly csrf: string;
	readonly providers: readonly { readonly id: string; readonly name: string }[];
	/** `connectedAt` as an ISO time. */
	readonly signIn: { readonly provider: string; readonly connectedAt: string; readonly state: string } | null;
	readonly flow: FlowView | null;
};

/**
 * What happens to the Runs that the Member causes while the Member has no working Personal sign-in, as a sentence part
 * in lower case. `youPay`: the Member is the Fallback Payer, so the Runs that need the Fallback Payer do not start too.
 */
function withoutSignIn(data: PersonalFallback, youPay: boolean): string {
	if (youPay) return "the Runs that you cause, and each Run that the subscription of no other Member pays for, do not start";
	if (data.fallback === "payer") return `the backup subscription of @${escapeHtml(data.fallbackPayer)} pays for the Runs that you cause`;
	if (data.fallback === "none") return "the Runs that you cause do not start";
	return "the AI account of this Open Ship pays for the Runs that you cause";
}

/** The name of a provider as the Instance offers it; its id when the Instance no longer offers it. */
function providerName(data: MyAiSubscriptionData, id: string): string {
	return data.providers.find((p) => p.id === id)?.name ?? id;
}

/** True when a connect flow is in progress: it has not failed. */
function openFlow(flow: FlowView | null): boolean {
	return flow !== null && flow.status !== "failed";
}

/** The spinner of a wait (lucide loader-circle). It turns only when the person allows motion. */
const SPINNER =
	'<svg class="spinner" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';

export function renderMyAiSubscription(context: PageContext, data: MyAiSubscriptionData): string {
	const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}">`;
	const connectForm = (provider: string, label: string, variant: "primary" | "outline") =>
		`<form method="post" action="/me/sign-in/connect">${csrf}<input type="hidden" name="provider" value="${escapeHtml(provider)}"><button class="${buttonClass(variant)}">${escapeHtml(label)}</button></form>`;
	const youPay = data.fallback === "payer" && data.fallbackPayer === context.login.toLowerCase();
	const until = withoutSignIn(data, youPay);
	const signIn = data.signIn;
	const needsReconnect = signIn?.state === "needs-reconnect";

	// The state card: the state as a badge, the facts of the sign-in, and what pays for the Runs of the Member.
	const state = !signIn
		? badge("Not connected", "outline")
		: needsReconnect
			? badge("Needs reconnect", "destructive")
			: badge("Connected", "default");
	const facts = signIn
		? `<dl class="facts"><div><dt>Provider</dt><dd>${escapeHtml(providerName(data, signIn.provider))}</dd></div><div><dt>Connected</dt><dd>${timeTag(Date.parse(signIn.connectedAt), context.now)}</dd></div></dl>`
		: "";
	const what = !signIn
		? `<p>You have not connected an AI subscription. Until you do, ${until}.</p>`
		: needsReconnect
			? `<p>The provider rejected your sign-in. Connect your subscription again. Until you do, ${until}.</p>`
			: "<p>Your subscription pays for the Runs that you cause.</p>";
	const backup = youPay
		? '<p class="backup-note">You are the backup subscription of this Open Ship. Your subscription also pays for each Run that the subscription of no other Member pays for.</p>'
		: "";
	const reconnect =
		needsReconnect && !openFlow(data.flow) && data.providers.some((p) => p.id === signIn.provider)
			? connectForm(signIn.provider, "Connect again", "primary")
			: "";
	const disconnect = signIn
		? `<form method="post" action="/me/sign-in/disconnect">${csrf}<button class="${buttonClass("outline")}">Disconnect</button></form><p class="footer-note">Open Ship deletes your sign-in. After that, ${until}.</p>`
		: "";
	const stateCard = card({
		title: "Your AI subscription",
		action: state,
		body: facts + what + backup,
		...(signIn && { footer: reconnect + disconnect }),
	});

	const risk = alert({
		title: "Read the terms of your provider",
		description:
			"<p>When an automated service uses a consumer subscription, this can break the terms of your provider. This is also true when the subscription pays only for your own work. Read the terms before you connect.</p><p>Open Ship keeps your sign-in encrypted on the disk of this Open Ship. The person who runs this Open Ship can decrypt your sign-in.</p>",
	});
	// While a flow is open, the Member finishes or cancels it first: a second connect answers 409.
	const connectCard = openFlow(data.flow)
		? ""
		: card({
				title: signIn ? "Connect another subscription" : "Connect a subscription",
				description: signIn
					? "A new connection replaces your current subscription."
					: "Select your provider. Open Ship then shows the steps to sign in.",
				body: `<div class="actions">${data.providers.map((p) => connectForm(p.id, `Connect ${p.name}`, "outline")).join("")}</div>`,
			});
	return layout(context, {
		title: "My AI subscription",
		nav: "subscription",
		description:
			"Connect your own AI subscription. It then pays for the Runs that you cause: the Reviews that you ask for, the Steward sessions that you start, and the Runs on the pull requests that you open.",
		body: stateCard + (data.flow ? flowCard(data, data.flow, csrf) : "") + risk + connectCard,
	});
}

/** The connect flow as one step card: the steps for the Member, then Cancel. A failed flow shows its error and Close. */
function flowCard(data: MyAiSubscriptionData, flow: FlowView, csrf: string): string {
	const name = escapeHtml(providerName(data, flow.provider));
	const end = (label: string) =>
		`<form method="post" action="/me/sign-in/cancel">${csrf}<button class="${buttonClass("outline")}">${label}</button></form>`;
	if (flow.status === "failed") {
		return card({
			title: `Connect ${providerName(data, flow.provider)}`,
			description: "The sign-in failed. Close this card, then start the sign-in again below.",
			action: badge("Failed", "destructive"),
			body: `<p class="error-text" role="alert">${icon("circle-alert")}<span>${escapeHtml(flow.error ?? "")}</span></p>`,
			footer: end("Close"),
		});
	}
	const steps: string[] = [];
	if (flow.authUrl) {
		steps.push(`<p>Open the sign-in page of ${name} and sign in.</p>${linkButton("Open the sign-in page", flow.authUrl, { variant: "primary", external: true })}`);
	}
	if (flow.deviceCode) {
		const { userCode, verificationUri } = flow.deviceCode;
		steps.push(
			`<p>Open <a class="prose-link" href="${escapeHtml(verificationUri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(verificationUri)}<span class="sr-only"> (opens in a new tab)</span></a> and enter this code:</p><p class="device-code"><code>${escapeHtml(userCode)}</code></p>`,
		);
	}
	if (flow.status === "prompt" && flow.prompt) {
		const placeholder = flow.prompt.placeholder ? ` placeholder="${escapeHtml(flow.prompt.placeholder)}"` : "";
		const input = `<input class="input" id="code" name="code" autocomplete="off" required${placeholder}>`;
		steps.push(
			`<form class="stack" method="post" action="/me/sign-in/answer">${csrf}${field({ id: "code", label: flow.prompt.message, control: input })}<div class="actions"><button class="${buttonClass("primary")}">Send</button></div></form>`,
		);
	} else {
		// The flow waits for the provider: read the page again soon.
		const progress = flow.progress ? `<p class="muted">${escapeHtml(flow.progress)}</p>` : "";
		steps.push(
			`<p class="wait">${SPINNER}<span>Open Ship waits for ${name}. This page reloads every 3 seconds.</span></p>${progress}<meta http-equiv="refresh" content="3">`,
		);
	}
	const instructions = flow.instructions ? `<p class="muted">${escapeHtml(flow.instructions)}</p>` : "";
	return card({
		title: `Connect ${providerName(data, flow.provider)}`,
		description: "Do these steps. Open Ship stops the sign-in after 15 minutes.",
		body: `${instructions}<ol class="steps">${steps.map((step) => `<li>${step}</li>`).join("")}</ol>`,
		footer: end("Cancel"),
	});
}
