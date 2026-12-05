// The pool of nodes on the Docker host. It is the swarm pool of Alchemy (RivetDocker.SwarmPool) with two changes. With
// them, the nodes can run a Steward round with the `docker` Sandbox backend:
// - The node image has git, the docker CLI and the pi-env daemon builds (src/stack/node-image/Dockerfile).
// - Each node mounts the socket of the Docker daemon of the host.
//
// The socket gives the nodes root access to the Docker host: a node can start any container there. The Sandbox
// containers that the `docker` backend starts run beside the stack, on the same daemon.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packagedDaemon } from "@earendil-works/pi-env";
import * as Docker from "@alchemy.run/docker";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// Alchemy exports no way to change the image or the mounts of the swarm pool's nodes, so this module builds the pool
// as RivetDocker.SwarmPool does, with the helper that SwarmPool uses (pool-host.js).
import { isImageProgram, makePoolLayer } from "./pool-host.js";

/** The folder of the node image. */
export const NODE_IMAGE_CONTEXT = fileURLToPath(new URL("./node-image", import.meta.url));

/** The version of the pi-env package that the deploy resolves, which the node image installs. Read at deploy only. */
export function piEnvVersion(): string {
	// packagedDaemon gives <package>/bin/pi-env-linux-x64/pi-env.
	const root = dirname(dirname(dirname(packagedDaemon({ platform: "linux", arch: "x64" }))));
	return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
}

/** Where the node finds the Docker daemon: the default socket of the docker CLI. */
export const DOCKER_SOCKET_TARGET = "/var/run/docker.sock";

/** The socket of the Docker daemon on the host: OPEN_SHIP_DOCKER_SOCKET, /var/run/docker.sock when it is not set. */
const dockerSocket = Config.String("OPEN_SHIP_DOCKER_SOCKET").pipe(Config.withDefault(DOCKER_SOCKET_TARGET));

/** `replicas` nodes on the Docker swarm of the control plane (RivetDocker.SwarmControlPlane). */
export function DockerPool(id: string, options: { readonly replicas: number }): Layer.Layer<PoolHost, never, any> {
	return Layer.unwrap(
		Effect.map(dockerSocket, (socket) =>
			makePoolLayer({
				label: "Open Ship DockerPool",
				id,
				settings: {},
				expected: "a Docker network (RivetDocker.SwarmControlPlane)",
				network: (cluster) => (cluster.network?.kind === "docker" ? cluster.network : undefined),
				nodes: ({ network, pool, program, rivetkitVersion, environment }) => {
					if (isImageProgram(program)) {
						return Effect.die(new Error("The Instance program is a JavaScript program: the Docker pool has no image program to run."));
					}
					return Docker.Image(`${id}NodeImage`, {
						build: { context: NODE_IMAGE_CONTEXT, args: { RIVETKIT_VERSION: rivetkitVersion, PI_ENV_VERSION: piEnvVersion() } },
					}).pipe(
						Effect.flatMap((image) =>
							Docker.Service(`${id}Nodes`, {
								...program,
								image: image.imageRef,
								replicas: options.replicas,
								networks: [{ name: network.name }],
								volumes: [{ hostPath: socket, containerPath: DOCKER_SOCKET_TARGET }],
								env: pool.env,
								environment,
							}),
						),
						Effect.asVoid,
					);
				},
			}),
		),
	).pipe(Layer.orDie);
}
