// Render each page of the dashboard in each of its states to static HTML, with fixture data: no Instance, no GitHub
// and no sign-in. Each page module has its states in scripts/dashboard-fixtures/<page>.ts; add a state there.
//
// Usage: node scripts/dashboard-fixtures.ts [--out <folder>] [--serve <port>] [--host <address>]
//   --out    the folder for the HTML files and the assets (default: dist/dashboard-fixtures)
//   --serve  after the render, serve the folder on <port>, so a browser can open index.html
//   --host   the address that --serve listens on (default: 127.0.0.1, only this machine); 0.0.0.0 opens it to the network
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize } from "node:path";
import { parseArgs } from "node:util";
import { ASSET_FILES } from "../src/dashboard/assets.ts";
import { escapeHtml } from "../src/shared/html.ts";
import type { Fixture } from "./dashboard-fixtures/fixture.ts";
import { fixtures as layout } from "./dashboard-fixtures/layout.ts";
import { fixtures as myAiSubscription } from "./dashboard-fixtures/my-ai-subscription.ts";
import { fixtures as pullRequest } from "./dashboard-fixtures/pull-request.ts";
import { fixtures as pullRequests } from "./dashboard-fixtures/pull-requests.ts";
import { fixtures as reviews } from "./dashboard-fixtures/reviews.ts";
import { fixtures as run } from "./dashboard-fixtures/run.ts";
import { fixtures as spend } from "./dashboard-fixtures/spend.ts";
import { fixtures as status } from "./dashboard-fixtures/status.ts";

const FIXTURES: readonly Fixture[] = [...pullRequests, ...pullRequest, ...run, ...spend, ...reviews, ...myAiSubscription, ...status, ...layout];

const { values } = parseArgs({ options: { out: { type: "string" }, serve: { type: "string" }, host: { type: "string" } } });
const out = values.out ?? "dist/dashboard-fixtures";

/** The file name of a fixture: "pull-requests--empty.html". */
function fileName(fixture: Fixture): string {
	return `${fixture.page}--${fixture.state.replaceAll(/[^a-z0-9]+/gi, "-").toLowerCase()}.html`;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "assets"), { recursive: true });
for (const asset of ASSET_FILES) writeFileSync(join(out, asset.path), asset.body);
for (const fixture of FIXTURES) writeFileSync(join(out, fileName(fixture)), fixture.html());
const links = FIXTURES.map((f) => `<li><a href="${fileName(f)}">${escapeHtml(f.page)}: ${escapeHtml(f.state)}</a></li>`).join("");
writeFileSync(join(out, "index.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dashboard fixtures</title></head><body><h1>Dashboard fixtures</h1><ul>${links}</ul></body></html>`);
console.log(`Rendered ${FIXTURES.length} fixture pages to ${out}`);

if (values.serve !== undefined) {
	const port = Number(values.serve);
	const host = values.host ?? "127.0.0.1";
	const types: Record<string, string> = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", woff2: "font/woff2", svg: "image/svg+xml", txt: "text/plain; charset=utf-8" };
	createServer((req, res) => {
		const path = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname)).replace(/^(\.\.[/\\])+/, "");
		const file = join(out, path.endsWith("/") ? `${path}index.html` : path);
		try {
			const body = readFileSync(file);
			res.writeHead(200, { "content-type": types[file.split(".").pop() ?? ""] ?? "application/octet-stream" }).end(body);
		} catch {
			res.writeHead(404).end("not found");
		}
	}).listen(port, host, () => console.log(`Serving ${out} on http://${host}:${port}/`));
}
