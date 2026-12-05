// The Instance stack on Hetzner Cloud: one server, one volume on the data folder, and the release image, run by Docker,
// at http://<address>:<port>. Cloud-init installs Docker; a deploy sends the image and the environment over SSH (see
// hetzner-container.ts). OPEN_SHIP_REGION is the location (nbg1 when it is not set), OPEN_SHIP_PORT the port (3000).
import * as Hetzner from "@alchemy.run/hetzner";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HostedContainer } from "./hetzner-container.ts";
import { instance, releaseImage, currentStageIsProtected } from "./instance.ts";

/** The size of the volume of the data folder, in GB: the smallest that Hetzner makes. */
const VOLUME_GB = 10;

/** Cloud-init of the server: install Docker. It holds no secret. */
export const USER_DATA = `#!/bin/bash
set -eu
for attempt in 1 2 3 4 5; do
  apt-get -o DPkg::Lock::Timeout=300 update && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y docker.io && break
  sleep 5
done
systemctl enable --now docker
`;

export const hetznerHost = Effect.gen(function* () {
	const { environment, port } = yield* instance;
	const location = yield* Config.String("OPEN_SHIP_REGION").pipe(Config.withDefault("nbg1"));
	const published = yield* Config.Int("OPEN_SHIP_PORT").pipe(Config.withDefault(3000));
	const image = yield* releaseImage;
	const server = yield* Hetzner.Server("InstanceServerHost", { serverType: "cx23", image: "ubuntu-24.04", location, userData: USER_DATA });
	const volume = yield* Hetzner.Volume("InstanceData", { size: VOLUME_GB, format: "ext4", server }).pipe(RemovalPolicy.protect(currentStageIsProtected));
	const process = yield* HostedContainer("InstanceServer", {
		host: server.ipv4.pipe(Output.map((ip) => ip ?? "")),
		privateKey: server.privateKey.pipe(Output.map((key) => key ?? Redacted.make(""))),
		device: volume.linuxDevice,
		image,
		port: published,
		internalPort: port,
		environment,
	});
	return { host: "hetzner" as const, url: process.url };
}).pipe(Effect.orDie);
