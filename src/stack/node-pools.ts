// The pools of nodes on Fly, Hetzner and Rivet Cloud. Each one is the pool of Alchemy for its host
// (RivetFly.MachinePool, RivetHetzner.ServerPool, RivetCloud.Pool) with one change: the nodes install the pi-env
// package, and OPEN_SHIP_PI_ENV_PACKAGE names its folder. A Sandbox backend copies the pi-env daemon into each Sandbox,
// and the bundle of the Instance program has no pi-env folder next to it (daemonFile in src/sandbox/lifecycle.ts). The
// Docker host does the same in its node image (docker-pool.ts).
//
// The resource ids are the ids that the pools of Alchemy use, so a deploy of an existing stack updates its nodes and
// replaces no resource.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Fly from "@alchemy.run/fly";
import * as Hetzner from "@alchemy.run/hetzner";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { PI_ENV_PACKAGE_ENV } from "../sandbox/lifecycle.ts";
import { piEnvVersion } from "./docker-pool.ts";
import { alchemyPoolHost, isImageProgram, makePoolLayer } from "./pool-host.js";

/** The npm package of the pi-env daemon builds. */
export const PI_ENV_PACKAGE = "@earendil-works/pi-env";

/** The environment of every node: the environment of the pool, and the folder of the installed pi-env. */
const withPiEnv = (env: Output.Output<Record<string, unknown>>, folder: string) =>
	env.pipe(Output.map((values) => ({ ...values, [PI_ENV_PACKAGE_ENV]: folder })));

const jsOnly = (label: string) => Effect.die(new Error(`The Instance program is a JavaScript program: ${label} has no image program to run.`));

/** `replicas` nodes on Fly Machines in `region` (default iad), as RivetFly.MachinePool runs them. */
export function FlyPool(id: string, options: { readonly replicas: number; readonly region?: string }): Layer.Layer<PoolHost, never, any> {
	return makePoolLayer({
		label: "Open Ship FlyPool",
		id,
		settings: {},
		expected: "a reachable control plane",
		network: () => ({ kind: "none" as const }),
		nodes: (nodes) =>
			Effect.gen(function* () {
				if (isImageProgram(nodes.program)) return yield* jsOnly("the Fly pool");
				const { bundleNodes, secretNodeEnvironment } = yield* alchemyPoolHost;
				yield* Fly.Service(`${id}Nodes`, {
					main: (yield* bundleNodes("fly", id, nodes.program)) as unknown as string,
					// The image of a Fly Service installs these packages in /app/node_modules.
					build: { install: { rivetkit: nodes.rivetkitVersion, [PI_ENV_PACKAGE]: piEnvVersion() } },
					public: false,
					services: [],
					region: options.region ?? "iad",
					count: options.replicas,
					guest: { cpus: 1, memoryMb: 1024 },
					env: withPiEnv(secretNodeEnvironment(nodes), `/app/node_modules/${PI_ENV_PACKAGE}`) as never,
				});
			}),
	});
}

/** `replicas` nodes on Hetzner Servers in `location` (default nbg1), one Server each, as RivetHetzner.ServerPool runs them. */
export function HetznerPool(id: string, options: { readonly replicas: number; readonly location?: string }): Layer.Layer<PoolHost, never, any> {
	return makePoolLayer({
		label: "Open Ship HetznerPool",
		id,
		settings: {},
		expected: "a reachable control plane",
		network: () => ({ kind: "none" as const }),
		nodes: (nodes) =>
			Effect.gen(function* () {
				if (isImageProgram(nodes.program)) return yield* jsOnly("the Hetzner pool");
				const { bundleNodes, secretNodeEnvironment } = yield* alchemyPoolHost;
				const program = {
					main: (yield* bundleNodes("hetzner", id, nodes.program)) as unknown as string,
					build: { install: { rivetkit: nodes.rivetkitVersion, [PI_ENV_PACKAGE]: piEnvVersion() } },
				};
				const firewall = yield* Hetzner.Firewall(`${id}Firewall`, {
					rules: [{ description: "SSH, which deploys the nodes", direction: "in", protocol: "tcp", port: "22", sourceIps: ["0.0.0.0/0", "::/0"] }],
				});
				// A Hetzner Service installs the packages in the folder of its unit, which is its working directory, so the
				// folder of pi-env is relative to it.
				const env = withPiEnv(secretNodeEnvironment(nodes), `node_modules/${PI_ENV_PACKAGE}`);
				for (let i = 0; i < options.replicas; i++) {
					const server = yield* Hetzner.Server(`${id}Node${i}`, {
						serverType: "cx23",
						image: "ubuntu-24.04",
						location: options.location ?? "nbg1",
						firewalls: [firewall],
						enableIpv6: false,
					});
					yield* Hetzner.Service(`${id}Node${i}Service`, { server, ...program, env: env as never });
				}
			}),
	});
}

/**
 * The Dockerfile of a node on Rivet Cloud: the image of RivetCloud.Pool, with pi-env. Rivet Cloud adds the environment
 * of the pool as /etc/rivet-env, which the start command reads.
 */
export const rivetCloudNodeDockerfile = (rivetkitVersion: string, piEnv: string) => `FROM --platform=linux/amd64 oven/bun:1
WORKDIR /app
RUN bun add rivetkit@${rivetkitVersion} ${PI_ENV_PACKAGE}@${piEnv} \\
	&& test -x node_modules/${PI_ENV_PACKAGE}/bin/pi-env-linux-x64/pi-env
ENV ${PI_ENV_PACKAGE_ENV}=/app/node_modules/${PI_ENV_PACKAGE}
COPY node.mjs ./
CMD ["sh", "-c", "set -a && . /etc/rivet-env && set +a && exec bun /app/node.mjs"]
`;

/** `nodeCount` nodes on Rivet Cloud, as RivetCloud.Pool runs them, from an image with pi-env. */
export function RivetCloudPool(id: string, options: { readonly nodeCount: number }): Layer.Layer<PoolHost, never, any> {
	return makePoolLayer({
		label: "Open Ship RivetCloudPool",
		id,
		settings: {},
		expected: "a Rivet Cloud cluster (RivetCloud.ControlPlane)",
		network: (cluster): { readonly cluster: Input<string> } | undefined =>
			cluster.rivetCloudCluster === undefined ? undefined : { cluster: cluster.rivetCloudCluster },
		nodes: (nodes) =>
			Effect.gen(function* () {
				if (isImageProgram(nodes.program)) return yield* jsOnly("the Rivet Cloud pool");
				const { bundleNodes, nodeEnvironment } = yield* alchemyPoolHost;
				const stack = yield* Stack;
				const dockerfile = rivetCloudNodeDockerfile(nodes.rivetkitVersion, piEnvVersion());
				// The build context is the folder of the bundle, with the Dockerfile next to it.
				const context = (yield* bundleNodes("rivet-cloud", id, nodes.program)).pipe(
					Output.map((main: string) => {
						writeFileSync(join(dirname(main), "Dockerfile"), dockerfile);
						return dirname(main);
					}),
				);
				const env = nodeEnvironment(nodes).pipe(
					Output.map((values) => ({ ...values, ALCHEMY_STACK_NAME: stack.name, ALCHEMY_STAGE: stack.stage, ALCHEMY_PHASE: "runtime" })),
				);
				yield* RivetCloud.RunnerPool(`${id}Nodes`, {
					cluster: nodes.network.cluster as string,
					context: context as unknown as string,
					env: env as unknown as Record<string, string>,
					nodeCount: options.nodeCount,
				});
			}),
	});
}
