// The Instance stack: one server that runs the Open Ship process, and one volume that keeps its data folder.
//   bun alchemy plan --stage <stage>      shows what a deploy would change, and changes nothing
//   bun alchemy deploy --stage <stage>    creates or updates the stack
//   bun alchemy destroy --stage <stage>   removes the stack
// The deploy reads these variables from the environment or from .env:
//   OPEN_SHIP_HOST              docker (the default), fly or hetzner
//   OPEN_SHIP_CONFIG            the Instance config file (default open-ship.yml). The stack copies each variable that the
//                               file names, such as ANTHROPIC_API_KEY, to the server.
//   OPEN_SHIP_PORT              docker: the port of the server on the machine (default 3000)
//   OPEN_SHIP_DOCKER_GID        docker: the group ID of the Docker socket (default: the group of /var/run/docker.sock)
//   OPEN_SHIP_DOMAIN            hetzner: the domain of the Instance, for its HTTPS certificate (default
//                               <server address with dashes>.sslip.io)
//   OPEN_SHIP_REGION            fly: the region (default iad); hetzner: the location (default nbg1)
//   OPEN_SHIP_IMAGE             fly and hetzner: the image (default ghcr.io/kstulgys/open-ship:<version in package.json>)
//   OPEN_SHIP_PROTECTED_STAGES  the stages whose volume a deploy or destroy must not delete (default prod,production).
//                               To destroy a protected stage, deploy it once with a list that does not name it, then
//                               destroy it.
//   ALCHEMY_STATE_PASSPHRASE    the key of each secret in the stack state, in .alchemy/. Keep it in a secret manager.
// The fly host also reads FLY_API_TOKEN, and the hetzner host HCLOUD_TOKEN.
import * as Docker from "@alchemy.run/docker";
import * as Fly from "@alchemy.run/fly";
import * as Hetzner from "@alchemy.run/hetzner";
import * as Alchemy from "alchemy";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { dockerHost } from "./stack/docker.ts";
import { flyHost } from "./stack/fly.ts";
import { HostedContainerProvider } from "./stack/hetzner-container.ts";
import { hetznerHost } from "./stack/hetzner.ts";
import { type HostName, hostName } from "./stack/host.ts";

/** The resources of each host. */
const hosts = { docker: dockerHost, fly: flyHost, hetzner: hetznerHost } satisfies Record<HostName, unknown>;

export default Alchemy.Stack(
	"OpenShip",
	{
		providers: Layer.mergeAll(Docker.providers(), Fly.providers(), Hetzner.providers(), HostedContainerProvider()),
		state: Alchemy.localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
		// Secrets come from .env, then from the environment, which wins: `op run -- bun alchemy deploy` reads them from 1Password.
		secrets: [Alchemy.Secrets.DotEnv(), Alchemy.Secrets.ProcessEnv()],
	},
	Effect.gen(function* () {
		return yield* hosts[yield* hostName];
	}),
);
