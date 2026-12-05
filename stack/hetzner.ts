// The Instance stack on Hetzner Cloud: one server, one volume on the data folder, and the release image, run by Docker,
// at https://<domain>. Caddy on the server gets the certificate. The domain is OPEN_SHIP_DOMAIN, or the address of the
// server under sslip.io. Cloud-init installs Docker; a deploy sends the image and the environment over SSH (see
// hetzner-container.ts). OPEN_SHIP_REGION is the location (nbg1 when it is not set).
import * as Hetzner from "@alchemy.run/hetzner";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HostedContainer, INSTALL_DOCKER, sslipDomain } from "./hetzner-container.ts";
import { domain, region } from "./host.ts";
import { instance, releaseImage, currentStageIsProtected } from "./instance.ts";

/** The size of the volume of the data folder, in GB: the smallest that Hetzner makes. */
const VOLUME_GB = 10;

/** Cloud-init of the server: install Docker. It holds no secret. */
export const USER_DATA = `#!/bin/bash
set -eu
${INSTALL_DOCKER}
`;

export const hetznerHost = Effect.gen(function* () {
	const { environment, port } = yield* instance;
	const location = yield* region("nbg1");
	const ownDomain = yield* domain;
	const image = yield* releaseImage;
	const server = yield* Hetzner.Server("InstanceServer", { serverType: "cx23", image: "ubuntu-24.04", location, userData: USER_DATA });
	const volume = yield* Hetzner.Volume("InstanceData", { size: VOLUME_GB, format: "ext4", server }).pipe(RemovalPolicy.protect(currentStageIsProtected));
	const ipv4 = server.ipv4.pipe(Output.map((ip) => ip ?? ""));
	const container = yield* HostedContainer("InstanceProcess", {
		host: ipv4,
		privateKey: server.privateKey.pipe(Output.map((key) => key ?? Redacted.make(""))),
		device: volume.linuxDevice,
		image,
		port,
		domain: ownDomain ?? ipv4.pipe(Output.map(sslipDomain)),
		environment,
	});
	return { host: "hetzner" as const, url: container.url };
}).pipe(Effect.orDie);
