// A node of the local Rivet pool that hosts the saga spike (ticket 19), as harness/rivet-node.ts hosts the Instance program.
import "../../src/program/runtime-phase.ts";
import program from "./saga-spike-rivet.ts";

// The bootstrap that the node image of a pool runs. Its package does not export it, so the test imports the file, by a
// path that the type check does not follow into the sources of the package.
const BOOTSTRAP: string = "../../node_modules/@alchemy.run/rivet/src/internal/Bootstrap.ts";
const { bootstrap } = (await import(BOOTSTRAP)) as { bootstrap: (entrypoints: ReadonlyArray<unknown>) => Promise<void> };
await bootstrap([program]);
