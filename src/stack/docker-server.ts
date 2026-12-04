// The HTTP server of an Instance stack on Docker: one swarm service beside the control plane, on its network, with the
// data volume at /data. OPEN_SHIP_PORT is the port that it publishes on the machine (3000 when it is not set).
import * as Docker from "@alchemy.run/docker";
import * as Rivet from "@alchemy.run/rivet";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { InstanceControlPlane, stageIsProtected } from "./instance-pool.ts";
import { DATA_DIR, instanceEnvironment, SERVER_PORT, serverProgram } from "./server.ts";

export default class DockerServer extends Docker.Service<DockerServer>()(
	"InstanceServer",
	Effect.gen(function* () {
		const controlPlane = yield* Rivet.Cluster;
		const port = yield* Config.Int("OPEN_SHIP_PORT").pipe(Config.withDefault(3000));
		const data = yield* Docker.Volume("InstanceData", {}).pipe(RemovalPolicy.protect(stageIsProtected));
		return {
			main: import.meta.url,
			runtime: "bun1.4" as const,
			port: SERVER_PORT,
			ports: [{ external: port, internal: SERVER_PORT }],
			networks: controlPlane.network?.kind === "docker" ? [{ name: controlPlane.network.name }] : [],
			volumes: [{ hostPath: data.name, containerPath: DATA_DIR }],
			environment: yield* instanceEnvironment,
			replicas: 1,
		};
	}).pipe(Effect.provide(InstanceControlPlane), Effect.orDie),
	serverProgram,
) {}
