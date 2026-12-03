// The smallest stack: checks that the Alchemy CLI plans and deploys on Bun. It has no resources.
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export default Alchemy.Stack(
	"OpenShipSpike",
	{ providers: Layer.empty, state: Alchemy.localState() },
	Effect.gen(function* () {
		return { ok: true };
	}),
);
