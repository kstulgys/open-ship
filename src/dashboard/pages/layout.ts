// The two layouts of the dashboard. A signed-in page gets the shell: the top bar (the Open Ship mark, the organization,
// the nav and the avatar menu) over one content column. A sign-in or error page gets the status layout: the mark over
// one centred card with a title, one sentence and one button. Both link the stylesheet and the mark from the asset route.
import { escapeHtml } from "../../shared/html.ts";
import { ASSETS, markSvg } from "../assets.ts";
import { buttonClass, type ButtonVariant, icon, type IconName } from "./parts.ts";

/** What the shell of a signed-in page shows about the person and the Instance. */
export interface PageContext {
	readonly login: string;
	/** The organization in the top bar; none when the Instance cannot name one. */
	readonly organization?: string;
	/** The home URL of the Instance (`dashboard.home_url`): with one, the organization in the top bar links to it. */
	readonly homeUrl?: string;
	/** The Instance has Personal sign-ins on: the nav links to "My AI subscription". */
	readonly myAiSubscription?: boolean;
	/** Show "Sign out": false when a trusted proxy signs people in, because the dashboard cannot sign them out. */
	readonly signOut?: boolean;
	/** The time of the request (Instance clock, ms), for relative times. */
	readonly now: number;
}

/** The nav items: each names one page of the nav. */
export type NavItem = "pulls" | "spend" | "reviews" | "subscription";

/** A signed-in page. */
export interface ShellPage {
	/** The document title and, with no `header`, the h1. */
	readonly title: string;
	/** The nav item of the page, marked as the current page. */
	readonly nav?: NavItem;
	/** One sentence under the h1 (HTML). */
	readonly description?: string;
	/** The whole page header (HTML), in place of the h1 and the description. */
	readonly header?: string;
	readonly body: string;
	/** The script elements after the content: only the live view of a Run has them (a data block and the asset script). */
	readonly script?: string;
}

/** The mark in the top bar, 24 pixels wide. */
function markIcon(): string {
	return markSvg().replace("<svg ", '<svg width="24" height="24" aria-hidden="true" focusable="false" ');
}

/** The HTML document around a page: the stylesheet and the mark as the favicon. */
function documentHtml(title: string, bodyClass: string, body: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Open Ship</title><link rel="stylesheet" href="${ASSETS.stylesheet}"><link rel="icon" href="${ASSETS.mark}" type="image/svg+xml"></head><body class="${bodyClass}">${body}</body></html>`;
}

/** The Open Ship mark: the ship and the name. With `href`, a link. */
function mark(href?: string): string {
	const inner = `${markIcon()}<span>Open Ship</span>`;
	return href ? `<a class="mark" href="${href}">${inner}</a>` : `<span class="mark">${inner}</span>`;
}

/** The organization in the top bar, after a slash; nothing when there is none. */
function organizationHtml(context: PageContext): string {
	if (context.organization === undefined) return "";
	const name = escapeHtml(context.organization);
	const organization =
		context.homeUrl === undefined
			? `<span class="organization">${name}</span>`
			: `<a class="organization" href="${escapeHtml(context.homeUrl)}">${name}</a>`;
	return `<span class="separator-slash" aria-hidden="true">/</span>${organization}`;
}

function navHtml(context: PageContext, current: NavItem | undefined): string {
	const items: [NavItem, string, string][] = [
		["pulls", "/", "Pull requests"],
		["spend", "/spend", "AI spend"],
		["reviews", "/review", "Reviews"],
		...(context.myAiSubscription ? [["subscription", "/me/sign-in", "My AI subscription"] as [NavItem, string, string]] : []),
	];
	const links = items
		.map(([item, href, label]) => `<a class="nav-link" href="${href}"${item === current ? ' aria-current="page"' : ""}>${label}</a>`)
		.join("");
	return `<nav class="nav" aria-label="Dashboard">${links}</nav>`;
}

/** The avatar of a GitHub login: the GitHub picture over the first letter, which shows when the picture does not load. */
function avatar(login: string): string {
	const src = `https://avatars.githubusercontent.com/${encodeURIComponent(login)}?s=64`;
	return `<span class="avatar"><span class="avatar-fallback" aria-hidden="true">${escapeHtml(login.slice(0, 1).toUpperCase())}</span><img src="${escapeHtml(src)}" alt="" width="24" height="24"></span>`;
}

/** The avatar menu: the login, and Sign out only with GitHub sign-in. */
function userMenu(context: PageContext): string {
	const login = escapeHtml(context.login);
	const canSignOut = context.signOut !== false;
	const label = canSignOut ? "Signed in with GitHub as" : "Signed in as";
	const items = !canSignOut
		? ""
		: `<div class="menu-separator" role="separator"></div><a class="menu-item" href="/auth/logout">${icon("log-out")}Sign out</a>`;
	return `<details class="user-menu"><summary class="${buttonClass("ghost")} user-menu-trigger" aria-label="${login}, account menu">${avatar(context.login)}<span class="user-menu-login">${login}</span></summary><div class="menu"><p class="menu-label"><span>${label}</span><strong>${login}</strong></p>${items}</div></details>`;
}

/** A signed-in page in the shell: the top bar, then the page header and the body in one content column. */
export function layout(context: PageContext, page: ShellPage): string {
	const header =
		page.header ??
		`<div class="page-header"><h1 class="page-title">${escapeHtml(page.title)}</h1>${
			page.description ? `<p class="page-description">${page.description}</p>` : ""
		}</div>`;
	const topBar = `<header class="top-bar"><div class="top-bar-inner"><div class="top-bar-start">${mark("/")}${organizationHtml(context)}</div>${navHtml(context, page.nav)}${userMenu(context)}</div></header>`;
	return documentHtml(page.title, "shell", `${topBar}<main class="page">${header}${page.body}</main>${page.script ?? ""}`);
}

/** A status screen: what happened, in one sentence, and the next action. */
export interface StatusScreen {
	readonly title: string;
	/** One sentence (HTML): what happened, or what went wrong and what to do next. */
	readonly description: string;
	readonly icon: IconName;
	/** "error" colours the icon with the destructive token. */
	readonly tone?: "default" | "error";
	/** The next action: one button. None when the person has nothing to do here. */
	readonly action?: { readonly label: string; readonly href: string; readonly variant?: ButtonVariant; readonly icon?: IconName };
}

/** A status screen in the status layout: the mark over one centred card. */
export function statusPage(screen: StatusScreen): string {
	const iconClass = screen.tone === "error" ? "status-icon status-icon-error" : "status-icon";
	const action = screen.action
		? `<div class="card-footer status-footer"><a class="${buttonClass(screen.action.variant ?? "primary")}" href="${escapeHtml(screen.action.href)}">${
				screen.action.icon ? icon(screen.action.icon) : ""
			}${escapeHtml(screen.action.label)}</a></div>`
		: "";
	const card = `<section class="card"><div class="status-content"><div class="${iconClass}">${icon(screen.icon)}</div><div class="status-text"><h1 class="page-title">${escapeHtml(screen.title)}</h1><p>${screen.description}</p></div></div>${action}</section>`;
	return documentHtml(screen.title, "status", `<main class="status-layout">${mark()}<div class="status-column">${card}</div></main>`);
}
