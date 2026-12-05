// The Instance stack on Fly.io: one Fly App with one Machine that runs the release image, and one Fly volume on the data
// folder, at https://<app>.fly.dev. Each secret is a secret of the App, out of the Machine config. OPEN_SHIP_REGION is
// the region (iad when it is not set).
import * as Fly from "@alchemy.run/fly";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { DATA_DIR, instance, plainOf, releaseImage, secretsOf, currentStageIsProtected } from "./instance.ts";

/** The size of the Fly volume of the data folder, in GB. The Operator can grow it later; Fly cannot shrink a volume. */
const VOLUME_GB = 1;

export const flyHost = Effect.gen(function* () {
	const { environment, port } = yield* instance;
	const region = yield* Config.String("OPEN_SHIP_REGION").pipe(Config.withDefault("iad"));
	const image = yield* releaseImage;
	// The Machine holds the volume, and a delete of the App deletes its volumes too. So a protected stage protects both.
	const keep = RemovalPolicy.protect(currentStageIsProtected);
	const app = yield* Fly.App("InstanceApp", {}).pipe(keep);
	yield* Fly.IpAssignment("InstanceIpv4", { app, type: "shared_v4" });
	yield* Fly.IpAssignment("InstanceIpv6", { app, type: "v6" });
	const versions: Array<Output.Output<number | undefined>> = [];
	for (const [name, value] of Object.entries(secretsOf(environment))) {
		const secret = yield* Fly.Secret(`Secret_${name}`, { app, name, value });
		versions.push(secret.version);
	}
	const machine = yield* Fly.Machine("InstanceServer", {
		app,
		image,
		region,
		// One Machine: the SQLite storage of pi-durable allows one writer.
		count: 1,
		env: plainOf(environment),
		mounts: [{ path: DATA_DIR, sizeGb: VOLUME_GB }],
		services: [
			{
				protocol: "tcp",
				internalPort: port,
				ports: [
					{ port: 80, handlers: ["http"], forceHttps: true },
					{ port: 443, handlers: ["tls", "http"] },
				],
				// A Run goes on in the background after the webhook that started it, so the Machine never stops.
				autostop: "off",
				autostart: false,
				minMachinesRunning: 1,
			},
		],
		restart: { policy: "always" },
		// The Machine starts after each secret is set, and restarts when one changes.
		...(versions.length === 0
			? {}
			: { minSecretsVersion: Output.all(...versions).pipe(Output.map((all) => Math.max(0, ...all.filter((v) => v !== undefined)))) }),
	}).pipe(keep);
	return { host: "fly" as const, url: app.url, machine: machine.name };
}).pipe(Effect.orDie);
