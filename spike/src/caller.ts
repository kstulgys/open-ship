// A caller of the Lens sessions on Rivet (the webhook side of an Instance), through the control plane's gateway.
// Usage: bun src/caller.ts <send|prompt|status|history> <session key> [text]
import "./runtime-flag.ts";
import * as AI from "@alchemy.run/ai";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import sessions from "./sessions.ts";
import { Lens } from "./review.ts";

// What a deploy binds into a caller's environment: the gateway of the control plane.
const bound: Record<string, string> = {
	RIVET_Sessions_ENDPOINT: process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420",
	RIVET_Sessions_TOKEN: process.env.RIVET_TOKEN ?? "",
	RIVET_Sessions_NAMESPACE: process.env.RIVET_NAMESPACE ?? "spike",
	RIVET_Sessions_POOL: process.env.RIVET_POOL ?? "default",
};
const Runtime = Layer.succeed(RuntimeContext, {
	Type: "spike-caller",
	id: "caller",
	env: {},
	get: (key: string) => Effect.succeed(bound[key] as never),
	set: (id: string) => Effect.succeed(id),
} as never);

const [verb, key, text] = process.argv.slice(2);
const program = Effect.gen(function* () {
	const lens = yield* Lens;
	const session = lens.get(key!);
	const t0 = Date.now();
	if (verb === "send") yield* session.send(text!, { requestId: "start" });
	if (verb === "prompt") console.log("REPLY", JSON.stringify((yield* session.prompt(text!)).text));
	if (verb === "status" || verb === "send") console.log("STATUS", JSON.stringify(yield* session.status));
	if (verb === "history") console.log("HISTORY", JSON.stringify((yield* session.history({ take: 100 })).items));
	console.log("ms", Date.now() - t0);
});

await Effect.runPromise(
	program.pipe(Effect.provide(sessions), Effect.provide(Runtime), Effect.scoped) as never,
);
process.exit(0);
