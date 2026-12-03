// Dashboard helpers for the Instance test harness: sign in through the fake GitHub OAuth flow, then read pages,
// JSON and the live Run view over a WebSocket, as a browser does.
import { createHmac } from "node:crypto";
import type { ConfigObject, TestInstance } from "./test-instance.ts";

export const DASHBOARD_ORG = "acme";
export const DASHBOARD_CLIENT_SECRET = "dashboard-client-secret";

/** Turn the dashboard on in an Instance config: sign-in for members of `acme`. */
export function withDashboard(config: ConfigObject): void {
	config.dashboard = { organization: DASHBOARD_ORG, client_id: "Iv1.dashboard", client_secret_env: "DASHBOARD_CLIENT_SECRET" };
}

/** Environment for `withDashboard`. */
export const DASHBOARD_ENV = { DASHBOARD_CLIENT_SECRET };

export interface SignInResult {
	/** Status of the OAuth callback: 302 when signed in. */
	readonly status: number;
	readonly body: string;
	/** The signed-in browser; it has no session cookie when sign-in failed. */
	readonly browser: Browser;
}

/** A browser that keeps cookies for one Instance. */
export class Browser {
	readonly #instance: TestInstance;
	/** Headers that a proxy in front of the Instance adds to each request. */
	readonly #proxyHeaders: () => Record<string, string>;
	readonly cookies = new Map<string, string>();

	constructor(instance: TestInstance, proxyHeaders: () => Record<string, string> = () => ({})) {
		this.#instance = instance;
		this.#proxyHeaders = proxyHeaders;
	}

	get cookieHeader(): string {
		return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	}

	/** A request that does not follow redirects. */
	async request(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		for (const [name, value] of Object.entries(this.#proxyHeaders())) headers.set(name, value);
		if (this.cookies.size > 0) headers.set("cookie", this.cookieHeader);
		const response = await fetch(new URL(path, this.#instance.url), { ...init, headers, redirect: "manual" });
		for (const line of response.headers.getSetCookie()) {
			const [pair = ""] = line.split(";");
			const eq = pair.indexOf("=");
			const name = pair.slice(0, eq).trim();
			const value = pair.slice(eq + 1).trim();
			if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
		return response;
	}

	async page(path: string): Promise<{ status: number; body: string; location: string | null }> {
		const response = await this.request(path);
		return { status: response.status, body: await response.text(), location: response.headers.get("location") };
	}

	/** GET a dashboard page as JSON; throws unless the status is 200. */
	async json<T = any>(path: string): Promise<T> {
		const response = await this.request(path, { headers: { accept: "application/json" } });
		const text = await response.text();
		if (response.status !== 200) throw new Error(`GET ${path}: ${response.status} ${text}`);
		return JSON.parse(text) as T;
	}

	/** POST a form, as a browser does; return the status and the redirect location. */
	async post(path: string, form: Record<string, string>): Promise<{ status: number; body: string; location: string | null }> {
		const response = await this.request(path, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(form).toString(),
		});
		return { status: response.status, body: await response.text(), location: response.headers.get("location") };
	}

	/** Open the live view of a Run. */
	live(runName: string): Promise<LiveClient> {
		return LiveClient.open(new URL(`/live?name=${encodeURIComponent(runName)}`, this.#instance.url.replace(/^http/, "ws")), {
			...this.#proxyHeaders(),
			cookie: this.cookieHeader,
		});
	}
}

/** The secret that the trusted proxy of `withProxySignIn` signs the sign-in header with. */
export const PROXY_SECRET = "proxy-sign-in-secret-for-tests";

/** Environment for `withProxySignIn`. */
export const PROXY_ENV = { OPEN_SHIP_PROXY_SECRET: PROXY_SECRET };

/** Turn the dashboard on with trusted proxy sign-in: a proxy in front of the Instance names the login in a signed header. */
export function withProxySignIn(config: ConfigObject): void {
	config.dashboard = { sign_in: "proxy", proxy_secret_env: "OPEN_SHIP_PROXY_SECRET" };
}

/**
 * The sign-in header as a trusted proxy sends it: the login, the Unix time in seconds and the HMAC-SHA256 (hex) of
 * `<login>:<time>` with the proxy secret. `at`: the time in milliseconds.
 */
export function proxySignInHeader(login: string, at: number, secret = PROXY_SECRET): Record<string, string> {
	const time = Math.floor(at / 1000);
	const signature = createHmac("sha256", secret).update(`${login}:${time}`).digest("hex");
	return { "x-open-ship-sign-in": `${login}:${time}:${signature}` };
}

/** A browser behind the trusted proxy: each request carries a new sign-in header for `login`, at the Instance clock. */
export function proxyBrowser(instance: TestInstance, login: string, secret = PROXY_SECRET): Browser {
	return new Browser(instance, () => proxySignInHeader(login, instance.clock.now(), secret));
}

/** The "My AI subscription" page as JSON. */
export type MySignIn = {
	csrf: string;
	providers: { id: string; name: string }[];
	signIn: { provider: string; connectedAt: string; state: string } | null;
	flow: {
		provider: string;
		status: string;
		authUrl?: string;
		deviceCode?: { userCode: string; verificationUri: string };
		prompt?: { message: string };
		error?: string;
	} | null;
};

/**
 * Connect a Personal sign-in on "My AI subscription" with the paste-code flow: start the flow for `provider`, then paste
 * `code` at its prompt. Returns the page as JSON while the flow waits for the code, and after the code.
 */
export async function connectPersonalSignIn(
	browser: Browser,
	provider: string,
	code: string,
): Promise<{ waiting: MySignIn; done: MySignIn }> {
	const { csrf } = await browser.json<MySignIn>("/me/sign-in");
	const started = await browser.post("/me/sign-in/connect", { csrf, provider });
	if (started.status !== 303) throw new Error(`connect answered ${started.status}: ${started.body}`);
	const waiting = await browser.json<MySignIn>("/me/sign-in");
	if (!waiting.flow?.prompt) throw new Error(`The flow asks for no code: ${JSON.stringify(waiting.flow)}`);
	const answered = await browser.post("/me/sign-in/answer", { csrf, code });
	if (answered.status !== 303) throw new Error(`answer answered ${answered.status}: ${answered.body}`);
	return { waiting, done: await browser.json<MySignIn>("/me/sign-in") };
}

/** Start a connect flow for `provider` on "My AI subscription"; return the answer and the page as JSON after it. */
export async function startConnect(browser: Browser, provider: string): Promise<{ status: number; body: string; page: MySignIn }> {
	const { csrf } = await browser.json<MySignIn>("/me/sign-in");
	const { status, body } = await browser.post("/me/sign-in/connect", { csrf, provider });
	return { status, body, page: await browser.json<MySignIn>("/me/sign-in") };
}

/** Post a write of "My AI subscription" (`cancel` or `disconnect`) with the CSRF token of the page. */
export async function mySignInWrite(browser: Browser, action: "cancel" | "disconnect"): Promise<{ status: number; body: string }> {
	const { csrf } = await browser.json<MySignIn>("/me/sign-in");
	const { status, body } = await browser.post(`/me/sign-in/${action}`, { csrf });
	return { status, body };
}

/** Read "My AI subscription" as JSON until `until` holds, as the page does when it reloads while a flow waits. */
export async function waitForMySignIn(browser: Browser, until: (page: MySignIn) => boolean, timeoutMs = 10_000): Promise<MySignIn> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const page = await browser.json<MySignIn>("/me/sign-in");
		if (until(page)) return page;
		if (Date.now() > deadline) throw new Error(`My AI subscription did not change: ${JSON.stringify(page)}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Sign in to the dashboard as `login`, through GitHub OAuth on the fake Forge. */
export async function signIn(instance: TestInstance, login: string): Promise<SignInResult> {
	const browser = new Browser(instance);
	const start = await browser.request("/auth/login");
	const location = start.headers.get("location");
	if (start.status !== 302 || !location) throw new Error(`/auth/login answered ${start.status}`);
	const authorize = new URL(location);
	const state = authorize.searchParams.get("state") ?? "";
	const redirect = new URL(authorize.searchParams.get("redirect_uri") ?? "");
	const code = instance.forge.signInCode(login);
	const callback = await browser.request(`${redirect.pathname}?code=${code}&state=${state}`);
	return { status: callback.status, body: await callback.text(), browser };
}

/** A WebSocket client of the live Run view. Each message is one view of the Run. */
export class LiveClient {
	readonly frames: any[] = [];
	readonly #socket: WebSocket;
	#waiters: (() => void)[] = [];
	closed = false;

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.onmessage = (event) => {
			this.frames.push(JSON.parse(String(event.data)));
			this.#wake();
		};
		socket.onclose = () => {
			this.closed = true;
			this.#wake();
		};
	}

	static open(url: URL, headers: Record<string, string>): Promise<LiveClient> {
		// Node's WebSocket takes headers, which browsers set from their cookie store.
		const socket = new WebSocket(url, { headers } as never);
		return new Promise((resolve, reject) => {
			socket.onopen = () => resolve(new LiveClient(socket));
			socket.onerror = () => reject(new Error(`The live view refused the connection: ${url}`));
		});
	}

	#wake(): void {
		const waiters = this.#waiters;
		this.#waiters = [];
		for (const w of waiters) w();
	}

	/** Wait for the first frame (from index `from`) that matches; return it. */
	async waitFor(match: (frame: any) => boolean, from = 0, timeoutMs = 10_000): Promise<any> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = this.frames.slice(from).find(match);
			if (found) return found;
			if (this.closed) throw new Error(`The live view closed before a matching frame. Last: ${JSON.stringify(this.frames.at(-1))}`);
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`No matching live frame. Last: ${JSON.stringify(this.frames.at(-1))}`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.#waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}

	/** Wait until the server closes the connection. */
	async waitClosed(timeoutMs = 10_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!this.closed) {
			if (Date.now() > deadline) throw new Error("The live view did not close");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	close(): void {
		this.#socket.close();
	}
}

/** All streamed and stored text of every agent in a live frame, joined. */
export function frameText(frame: any): string {
	return (frame.agents ?? [])
		.map((a: any) => [...a.messages.map((m: any) => m.text ?? ""), a.streaming ?? ""].join("\n"))
		.join("\n");
}
