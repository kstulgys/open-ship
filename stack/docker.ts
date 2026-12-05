// The Instance stack on Docker: the image built from the repo's Dockerfile, one container, and one named volume on the
// data folder. OPEN_SHIP_PORT is the port that the container publishes on the machine (3000 when it is not set).
import * as Docker from "@alchemy.run/docker";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { DATA_DIR, instance, REPO, currentStageIsProtected } from "./instance.ts";

export const dockerHost = Effect.gen(function* () {
	const { environment, port } = yield* instance;
	const published = yield* Config.Int("OPEN_SHIP_PORT").pipe(Config.withDefault(3000));
	// With no provenance attestation, a build of the same files gives the same image id, so a deploy with no change
	// leaves the container as it is.
	const image = yield* Docker.Image("InstanceImage", { build: { context: REPO, options: ["--provenance=false"] } });
	const data = yield* Docker.Volume("InstanceData", {}).pipe(RemovalPolicy.protect(currentStageIsProtected));
	const server = yield* Docker.Container("InstanceServer", {
		image: { imageRef: image.imageRef, imageId: image.imageId },
		ports: [{ external: published, internal: port }],
		volumes: [{ hostPath: data.name, containerPath: DATA_DIR }],
		environment,
		restart: "unless-stopped",
		start: true,
	});
	return { host: "docker" as const, url: `http://127.0.0.1:${published}`, container: server.name, volume: data.name };
}).pipe(Effect.orDie);
