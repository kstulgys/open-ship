// The HTTP server of an Instance stack on Fly.io: a public Fly Service at https://<app>.fly.dev. Each secret is a secret
// of its Fly App, out of the Machine config. The `fly` and `rivet-cloud` hosts run it.
import * as Fly from "@alchemy.run/fly";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { instanceEnvironment, SERVER_PORT, serverProgram } from "./server.ts";

export default class FlyServer extends Fly.Service<FlyServer>()(
	"InstanceServer",
	Effect.gen(function* () {
		const region = yield* Config.String("OPEN_SHIP_REGION").pipe(Config.withDefault("iad"));
		return {
			main: import.meta.url,
			port: SERVER_PORT,
			region,
			count: 1,
			env: yield* instanceEnvironment,
		};
	}).pipe(Effect.orDie),
	serverProgram,
) {}
