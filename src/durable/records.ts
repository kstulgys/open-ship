// Small named values that outlive one Run, such as a pull request's Review subscription. Part of the Durable runtime
// module: workflows, host tools and the Instance read and write them.
import { defineDocFamily } from "@earendil-works/pi-durable";
import type { Json } from "./durable.ts";

export const Records = defineDocFamily<{ value: Json }, null>({
	kind: "openship.record",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ value: null }),
	checkpointWhen: () => true,
});

/** A plain copy of a document value. A document value read in a commit cannot be used after the commit ends. */
export function copyJson(value: Json): Json {
	return value === null || typeof value !== "object" ? value : (JSON.parse(JSON.stringify(value)) as Json);
}
