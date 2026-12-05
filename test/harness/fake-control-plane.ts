// A fake of the Control plane that a hosted Instance talks to. Here it is the GitHub token broker, as documented in
// docs/hosting/token-broker.md: it hands installation tokens to the Instance that shows the Instance token.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A token request as the broker got it. `repo` is absent for a request about an organization. */
export interface TokenRequest {
	readonly owner: string;
	readonly repo?: string;
}

export class FakeControlPlane {
	/** The Instance token: the secret that the Instance sends to the broker. */
	readonly instanceToken = "instance-token-of-acme";
	/** The slug of the GitHub App. Its login on GitHub is `open-ship[bot]`, as the fake Forge writes it. */
	readonly slug = "open-ship";
	readonly installationId = 7;
	/** The accounts (organizations or users) of the installation of this Instance. */
	readonly owners = new Set(["acme"]);
	/** How long each new token lives. */
	tokenLifetimeMs = 3_600_000;
	/** Each token request that the broker answered or refused, oldest first. */
	readonly tokenRequests: TokenRequest[] = [];
	readonly #issued = new Set<string>();
	#refuse: number | undefined;
	#server: Server | undefined;
	#next = 0;
	/** The broker URL, with a path, as a Control plane can serve the broker under one. */
	url = "";

	/** Start the server on `host`; a container on Docker reaches it only on an address other than 127.0.0.1. */
	static async start(host = "127.0.0.1"): Promise<FakeControlPlane> {
		const plane = new FakeControlPlane();
		await plane.#listen(host);
		return plane;
	}

	/** Answer each broker request with this HTTP status (a 401, 403 or 5xx); `undefined` answers again. */
	refuseWith(status: number | undefined): void {
		this.#refuse = status;
	}

	/** True for an `Authorization` header with a token that the broker gave. The fake GitHub API refuses each other one. */
	accepts(authorization: string | undefined): boolean {
		const match = /^token (\S+)$/i.exec(authorization ?? "");
		return match !== null && this.#issued.has(match[1]!);
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	async #listen(host: string): Promise<void> {
		this.#server = createServer((req, res) => {
			const send = (status: number, body: unknown) =>
				res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
			this.#handle(req)
				.then(({ status, body }) => send(status, body))
				.catch((error: unknown) => send(500, { message: String(error) }));
		});
		await new Promise<void>((resolve) => this.#server!.listen(0, host, resolve));
		this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/github`;
	}

	async #handle(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		if (req.headers.authorization !== `Bearer ${this.instanceToken}`) return { status: 401, body: { message: "Unknown Instance token" } };
		if (req.method === "GET" && path === "/github/app") {
			if (this.#refuse !== undefined) return { status: this.#refuse, body: { message: `Refused with ${this.#refuse}` } };
			return { status: 200, body: { slug: this.slug } };
		}
		if (req.method === "POST" && path === "/github/installation-token") {
			const asked = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { owner?: unknown; repo?: unknown };
			if (typeof asked.owner !== "string") return { status: 400, body: { message: "owner is required" } };
			this.tokenRequests.push({ owner: asked.owner, ...(typeof asked.repo === "string" && { repo: asked.repo }) });
			if (this.#refuse !== undefined) return { status: this.#refuse, body: { message: `Refused with ${this.#refuse}` } };
			if (!this.owners.has(asked.owner.toLowerCase())) {
				return { status: 403, body: { message: `${asked.owner} is not in the installation of this Instance` } };
			}
			const token = `ghs_brokered${++this.#next}`;
			this.#issued.add(token);
			return {
				status: 201,
				body: { installation_id: this.installationId, token, expires_at: new Date(Date.now() + this.tokenLifetimeMs).toISOString() },
			};
		}
		return { status: 404, body: { message: "Not Found" } };
	}
}
