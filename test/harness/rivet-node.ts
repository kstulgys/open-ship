// A node of the local Rivet pool: what the node image of a pool runs, with the Instance program of
// src/program/rivet-program.ts and the Instance config at OPEN_SHIP_CONFIG. With RECEIPT_WINDOW (such as "20 seconds"),
// the node keeps each command receipt for that long, so a test sees the receipt window end.
import "../../src/program/runtime-phase.ts";
import program, { selfHostedProgram } from "../../src/program/rivet-program.ts";

// The bootstrap that the node image of a pool runs. Its package does not export it, so the test imports the file, by a
// path that the type check does not follow into the sources of the package.
const BOOTSTRAP: string = "../../node_modules/@alchemy.run/rivet/src/internal/Bootstrap.ts";
const { bootstrap } = (await import(BOOTSTRAP)) as { bootstrap: (entrypoints: ReadonlyArray<unknown>) => Promise<void> };
const env = globalThis.process.env;
const receipts = env.RECEIPT_WINDOW;
await bootstrap([
	receipts === undefined
		? program
		: selfHostedProgram({ configPath: env.OPEN_SHIP_CONFIG ?? "open-ship.yml", env, log: (message, error) => console.log(message, ...(error === undefined ? [] : [error])), receipts: receipts as `${number} seconds` }),
]);
