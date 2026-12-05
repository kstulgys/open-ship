// The Instance stack: a Rivet control plane, a pool of nodes that run the Instance program, and the HTTP server of the
// Instance.
//   bun alchemy plan --stage <stage>      shows what a deploy would change, and changes nothing
//   bun alchemy deploy --stage <stage>    creates or updates the stack
//   bun alchemy destroy --stage <stage>   removes the stack
// The deploy reads these variables from the environment or from .env:
//   OPEN_SHIP_HOST              docker (the default), fly, hetzner or rivet-cloud (Rivet Cloud, with the server on Fly)
//   OPEN_SHIP_CONFIG            the Instance config file (default open-ship.yml). The stack copies each variable that the
//                               file names, such as ANTHROPIC_API_KEY, to the server and the nodes.
//   OPEN_SHIP_NODES             the number of nodes in the pool (default 1)
//   OPEN_SHIP_PORT              docker: the port of the server on the machine (default 3000)
//   OPEN_SHIP_RIVET_PORT        docker: the port of the control plane API on the machine (default 6420)
//   OPEN_SHIP_REGION            fly: the region; hetzner: the location. The Rivet engine, the nodes and the server go there.
//   OPEN_SHIP_PROTECTED_STAGES  the stages whose control plane and storage a deploy or destroy must not delete
//                               (default prod,production). To destroy a protected stage, deploy it once with a list
//                               that does not name it, then destroy it.
//   ALCHEMY_STATE_PASSPHRASE    the key of each secret in the stack state, in .alchemy/. Keep it in a secret manager.
// The cloud hosts also read the token of the cloud: FLY_API_TOKEN, HCLOUD_TOKEN, or RIVET_CLOUD_TOKEN and
// RIVET_CLOUD_CLUSTER.
import * as Docker from "@alchemy.run/docker";
import * as Fly from "@alchemy.run/fly";
import * as Hetzner from "@alchemy.run/hetzner";
import * as Rivet from "@alchemy.run/rivet";
import * as Alchemy from "alchemy";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import DockerServer from "./src/stack/docker-server.ts";
import FlyServer from "./src/stack/fly-server.ts";
import { hostName } from "./src/stack/host.ts";
import HetznerServer from "./src/stack/hetzner-server.ts";

export default Alchemy.Stack(
	"OpenShip",
	{
		providers: Layer.mergeAll(Docker.providers(), Fly.providers(), Hetzner.providers(), Rivet.providers()),
		state: Alchemy.localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
		// Secrets come from .env, then from the environment, which wins: `op run -- bun alchemy deploy` reads them from 1Password.
		secrets: [Alchemy.Secrets.DotEnv(), Alchemy.Secrets.ProcessEnv()],
	},
	Effect.gen(function* () {
		const host = yield* hostName;
		if (host === "docker") {
			const server = yield* DockerServer;
			return { host, server: server.name };
		}
		if (host === "hetzner") {
			const server = yield* HetznerServer;
			return { host, url: server.url };
		}
		// On fly and on rivet-cloud, the HTTP server runs on Fly.
		const server = yield* FlyServer;
		return { host, url: server.url };
	}),
);
