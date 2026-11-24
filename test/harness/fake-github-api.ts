// A fake of the part of the GitHub REST API that `open-ship setup` calls, and a reader for the setup page.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const CONVERSION = {
	id: 4242,
	slug: "open-ship-acme",
	pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----\n",
	webhook_secret: "whsec-from-github",
	client_id: "Iv1.abc123",
	client_secret: "client-secret-from-github",
	html_url: "https://github.com/apps/open-ship-acme",
};

/** The part of the GitHub REST API that the manifest flow calls: it exchanges a code for the new app. */
export class FakeGitHubApi {
	readonly conversions: string[] = [];
	#server: Server | undefined;
	url = "";

	async start(): Promise<void> {
		this.#server = createServer((req, res) => {
			const match = /^\/app-manifests\/([^/]+)\/conversions$/.exec(req.url ?? "");
			if (req.method === "POST" && match) {
				this.conversions.push(match[1]!);
				res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(CONVERSION));
				return;
			}
			res.writeHead(404, { "content-type": "application/json" }).end('{"message":"Not Found"}');
		});
		await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

/** Read the form on the setup page: where it posts and the manifest it sends. */
// biome-ignore lint: the manifest is free-form JSON that tests read.
export type Manifest = Record<string, any>;

export async function readSetupPage(url: string): Promise<{ action: string; manifest: Manifest }> {
	const html = await (await fetch(url)).text();
	const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
	const value = /name="manifest"[^>]*value="([^"]*)"/.exec(html)?.[1];
	if (!action || value === undefined) throw new Error(`No manifest form on the setup page:\n${html}`);
	const unescape = (s: string) =>
		s.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&#39;", "'").replaceAll("&amp;", "&");
	return { action: unescape(action), manifest: JSON.parse(unescape(value)) };
}
