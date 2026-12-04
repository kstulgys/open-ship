// The static files of the dashboard: the stylesheet, the Geist font with its licence, the Open Ship mark and the live view
// script of the Run page. The URL of
// each file carries a hash of its content, so a browser keeps the file for a year and gets a new URL when it changes.
// The files hold no data, so the asset route needs no sign-in. It serves only these files; any other path is 404.
//
// The files live in src/dashboard/assets/, and src/dashboard/asset-files.ts holds them as base64 (see
// scripts/dashboard-assets.ts), so a bundle of the Instance program carries them.
import { createHash } from "node:crypto";
import { ASSET_FILES } from "./asset-files.ts";

export const ASSET_PREFIX = "/assets/";

interface Asset {
	/** The URL path, with the content hash: `/assets/<name>.<hash>.<ext>`. */
	readonly path: string;
	readonly type: string;
	readonly body: Buffer;
}

function asset(file: string, type: string, transform?: (text: string) => string): Asset {
	const kept = ASSET_FILES[file];
	if (kept === undefined) throw new Error(`No dashboard asset ${file}: run bun scripts/dashboard-assets.ts`);
	const raw = Buffer.from(kept, "base64");
	const body = transform ? Buffer.from(transform(raw.toString("utf8"))) : raw;
	const hash = createHash("sha256").update(body).digest("hex").slice(0, 10);
	const dot = file.lastIndexOf(".");
	return { path: `${ASSET_PREFIX}${file.slice(0, dot)}.${hash}${file.slice(dot)}`, type, body };
}

interface Loaded {
	readonly stylesheet: Asset;
	readonly font: Asset;
	readonly fontLicence: Asset;
	readonly mark: Asset;
	readonly liveView: Asset;
	readonly byPath: ReadonlyMap<string, Asset>;
}

let loaded: Loaded | undefined;

/** The files, decoded at the first use and not when the module loads. */
function load(): Loaded {
	if (loaded) return loaded;
	const font = asset("geist.woff2", "font/woff2");
	const fontLicence = asset("geist-ofl.txt", "text/plain; charset=utf-8");
	const mark = asset("mark.svg", "image/svg+xml");
	const liveView = asset("live-view.js", "text/javascript; charset=utf-8");
	// The stylesheet names the font and its licence by their hashed paths, so its own hash changes with theirs.
	const stylesheet = asset("dashboard.css", "text/css; charset=utf-8", (text) =>
		text.replaceAll('url("geist.woff2")', `url("${font.path}")`).replaceAll("geist-ofl.txt", fontLicence.path),
	);
	const byPath = new Map([stylesheet, font, fontLicence, mark, liveView].map((a) => [a.path, a]));
	loaded = { stylesheet, font, fontLicence, mark, liveView, byPath };
	return loaded;
}

/** The URL paths of the dashboard assets, for the links of each page. */
export const ASSETS = {
	get stylesheet() {
		return load().stylesheet.path;
	},
	get mark() {
		return load().mark.path;
	},
	get font() {
		return load().font.path;
	},
	get fontLicence() {
		return load().fontLicence.path;
	},
	get liveView() {
		return load().liveView.path;
	},
};

/** The Open Ship mark as SVG markup, for the top bar and the status screens. */
export function markSvg(): string {
	return load().mark.body.toString("utf8").trim();
}

/** Each asset with its URL path and content, for the fixture pages (scripts/dashboard-fixtures.ts). */
export function assetFiles(): readonly { readonly path: string; readonly body: Buffer }[] {
	return [...load().byPath.values()];
}

/** The answer to a GET or HEAD of an asset path: the file with a long cache time, or 404. */
export function assetResponse(path: string): Response {
	const found = load().byPath.get(path);
	if (!found) return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
	// A Uint8Array over its own ArrayBuffer: the DOM type of a Response body takes it, and a Node Buffer it does not.
	return new Response(new Uint8Array(found.body), {
		status: 200,
		headers: {
			"content-type": found.type,
			"content-length": String(found.body.length),
			"cache-control": "public, max-age=31536000, immutable",
			"x-content-type-options": "nosniff",
		},
	});
}
