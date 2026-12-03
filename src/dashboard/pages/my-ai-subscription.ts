// The "My sign-in" page (`/me/sign-in`) of the signed-in Member: their Personal sign-in, what happens to their Runs
// without one, the connect flow in progress, and a button for each provider they can connect (ADR 0004).
import type { PersonalFallback } from "../../instance-config/instance-config.ts";
import type { FlowView } from "../connect-flows.ts";
import { layout, type PageContext } from "./layout.ts";
import { alert, buttonClass, card, escapeHtml, field, table } from "./parts.ts";

/** The "My sign-in" page of the signed-in Member. The fallback tells what pays when the Member has no working Personal sign-in. */
export type MySignInData = PersonalFallback & {
	readonly csrf: string;
	readonly providers: readonly { readonly id: string; readonly name: string }[];
	/** `connectedAt` as an ISO time. */
	readonly signIn: { readonly provider: string; readonly connectedAt: string; readonly state: string } | null;
	readonly flow: FlowView | null;
};

/**
 * What happens to the Runs that the Member causes while the Member has no working Personal sign-in, as a sentence part
 * that starts in lower case. `youPay`: the Member is the Fallback Payer. `waits`: the Runs do not start until the
 * Member connects a sign-in.
 */
function withoutSignIn(data: PersonalFallback, youPay: boolean): { readonly text: string; readonly waits: boolean } {
	if (youPay) return { text: "the Runs that you cause, and each Run that no other Personal sign-in pays for, do not start", waits: true };
	if (data.fallback === "payer") return { text: `the Fallback Payer @${escapeHtml(data.fallbackPayer)} pays for the Runs that you cause`, waits: false };
	if (data.fallback === "none") return { text: "Runs that you cause do not start", waits: true };
	return { text: "Runs that you cause use the Instance Credential", waits: false };
}

export function renderMySignIn(context: PageContext, data: MySignInData): string {
	const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}">`;
	const intro = `<p class="page-description">Connect your own model subscription here. Your subscription then pays for the Runs that you cause: the Reviews that you ask for with a Command, the Steward sessions that you start and the automatic Runs on the pull requests that you open.</p>`;
	const risk = alert({
		title: "Read the terms of your provider",
		description: "<p>Read the terms of your provider before you connect. When an automated service uses a consumer subscription, this can break the terms of your provider, also when the subscription pays only for your own work.</p><p>Open Ship keeps your sign-in encrypted on the data volume of this Instance. The Operator of this Instance can decrypt your sign-in.</p>",
	});
	const youPay = data.fallback === "payer" && data.fallbackPayer === context.login.toLowerCase();
	const fallbackPayer = youPay
		? "<p>You are the Fallback Payer of this Instance: your Personal sign-in pays for each Run that no other Personal sign-in pays for.</p>"
		: "";
	const until = withoutSignIn(data, youPay);
	const noSignIn = `You have no Personal sign-in. ${until.text[0]!.toUpperCase()}${until.text.slice(1)}${until.waits ? " until you connect one" : ""}.`;
	const reconnect =
		data.signIn?.state === "needs-reconnect"
			? `<p>The provider rejected this sign-in. Connect your subscription again below. Until then, ${until.text}.</p>`
			: "";
	const current =
		fallbackPayer +
		(data.signIn
			? table(
					[{ label: "Provider" }, { label: "Connected" }, { label: "State" }],
					[[escapeHtml(data.signIn.provider), `${escapeHtml(data.signIn.connectedAt.replace("T", " ").slice(0, 19))} UTC`, escapeHtml(data.signIn.state.replace("-", " "))]],
				) + reconnect
			: `<p>${noSignIn}</p>`);
	const afterDisconnect = youPay
		? "You are the Fallback Payer, so after this the Runs that no other Personal sign-in pays for do not start."
		: "The Runs that start after this use the fallback.";
	const disconnect = data.signIn
		? `<form class="inline-form" method="post" action="/me/sign-in/disconnect">${csrf}<button class="${buttonClass("destructive")}">Disconnect</button> <span class="muted">Open Ship deletes your sign-in. ${afterDisconnect}</span></form>`
		: "";
	const flow = data.flow;
	let flowCard = "";
	if (flow) {
		const parts: string[] = [];
		if (flow.status === "failed") parts.push(`<p>The sign-in failed: ${escapeHtml(flow.error ?? "")}</p>`);
		else {
			if (flow.authUrl) {
				parts.push(
					`<p><a class="${buttonClass("primary")}" href="${escapeHtml(flow.authUrl)}" target="_blank" rel="noopener noreferrer">Open the sign-in page of the provider</a></p>`,
				);
			}
			if (flow.instructions) parts.push(`<p>${escapeHtml(flow.instructions)}</p>`);
			if (flow.deviceCode) {
				const { userCode, verificationUri } = flow.deviceCode;
				parts.push(
					`<p>Open <a class="prose-link" href="${escapeHtml(verificationUri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(verificationUri)}</a> and enter this code:</p><p><code class="code-block">${escapeHtml(userCode)}</code></p>`,
				);
			}
			if (flow.progress) parts.push(`<p class="muted">${escapeHtml(flow.progress)}</p>`);
			if (flow.status === "prompt" && flow.prompt) {
				const input = `<input class="input" id="code" name="code" autocomplete="off" required${flow.prompt.placeholder ? ` placeholder="${escapeHtml(flow.prompt.placeholder)}"` : ""}>`;
				parts.push(
					`<form class="stack" method="post" action="/me/sign-in/answer">${csrf}${field({ id: "code", label: flow.prompt.message, control: input })}<div class="actions"><button class="${buttonClass("primary")}">Send</button></div></form>`,
				);
			} else {
				// The flow waits for the provider: read the page again soon.
				parts.push(`<p class="muted">Waiting for the provider. This page reloads.</p><meta http-equiv="refresh" content="3">`);
			}
		}
		const end = flow.status === "failed" ? "Close" : "Cancel the sign-in";
		flowCard = card({
			title: `Sign-in to ${flow.provider}`,
			body: parts.join(""),
			footer: `<form method="post" action="/me/sign-in/cancel">${csrf}<button class="${buttonClass("outline")}">${end}</button></form>`,
		});
	}
	const connect = data.providers
		.map(
			(p) =>
				`<form class="inline-form" method="post" action="/me/sign-in/connect">${csrf}<input type="hidden" name="provider" value="${escapeHtml(p.id)}"><button class="${buttonClass("outline")}">Connect ${escapeHtml(p.name)}</button> <span class="muted mono">${escapeHtml(p.id)}</span></form>`,
		)
		.join("");
	const body = `${risk}${card({ title: "Your sign-in", body: current + disconnect })}${flowCard}${card({
		title: "Connect a subscription",
		description: "A new connection replaces your earlier one.",
		body: connect,
	})}`;
	return layout(context, {
		title: "My sign-in",
		nav: "subscription",
		header: `<div class="page-header"><h1 class="page-title">My sign-in</h1>${intro}</div>`,
		body,
	});
}
