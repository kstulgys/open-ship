// The Lens sessions on Rivet: each session is a Durable Object of the class "Sessions", with its own SQLite.
// The pool's nodes load this module's default export; a caller imports it too and reaches the sessions through the gateway.
import * as AI from "@alchemy.run/ai";
import * as AIRivet from "@alchemy.run/ai/Rivet";
import * as Pi from "@alchemy.run/pi";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CredentialPicker, payingLanguageModel } from "./paying-model.ts";
import { FAKES, LensLive, PostFindingLive, Smart } from "./review.ts";
import { RivetStorage } from "./rivet-storage.ts";

const PAYER_FILE = `${process.env.HOME}/spike-payer.json`;

// A session whose key starts with "alice-" has the Payer alice. Her sign-in works while the payer file says so.
const Picker = Layer.succeed(CredentialPicker, {
	pick: (session) =>
		Effect.sync(() => {
			const works = (() => {
				try {
					return JSON.parse(readFileSync(PAYER_FILE, "utf8")).aliceSignInWorks === true;
				} catch {
					return false;
				}
			})();
			return session?.startsWith("alice-") && works
				? { provider: "anthropic~alice", label: "personal:alice (oauth)" }
				: { provider: "anthropic", label: "instance (api key)" };
		}),
});

const note = (body: unknown) =>
	Effect.promise(() => fetch(`${FAKES}/note`, { method: "POST", body: JSON.stringify(body) })).pipe(Effect.asVoid);

const SmartLive = Smart.layer(
	payingLanguageModel({
		baseUrl: FAKES,
		instanceApiKey: "sk-ant-api03-fake-instance",
		personal: { alice: { access: "sk-ant-oat01-fake-alice", refresh: "fake-refresh", expires: Date.now() + 3_600_000 } },
		calls: [],
		onRefusal: (session, credential) => note({ refused: credential, session }),
	}).pipe(Layer.provide(Picker)),
);

const Harness = Layer.mergeAll(Pi.HarnessLive, AI.DefaultModel(Smart), PostFindingLive).pipe(
	Layer.provideMerge(Layer.mergeAll(RivetStorage, SmartLive)),
);

// The pool is already running (started by hand), so deploying to it does nothing.
const Pool = Layer.succeed(PoolHost, {
	deployExternal: () => Effect.void,
	deployCrate: () => Effect.void,
	deployDockerfile: () => Effect.void,
} as never);

export default AIRivet.ProcessSessions("Sessions", { main: import.meta.url, pool: Pool }, LensLive.pipe(Layer.provide(Harness)));
