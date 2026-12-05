// The Instance stack on Docker: the image built from the repo's Dockerfile, one container, and one named volume on the
// data folder. OPEN_SHIP_PORT is the port that the container publishes on the machine (3000 when it is not set).
import { stat } from "node:fs/promises";
import * as Docker from "@alchemy.run/docker";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { DATA_DIR, instance, REPO, currentStageIsProtected } from "./instance.ts";

/** The socket of the Docker daemon, on the machine and in the container. */
const DOCKER_SOCKET = "/var/run/docker.sock";

/**
 * The group that owns the Docker socket: OPEN_SHIP_DOCKER_GID, or else the group of the socket on the computer of the
 * deploy. The `bun` user of the image needs this group to use the socket.
 */
const dockerSocketGroup = Effect.gen(function* () {
	const set = yield* Config.String("OPEN_SHIP_DOCKER_GID").pipe(Config.option);
	if (Option.isSome(set)) return set.value;
	return yield* Effect.tryPromise({
		try: async () => String((await stat(DOCKER_SOCKET)).gid),
		catch: (cause) => new Error(`The docker host reads the group of ${DOCKER_SOCKET}. Set OPEN_SHIP_DOCKER_GID to its group ID. ${String(cause)}`),
	});
});

export const dockerHost = Effect.gen(function* () {
	const { environment, port } = yield* instance;
	const published = yield* Config.Int("OPEN_SHIP_PORT").pipe(Config.withDefault(3000));
	const socketGroup = yield* dockerSocketGroup;
	// With no provenance attestation, a build of the same files gives the same image id, so a deploy with no change
	// leaves the container as it is.
	const image = yield* Docker.Image("InstanceImage", { build: { context: REPO, options: ["--provenance=false"] } });
	const data = yield* Docker.Volume("InstanceData", {}).pipe(RemovalPolicy.protect(currentStageIsProtected));
	const server = yield* Docker.Container("InstanceServer", {
		image: { imageRef: image.imageRef, imageId: image.imageId },
		ports: [{ external: published, internal: port }],
		volumes: [
			{ hostPath: data.name, containerPath: DATA_DIR },
			// The docker Sandbox backend starts one container for each round of a Steward session through the Docker daemon.
			// RISK: the Docker socket gives root on the host to anything that can write to it. Only the Instance process
			// uses it; model commands run inside the Sandbox containers and never see it.
			{ hostPath: DOCKER_SOCKET, containerPath: DOCKER_SOCKET },
		],
		groupAdd: [socketGroup],
		environment,
		restart: "unless-stopped",
		start: true,
	});
	return { host: "docker" as const, url: `http://127.0.0.1:${published}`, container: server.name, volume: data.name };
}).pipe(Effect.orDie);
