// Runs Open Ship's checkout tools and host tool helpers on the pi-durable that @alchemy.run/pi bundles.
// It runs from a copy of src/ under spike/, so "@earendil-works/*" resolves to the spike's 1.5.0 packages.
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CHECKOUT_TOOLS, checkoutEnv } from "../.os15/src/durable/checkout-tools.ts";
import * as workspace from "../.os15/src/durable/workspace.ts";

const dir = await mkdtemp(join(tmpdir(), "checkout-"));
await mkdir(join(dir, "src"));
await writeFile(join(dir, "src/sum.ts"), "export const sum = (xs: number[]) => {\n  let t = 0;\n  for (let i = 0; i < xs.length - 1; i++) t += xs[i];\n  return t;\n};\n");
const env = await checkoutEnv(dir);
const pkg = await import("@earendil-works/pi-durable/package.json", { with: { type: "json" } });
console.log("pi-durable", pkg.default.version, "tools:", CHECKOUT_TOOLS.map((t: any) => t.name).join(","), "workspace exports:", Object.keys(workspace).join(","));
for (const tool of CHECKOUT_TOOLS as any[]) {
	const args = tool.name === "read" ? { path: "src/sum.ts" } : tool.name === "ls" ? { path: "." } : tool.name === "grep" ? { pattern: "xs" } : { pattern: "**/*.ts" };
	try {
		const out = await tool.execute(args, { env, conversationId: 1, callId: "c1" }, { ...BACKGROUND_CONTEXT, abortSignal: new AbortController().signal });
		console.log(tool.name, "->", JSON.stringify(out).slice(0, 160));
	} catch (error) {
		console.log(tool.name, "THREW", String(error).slice(0, 200));
	}
}
const write = await env.writeFile("x.txt", "no", BACKGROUND_CONTEXT as never);
console.log("write refused:", JSON.stringify(write).slice(0, 120));
const outside = await env.readTextFile("/etc/hostname", BACKGROUND_CONTEXT as never);
console.log("outside refused:", JSON.stringify(outside).slice(0, 120));
