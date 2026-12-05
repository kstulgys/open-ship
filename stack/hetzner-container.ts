// The process of an Instance on a Hetzner server: the release image, run by Docker under systemd, with the volume of the
// data folder mounted at /data. A deploy sends the image name and the environment over SSH, with the deploy key of the
// server. The secrets go into a file that only root on the server can read. The user data of the server holds no
// secret: every process on the server can read it from the metadata service.
import { openSshClient } from "@alchemy.run/hetzner/Ssh";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { containerEnvFile } from "alchemy/Util/envFile";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { DATA_DIR, type Instance } from "./instance.ts";

export interface HostedContainerProps {
	/** The public IPv4 address of the server. */
	host: string;
	/** The deploy key of the server, for SSH as root. */
	privateKey: Redacted.Redacted<string>;
	/** The linux device of the volume of the data folder. */
	device: string;
	/** The image to run. */
	image: string;
	/** The port of the process on the server. */
	port: number;
	/** The port that the process listens on in its container. */
	internalPort: number;
	/** The environment of the process. Each `Redacted` value stays encrypted in the stack state. */
	environment: Instance["environment"];
}

export type HostedContainer = Resource<
	"OpenShip.HostedContainer",
	HostedContainerProps,
	{
		/** The address of the Instance: `http://<host>:<port>`. */
		url: string;
		/** The image that runs. */
		image: string;
	}
>;

export const HostedContainer = Resource<HostedContainer>("OpenShip.HostedContainer");

/** The systemd unit and the container of the process. */
const UNIT = "open-ship";
/** Where the volume of the data folder is mounted on the server. */
const MOUNT = "/mnt/open-ship-data";
const ENV_FILE = "/etc/open-ship/env";

/** The uid of the `bun` user of the image, which owns the data folder. */
const IMAGE_UID = 1000;

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** The commands that install Docker from Ubuntu's package, with a retry while apt is busy or a mirror fails. */
export const INSTALL_DOCKER = `for attempt in 1 2 3 4 5; do
  apt-get -o DPkg::Lock::Timeout=300 update && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y docker.io && break
  sleep 5
done
systemctl enable --now docker`;

/** The commands that prepare the server: Docker (cloud-init installs it; this waits for it), the volume, the env file. */
export function prepareScript(device: string): string {
	return [
		"set -euo pipefail",
		"export HOME=/root",
		"if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >/dev/null 2>&1 || true; fi",
		"if ! command -v docker >/dev/null 2>&1; then",
		INSTALL_DOCKER,
		"fi",
		"systemctl enable --now docker",
		`mkdir -p ${MOUNT}`,
		`if ! mountpoint -q ${MOUNT}; then`,
		`  for attempt in $(seq 1 30); do [ -b ${quote(device)} ] && break; sleep 2; done`,
		// The volume is made with ext4. mkfs runs only on a device with no file system, so it never erases data.
		`  blkid ${quote(device)} >/dev/null 2>&1 || mkfs.ext4 -q ${quote(device)}`,
		`  mount ${quote(device)} ${MOUNT}`,
		`  grep -qF ${quote(device)} /etc/fstab || echo ${quote(`${device} ${MOUNT} ext4 discard,nofail,defaults 0 0`)} >> /etc/fstab`,
		"fi",
		`chown ${IMAGE_UID}:${IMAGE_UID} ${MOUNT}`,
		"mkdir -p /etc/open-ship",
		// scp keeps the mode of the file that it overwrites.
		`touch ${ENV_FILE} && chmod 600 ${ENV_FILE}`,
	].join("\n");
}

/** The systemd unit that runs the image with the env file and the volume. */
export function unitFile(props: Pick<HostedContainerProps, "image" | "port" | "internalPort">): string {
	return `[Unit]
Description=Open Ship
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
ExecStartPre=-/usr/bin/docker rm -f ${UNIT}
ExecStart=/usr/bin/docker run --rm --name ${UNIT} -p ${props.port}:${props.internalPort} -v ${MOUNT}:${DATA_DIR} $ALCHEMY_DOCKER_ENV ${props.image}
ExecStop=/usr/bin/docker stop ${UNIT}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

export const HostedContainerProvider = () =>
	Provider.effect(
		HostedContainer,
		Effect.succeed({
			reconcile: Effect.fn(function* ({ news }) {
				const env = yield* containerEnvFile(news.environment);
				const ssh = yield* openSshClient({ host: news.host, privateKey: Redacted.value(news.privateKey) });
				yield* Effect.ensuring(
					Effect.gen(function* () {
						// A new server answers SSH some time after Hetzner reports it as running.
						yield* ssh.exec("true").pipe(Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 60 }));
						yield* ssh.exec(prepareScript(news.device));
						yield* ssh.scp(new TextEncoder().encode(env), ENV_FILE);
						yield* ssh.scp(new TextEncoder().encode(unitFile(news)), `/etc/systemd/system/${UNIT}.service`);
						yield* ssh.exec(
							[
								"set -euo pipefail",
								`docker pull -q ${quote(news.image)}`,
								"systemctl daemon-reload",
								`systemctl enable ${UNIT}.service`,
								`systemctl restart ${UNIT}.service`,
								"for attempt in $(seq 1 60); do",
								`  curl -sf -o /dev/null http://127.0.0.1:${news.port}/healthz && exit 0`,
								"  sleep 2",
								"done",
								`echo "Open Ship did not answer /healthz" >&2`,
								`journalctl -u ${UNIT}.service -n 80 --no-pager >&2 || true`,
								"exit 1",
							].join("\n"),
						);
					}),
					ssh.close,
				);
				return { url: `http://${news.host}:${news.port}`, image: news.image };
			}),
			delete: Effect.fn(function* ({ olds }) {
				const ssh = yield* openSshClient({ host: olds.host, privateKey: Redacted.value(olds.privateKey) });
				yield* Effect.ensuring(
					ssh
						.exec(
							[
								`systemctl disable --now ${UNIT}.service || true`,
								`docker rm -f ${UNIT} >/dev/null 2>&1 || true`,
								`rm -f /etc/systemd/system/${UNIT}.service`,
								"rm -rf /etc/open-ship",
								"systemctl daemon-reload || true",
							].join("\n"),
						)
						.pipe(Effect.ignore),
					ssh.close,
				);
			}),
		}),
	);
