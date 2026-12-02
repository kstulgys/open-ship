// The docker backend: the image of each Sandbox environment, the Docker size keys and a Docker daemon on another
// host. The TLS and SSH cases of a remote Docker host are in test/remote-docker-host.test.ts.
import type { SettingsCase } from "./settings-case.ts";

const HOST = "unix:///nonexistent/open-ship-docker.sock";
const DAEMON = "the Docker daemon settings of the Instance";

export const settingsCase: SettingsCase = {
	backend: "docker",
	keys: { docker_host: HOST },
	env: {},
	backendLine: `Sandbox backend docker on ${HOST}`,
	sizeLine: "Repo config key steward.sandbox_size: only the remote backend reads it; on the docker backend it has no effect",
	startsFrom: { shows: "image node:22-bookworm", custom: { key: "image", value: "acme/ci:2", shows: "image acme/ci:2" } },
	unreadStartsFrom: [
		{ key: "template", message: "applies only to the e2b backend; on the docker backend a Sandbox environment names an image" },
	],
	missing: [
		{
			keys: { docker_host: "tcp://docker.example.com:2376" },
			message: "sandbox.docker_cert_dir: is required with a tcp:// docker_host; the Instance reaches a remote Docker daemon only over TLS",
		},
	],
	ownedKeys: {
		memory: "4g",
		cpus: 2,
		docker_host: "ssh://deploy@docker.example.com",
		docker_cert_dir: "/data/docker-certs",
		docker_ssh_key_file: "/data/docker-key",
	},
	sizedBy: undefined,
	secrets: ["DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_CONTEXT", "DOCKER_CONFIG"].map((name) => ({ name, what: DAEMON })),
	warnings: [],
};
