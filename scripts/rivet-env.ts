#!/usr/bin/env bun
// Print the four RIVET_* variables that reach an Instance stack from this computer, for `open-ship import-0.3` and
// `open-ship personal-sign-ins`. The values come from the state record of the pool of the stack, which holds the
// endpoint, the token, the namespace and the pool name on each host:
//   bun alchemy state read OpenShip/<stage>/Nodes --reveal | bun scripts/rivet-env.ts > rivet.env
// The token gives full access to the control plane. Keep rivet.env out of git, and delete it after use.

const WRONG_RECORD = "Pipe in the record of the pool: bun alchemy state read OpenShip/<stage>/Nodes --reveal | bun scripts/rivet-env.ts";

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

let record: { resourceType?: unknown; props?: Record<string, unknown> };
try {
	record = JSON.parse(await Bun.stdin.text());
} catch {
	fail(`The input is not JSON. ${WRONG_RECORD}`);
}
if (record.resourceType !== "Rivet.Pool" || typeof record.props !== "object" || record.props === null) {
	fail(`The input is not the record of a Rivet pool. ${WRONG_RECORD}`);
}
const props = record.props;
const token = text((props.token as { __redacted__?: unknown } | undefined)?.__redacted__) ?? text(props.token);
if (token === undefined || token === "<redacted>") fail(`The token in the record is masked. Read the record with --reveal. ${WRONG_RECORD}`);
const values = { RIVET_ENDPOINT: text(props.endpoint), RIVET_TOKEN: token, RIVET_NAMESPACE: text(props.namespace), RIVET_POOL: text(props.name) };
for (const [name, value] of Object.entries(values)) if (value === undefined) fail(`The record has no value for ${name}. ${WRONG_RECORD}`);
process.stdout.write(Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(""));
