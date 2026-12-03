// Walking skeleton, in memory: one Review Run of one Lens on the Pi harness, ending in one Finding on the fake Forge.
// Run: bun src/inmemory.ts (with src/fakes.ts running).
import * as AI from "@alchemy.run/ai";
import * as Pi from "@alchemy.run/pi";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CredentialPicker, payingLanguageModel } from "./paying-model.ts";
import { FAKES, Lens, LensLive, PostFindingLive, Smart } from "./review.ts";

const calls: Array<{ session: string | undefined; credential: string }> = [];
const payer = { aliceSignInWorks: true };

// The Payer's Personal sign-in while it works, else the Instance Credential: chosen again on every model call.
const Picker = Layer.succeed(CredentialPicker, {
	pick: () =>
		Effect.sync(() =>
			payer.aliceSignInWorks
				? { provider: "anthropic~alice", label: "personal:alice (oauth)" }
				: { provider: "anthropic", label: "instance (api key)" },
		),
});

const SmartLive = Smart.layer(
	payingLanguageModel({
		baseUrl: FAKES,
		instanceApiKey: "sk-ant-api03-fake-instance",
		personal: { alice: { access: "sk-ant-oat01-fake-alice", refresh: "fake-refresh", expires: Date.now() + 3_600_000 } },
		calls,
	}).pipe(Layer.provide(Picker)),
);

const Harness = Layer.mergeAll(Pi.HarnessLive, AI.DefaultModel(Smart), PostFindingLive).pipe(
	Layer.provideMerge(Layer.mergeAll(Pi.MemoryStorage, SmartLive)),
);

const Live = AI.layerInMemory(LensLive.pipe(Layer.provide(Harness)));

const control = (body: unknown) =>
	Effect.promise(() => fetch(`${FAKES}/control`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json()));
const fakesLog = Effect.promise(() => fetch(`${FAKES}/log`).then((r) => r.json() as Promise<any[]>));

const program = Effect.gen(function* () {
	const lens = yield* Lens;
	const t0 = Date.now();
	const first = yield* lens.get("pr-1").prompt("Review this diff of src/sum.ts: for (i = 0; i < n - 1; i++) total += xs[i];", { requestId: "start" });
	console.log("RUN1 reply:", JSON.stringify(first.text), "ms", Date.now() - t0);
	payer.aliceSignInWorks = false;
	const second = yield* lens.get("pr-1").prompt("Review the next push too.");
	console.log("RUN1b reply:", JSON.stringify(second.text));
	const history = yield* lens.get("pr-1").history({ take: 50 });
	console.log("HISTORY pr-1:", JSON.stringify(history.items.map((i) => i.item.type + (i.item.type === "tool" ? ":" + i.item.name : ""))));

	yield* control({ refuse402: ["instance (api key)"] });
	const refused = yield* lens.get("pr-2").prompt("Review this diff.").pipe(Effect.result);
	console.log("RUN2 (402) result:", JSON.stringify(refused));
	const status2 = yield* lens.get("pr-2").status;
	console.log("RUN2 status:", JSON.stringify(status2));
	const history2 = yield* lens.get("pr-2").history({ take: 50 });
	console.log("RUN2 history:", JSON.stringify(history2.items));
	yield* control({ refuse402: [] });

	console.log("CALLS (picker):", JSON.stringify(calls));
	const log = yield* fakesLog;
	console.log("FAKES model calls:", JSON.stringify(log.filter((e) => e.kind === "model-call").map((e) => [e.credential, e.afterTool, e.oauthBeta])));
	console.log("FAKES findings:", JSON.stringify(log.filter((e) => e.kind === "finding").map((e) => [e.finding.path, e.finding.line, e.duplicate])));
});

await Effect.runPromise(program.pipe(Effect.provide(Live), Effect.provide(RuntimeContext.phantom), Effect.scoped) as never);
process.exit(0);
