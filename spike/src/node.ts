// A node of the Rivet pool, started by hand: what a pool's node image runs.
import "./runtime-flag.ts";
import sessions from "./sessions.ts";
// The bootstrap a pool's node image runs. Its package does not export it, so the spike imports the file.
import { bootstrap } from "../node_modules/@alchemy.run/rivet/src/internal/Bootstrap.ts";

console.log(`node start ${Date.now()}`);
await bootstrap([sessions]);
