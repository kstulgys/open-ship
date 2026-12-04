// The Review on the Instance program, hosted on a local Rivet engine: the pull request aggregate, its policy and the
// agent sessions are Durable Objects of one class, `OpenShip`, and the sessions keep their conversations in
// `RivetStorage`. A node of the pool (rivet-node.ts) and the HTTP server (rivet-server.ts) both build this Layer: the node
// hosts the objects, and the server reaches them through the gateway of the engine.
//
// Environment: OPEN_SHIP_TEST_CONFIG, the path of the Instance config, and the environment variables that it names.
import "./rivet-runtime.ts";
import { join } from "node:path";
import * as DomainRivet from "@alchemy.run/domain/Rivet";
import * as Rivet from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createGitHubForge } from "../../src/forge/github.ts";
import { selfHostConfigSource } from "../../src/program/config-source.ts";
import { ControlPlane } from "../../src/program/control-plane.ts";
import { ProgramOptions, reviewProgram } from "../../src/program/review-program.ts";
import { RivetStorage } from "../../src/program/rivet-storage.ts";

const log = (message: string, error?: unknown) => console.log(message, ...(error === undefined ? [] : [error]));

// The engine and its pool run already: deploying to the pool does nothing.
const Pool = Layer.succeed(PoolHost, {
	deployExternal: () => Effect.void,
	deployCrate: () => Effect.void,
	deployDockerfile: () => Effect.void,
} as never);

const Objects = Rivet.layerObjectHost("OpenShip", { main: import.meta.url, pool: Pool });

const Options = Layer.succeed(ProgramOptions, {
	forge: (_instance, config) =>
		createGitHubForge(config.github, { gitDir: join(config.dataDir, "forge-git"), tempDir: join(config.dataDir, "tmp"), log }),
	log,
});

const Config = selfHostConfigSource({ configPath: process.env.OPEN_SHIP_TEST_CONFIG ?? "", env: process.env, log });

const Answers = Layer.succeed(ControlPlane, { answers: Effect.succeed(true) });

export default reviewProgram(RivetStorage).pipe(
	Layer.provideMerge(Layer.mergeAll(Config, Options, Answers)),
	Layer.provide(DomainRivet.layerDurableObjects().pipe(Layer.provideMerge(Objects))),
);
