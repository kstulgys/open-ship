// A failure at each step of create, on the in-memory Sandbox driver: the Sandbox backend throws the error of the step,
// leaves no Sandbox, and the next create succeeds. A failure to read the network when a Sandbox opens keeps the Sandbox.
import { afterEach, beforeEach, expect, it } from "vitest";
import { sandboxLifecycle } from "../src/sandbox/lifecycle.ts";
import { INJECTED_FAILURE, type InMemoryCall, InMemorySandboxes } from "./harness/in-memory-sandboxes.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { environment } from "./sandbox-drivers/driver-case.ts";

let platform: InMemorySandboxes;
let forge: FakeForge;
beforeEach(async () => {
	platform = await InMemorySandboxes.create();
	forge = new FakeForge();
});
afterEach(async () => {
	await forge.dispose();
	await platform.dispose();
});

const command = (name: string, ...args: string[]) => (call: InMemoryCall) =>
	call.op === "exec" && call.argv[0] === name && args.every((arg, i) => call.argv[i + 1] === arg);
const write = (end: string) => (call: InMemoryCall) => call.op === "writeFile" && call.path.endsWith(end);

it.each<[string, (call: InMemoryCall) => boolean]>([
	["start", (call) => call.op === "start"],
	["the network read-back", (call) => call.op === "network"],
	["the layout", (call) => call.op === "layout"],
	["the folders", command("mkdir")],
	["the machine of the Sandbox", command("uname")],
	["the daemon copy", write("/pi-env")],
	["the daemon mode", command("chmod")],
	["the bundle copy", write("/open-ship-import.bundle")],
	["the git fetch of the checkout", command("git", "fetch")],
	["the git checkout", command("git", "checkout")],
	["the bundle removal", command("rm")],
	["the ready marker", write("/ready")],
])("a failure at %s leaves no Sandbox, and the next create succeeds", async (_step, fails) => {
	const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 1 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
	const spec = {
		id: "steward-crash",
		bundle: await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha),
		branch: pr.headRef,
		sha: pr.headSha,
		environment: environment({ network: "off" }),
	};
	platform.failWhen = fails;

	await expect(sandboxLifecycle(platform.driver()).create(spec)).rejects.toThrow(INJECTED_FAILURE);
	expect(platform.live()).toEqual([]);

	platform.failWhen = undefined;
	const sandbox = await sandboxLifecycle(platform.driver()).create(spec);
	expect(await sandbox.head()).toBe(pr.headSha);
	expect(platform.live()).toEqual(["steward-crash"]);
});

it("throws a failure to read the network when a Sandbox opens, and keeps the Sandbox", async () => {
	const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 1 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
	const off = environment({ network: "off" });
	await sandboxLifecycle(platform.driver()).create({
		id: "steward-read",
		bundle: await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha),
		branch: pr.headRef,
		sha: pr.headSha,
		environment: off,
	});
	platform.failWhen = (call) => call.op === "network";

	await expect(sandboxLifecycle(platform.driver()).open("steward-read", off)).rejects.toThrow(INJECTED_FAILURE);
	expect(platform.live()).toEqual(["steward-read"]);

	platform.failWhen = undefined;
	expect(await (await sandboxLifecycle(platform.driver()).open("steward-read", off))?.head()).toBe(pr.headSha);
});
