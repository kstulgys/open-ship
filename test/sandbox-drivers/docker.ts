// The docker driver on the fake docker CLI (test/harness/fake-docker.ts): each container is a folder on the test host.
import { createSandboxBackend } from "../../src/sandbox/sandbox.ts";
import { FakeDocker } from "../harness/fake-docker.ts";
import { type DriverCase, sandboxSettings } from "./driver-case.ts";

export const driverCase: DriverCase = {
	name: "docker",
	enforcesNetwork: true,
	async setup() {
		const docker = await FakeDocker.create();
		return {
			backend: () => docker.onPath(() => createSandboxBackend(sandboxSettings("docker"), docker.dataDir)),
			live: () => docker.live(),
			addHalfMade: (id) => docker.addHalfMade(id),
			reportNetworkOn: () => docker.reportNetwork("bridge"),
			dispose: () => docker.dispose(),
		};
	},
};
