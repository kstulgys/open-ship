// The helper that RivetDocker.SwarmPool builds its pool with. Alchemy does not export it, so this file imports it by
// path, and pool-host.d.ts gives its types from the built package: the type check then leaves the Alchemy source out.
// Check both files again when Alchemy changes.
export { isImageProgram, makePoolLayer } from "../../node_modules/@alchemy.run/rivet/src/internal/PoolHost.ts";
