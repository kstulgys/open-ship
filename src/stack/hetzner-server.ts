// The HTTP server of an Instance stack on Hetzner Cloud: a Hetzner Service on a Server of its own, at
// http://<address>:3000. The secrets go over SSH into an env file that only root on the Server can read.
import * as Hetzner from "@alchemy.run/hetzner";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { instanceEnvironment, SERVER_PORT, serverProgram } from "./server.ts";

export default class HetznerServer extends Hetzner.Service<HetznerServer>()(
	"InstanceServer",
	Effect.gen(function* () {
		const location = yield* Config.String("OPEN_SHIP_REGION").pipe(Config.withDefault("nbg1"));
		const server = yield* Hetzner.Server("InstanceServerHost", { serverType: "cx23", image: "ubuntu-24.04", location });
		return {
			server,
			main: import.meta.url,
			port: SERVER_PORT,
			env: yield* instanceEnvironment,
		};
	}).pipe(Effect.orDie),
	serverProgram,
) {}
