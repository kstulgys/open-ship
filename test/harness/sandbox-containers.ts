// The Steward Sandbox containers that a test makes on the local Docker daemon. A Steward round destroys its Sandbox
// after its last comment, so a test that stops the Instance at that comment stops the Run before the destroy. A stopped
// Run resumes at the next boot of the Instance, and a test Instance does not boot again, so the container would stay.
// A test with a real Docker Sandbox waits with `gone()` until the round removed its container, and removes in
// afterEach what a failed test left.
import { spawnSync } from "node:child_process";

/** The local Docker daemon, also while a test points DOCKER_HOST of the Instance at another one. */
function localDocker(args: readonly string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "DOCKER_HOST" && key !== "DOCKER_CONTEXT"));
	return spawnSync("docker", args, { encoding: "utf8", env }).stdout ?? "";
}

/** The names of the Steward Sandbox containers on the local Docker daemon, running or not. */
function stewardContainers(): string[] {
	return localDocker(["ps", "-a", "--filter", "name=^open-ship-steward-", "--format", "{{.Names}}"]).split("\n").filter(Boolean);
}

export class SandboxContainers {
	readonly #before: ReadonlySet<string>;

	private constructor(before: ReadonlySet<string>) {
		this.#before = before;
	}

	/** Start to watch: the Steward containers on the daemon now are not ones of the test. */
	static watch(): SandboxContainers {
		return new SandboxContainers(new Set(stewardContainers()));
	}

	/** The Steward containers that the test made and that are still on the daemon. */
	left(): string[] {
		return stewardContainers().filter((name) => !this.#before.has(name));
	}

	/** Wait until the test has no Steward container left, at most `ms`; resolve what is left then. */
	async gone(ms = 30_000): Promise<string[]> {
		const end = Date.now() + ms;
		let left = this.left();
		while (left.length > 0 && Date.now() < end) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			left = this.left();
		}
		return left;
	}

	/** Remove the Steward containers that the test left. */
	removeLeft(): void {
		const left = this.left();
		if (left.length > 0) localDocker(["rm", "-f", ...left]);
	}
}
