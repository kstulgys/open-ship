// The static files of the dashboard: the stylesheet, the Geist font with its licence, the Open Ship mark and the live view
// script of the Run page. The URL of
// each file carries a hash of its content, so a browser keeps the file for a year and gets a new URL when it changes.
// The files hold no data, so the asset route needs no sign-in. It serves only these files; any other path is 404.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";

export const ASSET_PREFIX = "/assets/";

interface Asset {
	/** The URL path, with the content hash: `/assets/<name>.<hash>.<ext>`. */
	readonly path: string;
	readonly type: string;
	readonly body: Buffer;
}

const FOLDER = new URL("./assets/", import.meta.url);

function asset(file: string, type: string, transform?: (text: string) => string): Asset {
	const raw = readFileSync(new URL(file, FOLDER));
	const body = transform ? Buffer.from(transform(raw.toString("utf8"))) : raw;
	const hash = createHash("sha256").update(body).digest("hex").slice(0, 10);
	const dot = file.lastIndexOf(".");
	return { path: `${ASSET_PREFIX}${file.slice(0, dot)}.${hash}${file.slice(dot)}`, type, body };
}

const font = asset("geist.woff2", "font/woff2");
const fontLicence = asset("geist-ofl.txt", "text/plain; charset=utf-8");
const mark = asset("mark.svg", "image/svg+xml");
const liveView = asset("live-view.js", "text/javascript; charset=utf-8");
// The stylesheet names the font and its licence by their hashed paths, so its own hash changes with theirs.
const stylesheet = asset("dashboard.css", "text/css; charset=utf-8", (text) =>
	text.replaceAll('url("geist.woff2")', `url("${font.path}")`).replaceAll("geist-ofl.txt", fontLicence.path),
);

/** The URL paths of the dashboard assets, for the links of each page. */
export const ASSETS = { stylesheet: stylesheet.path, mark: mark.path, font: font.path, fontLicence: fontLicence.path, liveView: liveView.path } as const;

/** The Open Ship mark as SVG markup, for the top bar and the status screens. */
export const MARK_SVG = mark.body.toString("utf8").trim();

const BY_PATH = new Map([stylesheet, font, fontLicence, mark, liveView].map((a) => [a.path, a]));

/** Each asset with its URL path and content, for the fixture pages (scripts/dashboard-fixtures.ts). */
export const ASSET_FILES: readonly { readonly path: string; readonly body: Buffer }[] = [...BY_PATH.values()];

/** Answer a GET or HEAD of an asset path: the file with a long cache time, or 404. */
export function serveAsset(res: ServerResponse, path: string): void {
	const found = BY_PATH.get(path);
	if (!found) {
		res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("not found");
		return;
	}
	res
		.writeHead(200, {
			"content-type": found.type,
			"content-length": found.body.length,
			"cache-control": "public, max-age=31536000, immutable",
			"x-content-type-options": "nosniff",
		})
		.end(found.body);
}
