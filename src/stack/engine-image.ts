/**
 * The image of the Rivet engine on each host that runs one (Docker, Fly, Hetzner). Its version must be the version of
 * rivetkit in package.json, which the nodes run: an engine of another version answers each node with HTTP 500, and no
 * node connects. The Alchemy default (rivetdev/engine:3.1.1) is older than rivetkit 3.1.2. Change both together.
 *
 * It has a module of its own, so a stack that runs its own control plane (Open Ship Cloud) reads it with no host code.
 */
export const ENGINE_IMAGE = "rivetdev/engine:3.1.2";
