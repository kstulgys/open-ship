// A fake `docker` CLI for Instance stack tests on a machine with no Docker. Alchemy's Docker provider runs the CLI that
// DOCKER_BIN names, so a test points DOCKER_BIN at test/stack/fake-docker. The fake keeps volumes, networks, images and
// swarm services as JSON in FAKE_DOCKER_STATE, and runs each service task as a process on this machine: the Rivet engine
// as the rivet-engine binary from @rivetkit/engine-cli, and an image that the fake built as the ENTRYPOINT of its
// Dockerfile, with Bun, in the build context. The overlay network becomes localhost: an address of `rivet-engine` in
// the environment of a task becomes 127.0.0.1, a published port becomes the port of the task, and a path under a
// volume's mount target becomes the same path under the volume's folder. A test on a machine with Docker runs the real
// containers instead (test/stack/smoke.sh).
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { getEnginePath } from "@rivetkit/engine-cli";

interface Volume { Name: string; Driver: string; Labels: Record<string, string>; Mountpoint: string; Options: Record<string, string>; Scope: string; CreatedAt: string }
interface Network { Name: string; Id: string; Created: string; Scope: string; Driver: string; Attachable: boolean; Internal: boolean; EnableIPv6: boolean; Labels: Record<string, string>; Options: Record<string, string> }
interface Image { Id: string; RepoTags: string[]; Created: string; context: string; dockerfile: string }
interface Service {
	ID: string;
	CreatedAt: string;
	UpdatedAt: string;
	Spec: {
		Name: string;
		Labels: Record<string, string>;
		TaskTemplate: { ContainerSpec: { Image: string; Env: string[]; Mounts: Array<{ Type: string; Source: string; Target: string }>; Args: string[] }; Networks: Array<{ Target: string; Aliases: string[] }> };
		Mode: { Replicated: { Replicas: number } };
		EndpointSpec: { Mode: "vip" | "dnsrr"; Ports: Array<{ PublishedPort?: number; TargetPort: number; Protocol: string; PublishMode: string }> };
	};
	Endpoint: { Ports: Array<{ PublishedPort?: number; TargetPort: number; Protocol: string; PublishMode: string }> };
	pids: number[];
}
interface State { volumes: Volume[]; networks: Network[]; images: Image[]; services: Service[] }

const folder = process.env.FAKE_DOCKER_STATE;
if (!folder) fail("FAKE_DOCKER_STATE is not set");
mkdirSync(folder, { recursive: true });
const stateFile = join(folder, "state.json");
// Alchemy runs several docker commands at once: each fake holds a lock while it reads and writes the state.
const lock = join(folder, "lock");
for (let tries = 0; ; tries++) {
	try {
		mkdirSync(lock);
		break;
	} catch {
		if (tries > 6000) fail("fake docker: the state lock is held for more than 60 s");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	}
}
process.on("exit", () => rmSync(lock, { recursive: true, force: true }));
const load = (): State => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { volumes: [], networks: [], images: [], services: [] });
const save = (state: State) => writeFileSync(stateFile, JSON.stringify(state, null, 2));
const now = () => new Date().toISOString();
const id = () => randomBytes(12).toString("hex");

function fail(message: string, code = 1): never {
	process.stderr.write(`${message}\n`);
	process.exit(code);
}
function out(value: unknown) {
	process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value)}\n`);
	process.exit(0);
}

/** Flags that take no value. */
const SWITCHES = new Set(["--internal", "--attachable", "--ipv6", "--no-healthcheck", "--read-only", "--force", "-f", "--load", "--push", "--quiet", "-q", "--no-resolve-image", "--detach"]);
/** Split `args` into repeated flags and positional arguments. */
function parse(args: string[]): { flags: Map<string, string[]>; positional: string[] } {
	const flags = new Map<string, string[]>();
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!arg.startsWith("-")) {
			positional.push(arg);
			continue;
		}
		const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
		const value = inline ?? (SWITCHES.has(name) ? "true" : args[++i]!);
		flags.set(name, [...(flags.get(name) ?? []), value]);
	}
	return { flags, positional };
}
const pairs = (values: string[] | undefined): Record<string, string> =>
	Object.fromEntries((values ?? []).map((value) => [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)]));
const fields = (value: string): Record<string, string> => pairs(value.split(","));

function hashFolder(path: string): string {
	const hash = createHash("sha256");
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const file = join(dir, name);
			if (statSync(file).isDirectory()) walk(file);
			else hash.update(name).update(readFileSync(file));
		}
	};
	walk(path);
	return hash.digest("hex");
}

function publishOf(value: string) {
	const f = fields(value);
	return { ...(f.published ? { PublishedPort: Number(f.published) } : {}), TargetPort: Number(f.target), Protocol: f.protocol ?? "tcp", PublishMode: f.mode ?? "ingress" };
}
function mountOf(value: string) {
	const f = fields(value);
	return { Type: f.type ?? "volume", Source: f.source ?? "", Target: f.target ?? "" };
}
function networkOf(value: string) {
	const f = value.split(",");
	const name = f.find((part) => part.startsWith("name="))?.slice(5) ?? value;
	return { Target: name, Aliases: f.filter((part) => part.startsWith("alias=")).map((part) => part.slice(6)) };
}

const isEngine = (image: string) => image.startsWith("rivetdev/engine");
/** The engine image of the rivet-engine binary that the fake runs. The nodes run rivetkit of the same version. */
const engineImage = `rivetdev/engine:${createRequire(import.meta.url)("@rivetkit/engine-cli/package.json").version}`;

/** The ENV lines and the ENTRYPOINT of a Dockerfile that the fake built. */
function readDockerfile(path: string): { env: Record<string, string>; entrypoint: string[] } {
	const env: Record<string, string> = {};
	let entrypoint: string[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const [instruction, ...words] = line.trim().split(/\s+/);
		if (instruction === "ENV") for (const word of words) env[word.slice(0, word.indexOf("="))] = word.slice(word.indexOf("=") + 1);
		if (instruction === "ENTRYPOINT" || instruction === "CMD") entrypoint = JSON.parse(line.trim().slice(instruction.length));
	}
	return { env, entrypoint };
}

/** Start the tasks of `service` as processes on this machine. */
function startTasks(state: State, service: Service) {
	const spec = service.Spec.TaskTemplate.ContainerSpec;
	const replicas = service.Spec.Mode.Replicated.Replicas;
	const image = state.images.find((i) => i.Id === spec.Image || i.RepoTags.includes(spec.Image) || i.RepoTags.includes(`${spec.Image}:latest`));
	if (!isEngine(spec.Image) && !image) fail(`fake docker: the fake runs only the Rivet engine and images that it built, not ${spec.Image}`, 99);
	// On a real Docker, an engine of another version than rivetkit answers each node with HTTP 500, and no node connects.
	if (isEngine(spec.Image) && spec.Image.split("@")[0] !== engineImage)
		fail(`fake docker: the nodes run rivetkit of ${engineImage}, and an engine of another version (${spec.Image}) refuses them`, 99);
	const dockerfile = image ? readDockerfile(image.dockerfile) : { env: {}, entrypoint: [] };
	// A container sees only its image's and its service's environment. PATH and HOME let Bun run.
	const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", ...dockerfile.env };
	for (const line of spec.Env) env[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1);
	// The engine is `rivet-engine:6420` on the overlay network, and its published port on this machine.
	const engine = state.services.find((s) => s.Spec.TaskTemplate.Networks.some((n) => n.Aliases.includes("rivet-engine")));
	const enginePort = engine?.Endpoint.Ports.find((p) => p.TargetPort === 6420)?.PublishedPort ?? 6420;
	for (const [key, value] of Object.entries(env)) {
		let next = value.replaceAll("http://rivet-engine:6420", `http://127.0.0.1:${enginePort}`);
		for (const mount of spec.Mounts) {
			const volume = state.volumes.find((v) => v.Name === mount.Source);
			if (volume && next.startsWith(mount.Target)) next = volume.Mountpoint + next.slice(mount.Target.length);
		}
		env[key] = next;
	}
	if (env.PORT) env.PORT = String(service.Endpoint.Ports.find((p) => p.TargetPort === Number(env.PORT))?.PublishedPort ?? env.PORT);
	if (isEngine(spec.Image)) {
		// The engine serves its API on the published port, and its peer and metrics ports next to it.
		const port = service.Endpoint.Ports.find((p) => p.TargetPort === 6420)?.PublishedPort ?? 6420;
		Object.assign(env, { RIVET__GUARD__PORT: String(port), RIVET__API_PEER__PORT: String(port + 1), RIVET__METRICS__PORT: String(port + 2) });
	}
	service.pids = [];
	for (let task = 0; task < replicas; task++) {
		const log = openSync(join(folder!, `${service.Spec.Name}.${task}.log`), "a");
		// The program runs with Bun from the build context, where /app of the image is.
		const [program, ...args] = isEngine(spec.Image)
			? [getEnginePath()]
			: [process.execPath, ...dockerfile.entrypoint.slice(1).map((arg) => arg.replace(/^\/app\//, `${image!.context}/`))];
		const child = spawn(program!, args, { env, cwd: image?.context, detached: true, stdio: ["ignore", log, log] });
		child.unref();
		service.pids.push(child.pid!);
	}
}
/** Stop the tasks of `service` with SIGTERM, as Docker does, and wait up to 20 seconds for each to exit. */
function stopTasks(service: Service) {
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (const pid of service.pids) if (alive(pid)) process.kill(pid, "SIGTERM");
	const deadline = Date.now() + 20_000;
	while (service.pids.some(alive) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	for (const pid of service.pids) if (alive(pid)) process.kill(pid, "SIGKILL");
	service.pids = [];
}

const raw = process.argv.slice(2);
appendFileSync(join(folder, "calls.log"), `${JSON.stringify(raw)}\n`);
// `--context <name>` comes first when a resource names a Docker context: the fake has only one engine.
const args = raw[0] === "--context" ? raw.slice(2) : raw;
const [command, sub, ...rest] = args;
const state = load();

if (command === "--version" || command === "version") out("Docker version 27.5.1, build fake");
if (command === "buildx") fail("docker: 'buildx' is not a docker command.");
if (command === "info" && raw.join(" ").includes("LocalNodeState}}")) out("active");
if (command === "info") out({ NodeID: "fake-node", LocalNodeState: "active", ControlAvailable: true, Cluster: { ID: "fake-cluster" }, Managers: 1, Nodes: 1 });
if (command === "context" && sub === "show") out("default");
if (command === "context" && sub === "inspect") out([{ Name: "default", Endpoints: { docker: "unix:///var/run/docker.sock" } }]);
if (command === "swarm" && sub === "init") out("Swarm initialized");

// `<kind> ls -q --filter label=<key>=<value>`: the names of the objects with that label.
if ((command === "service" || command === "volume" || command === "network") && sub === "ls") {
	const { flags } = parse(rest);
	const labels = pairs((flags.get("--filter") ?? []).filter((f) => f.startsWith("label=")).map((f) => f.slice(6)));
	const matches = (own: Record<string, string>) => Object.entries(labels).every(([key, value]) => own[key] === value);
	const names =
		command === "service"
			? state.services.filter((s) => matches(s.Spec.Labels)).map((s) => s.Spec.Name)
			: command === "volume"
				? state.volumes.filter((v) => matches(v.Labels)).map((v) => v.Name)
				: state.networks.filter((n) => matches(n.Labels)).map((n) => n.Name);
	out(names.join("\n"));
}

if (command === "volume") {
	const { flags, positional } = parse(rest);
	const name = flags.get("--name")?.[0] ?? positional[0]!;
	const found = state.volumes.find((v) => v.Name === name);
	if (sub === "create") {
		if (!found) {
			const mountpoint = join(folder, "volumes", name);
			mkdirSync(mountpoint, { recursive: true });
			state.volumes.push({ Name: name, Driver: flags.get("--driver")?.[0] ?? "local", Labels: pairs(flags.get("--label")), Mountpoint: mountpoint, Options: pairs(flags.get("--opt")), Scope: "local", CreatedAt: now() });
			save(state);
		}
		out(name);
	}
	if (sub === "inspect") (found ? out([found]) : fail(`Error response from daemon: get ${name}: no such volume`));
	if (sub === "rm") {
		if (!found) fail(`Error response from daemon: get ${name}: no such volume`);
		state.volumes = state.volumes.filter((v) => v !== found);
		save(state);
		out(name);
	}
}

if (command === "network") {
	const { flags, positional } = parse(rest);
	const name = positional[0]!;
	const found = state.networks.find((n) => n.Name === name || n.Id === name);
	if (sub === "create") {
		if (found) fail(`Error response from daemon: network with name ${name} already exists`);
		const network: Network = { Name: name, Id: id(), Created: now(), Scope: "swarm", Driver: flags.get("--driver")?.[0] ?? "overlay", Attachable: flags.has("--attachable"), Internal: flags.has("--internal"), EnableIPv6: flags.has("--ipv6"), Labels: pairs(flags.get("--label")), Options: pairs(flags.get("--opt")) };
		state.networks.push(network);
		save(state);
		out(network.Id);
	}
	if (sub === "inspect") (found ? out([found]) : fail(`Error response from daemon: network ${name} not found`));
	if (sub === "rm") {
		if (!found) fail(`Error response from daemon: network ${name} not found`);
		state.networks = state.networks.filter((n) => n !== found);
		save(state);
		out(name);
	}
}

if (command === "image") {
	const { flags, positional } = parse(rest);
	if (sub === "build") {
		const context = resolve(positional[0]!);
		const dockerfile = flags.get("--file")?.[0] ?? join(context, "Dockerfile");
		const imageId = `sha256:${hashFolder(context)}`;
		const tags = flags.get("--tag") ?? flags.get("-t") ?? [];
		state.images = state.images.filter((i) => i.Id !== imageId);
		for (const image of state.images) image.RepoTags = image.RepoTags.filter((tag) => !tags.includes(tag));
		state.images.push({ Id: imageId, RepoTags: tags, Created: now(), context, dockerfile });
		save(state);
		out(`Successfully built ${imageId.slice(7, 19)}`);
	}
	const ref = positional[0]!;
	const withTag = ref.includes(":") ? ref : `${ref}:latest`;
	const found = state.images.find((i) => i.Id === ref || i.RepoTags.includes(withTag));
	if (sub === "inspect") (found ? out([{ Id: found.Id, RepoTags: found.RepoTags, RepoDigests: [], Created: found.Created }]) : fail(`Error: No such image: ${ref}`));
	if (sub === "tag") {
		if (!found) fail(`Error response from daemon: No such image: ${ref}`);
		found.RepoTags.push(positional[1]!.includes(":") ? positional[1]! : `${positional[1]}:latest`);
		save(state);
		out("");
	}
	if (sub === "rm") {
		state.images = state.images.filter((i) => !positional.some((r) => i.Id === r || i.RepoTags.includes(r.includes(":") ? r : `${r}:latest`)));
		save(state);
		out("");
	}
	if (sub === "pull") out(ref);
}

if (command === "service") {
	const { flags, positional } = parse(rest);
	if (sub === "create") {
		const [image, ...commandArgs] = positional;
		const name = flags.get("--name")?.[0] ?? id();
		if (state.services.some((s) => s.Spec.Name === name)) fail(`Error response from daemon: rpc error: code = AlreadyExists desc = name conflicts with an existing object: service ${name} already exists`);
		const ports = (flags.get("--publish") ?? []).map(publishOf);
		const service: Service = {
			ID: id(),
			CreatedAt: now(),
			UpdatedAt: now(),
			Spec: {
				Name: name,
				Labels: pairs(flags.get("--label")),
				TaskTemplate: {
					ContainerSpec: { Image: image!, Env: flags.get("--env") ?? [], Mounts: (flags.get("--mount") ?? []).map(mountOf), Args: commandArgs },
					Networks: (flags.get("--network") ?? []).map(networkOf),
				},
				Mode: { Replicated: { Replicas: Number(flags.get("--replicas")?.[0] ?? 1) } },
				EndpointSpec: { Mode: (flags.get("--endpoint-mode")?.[0] as "vip" | "dnsrr") ?? "vip", Ports: ports },
			},
			Endpoint: { Ports: ports.map((p) => ({ ...p, PublishedPort: p.PublishedPort ?? 30000 + Math.floor(Math.random() * 1000) })) },
			pids: [],
		};
		startTasks(state, service);
		state.services.push(service);
		save(state);
		out(service.ID);
	}
	if (sub === "scale") {
		const [target, replicas] = positional[0]!.split("=");
		const found = state.services.find((s) => s.ID === target || s.Spec.Name === target);
		if (!found) fail(`Error: no such service: ${target}`);
		found.Spec.Mode.Replicated.Replicas = Number(replicas);
		if (Number(replicas) === 0) stopTasks(found);
		save(state);
		out(target!);
	}
	const target = positional[positional.length - 1]!;
	const found = state.services.find((s) => s.ID === target || s.Spec.Name === target);
	if (sub === "inspect") (found ? out([found]) : fail(`Status: Error: no such service: ${target}, Code: 1`));
	if (!found) fail(`Error: no such service: ${target}`);
	if (sub === "update") {
		const spec = found.Spec;
		const container = spec.TaskTemplate.ContainerSpec;
		if (flags.has("--image")) container.Image = flags.get("--image")![0]!;
		if (flags.has("--replicas")) spec.Mode.Replicated.Replicas = Number(flags.get("--replicas")![0]);
		const removed = new Set(flags.get("--env-rm") ?? []);
		const added = pairs(flags.get("--env-add"));
		container.Env = [...container.Env.filter((line) => { const key = line.slice(0, line.indexOf("=")); return !removed.has(key) && !(key in added); }), ...Object.entries(added).map(([k, v]) => `${k}=${v}`)];
		const labelsRemoved = new Set(flags.get("--label-rm") ?? []);
		spec.Labels = { ...Object.fromEntries(Object.entries(spec.Labels).filter(([k]) => !labelsRemoved.has(k))), ...pairs(flags.get("--label-add")) };
		const mountsRemoved = new Set(flags.get("--mount-rm") ?? []);
		container.Mounts = [...container.Mounts.filter((m) => !mountsRemoved.has(m.Target)), ...(flags.get("--mount-add") ?? []).map(mountOf)];
		const networksRemoved = new Set(flags.get("--network-rm") ?? []);
		spec.TaskTemplate.Networks = [...spec.TaskTemplate.Networks.filter((n) => !networksRemoved.has(n.Target)), ...(flags.get("--network-add") ?? []).map(networkOf)];
		const portsRemoved = (flags.get("--publish-rm") ?? []).map(publishOf);
		const keep = (p: { TargetPort: number }) => !portsRemoved.some((r) => r.TargetPort === p.TargetPort);
		spec.EndpointSpec.Ports = [...spec.EndpointSpec.Ports.filter(keep), ...(flags.get("--publish-add") ?? []).map(publishOf)];
		found.Endpoint.Ports = spec.EndpointSpec.Ports.map((p) => ({ ...p, PublishedPort: p.PublishedPort ?? 30000 + Math.floor(Math.random() * 1000) }));
		found.UpdatedAt = now();
		stopTasks(found);
		startTasks(state, found);
		save(state);
		out(found.ID);
	}
	if (sub === "rm") {
		stopTasks(found);
		state.services = state.services.filter((s) => s !== found);
		save(state);
		out(found.ID);
	}
	if (sub === "ps") out("");
}

if (command === "ps" || (command === "container" && (sub === "ls" || sub === "list"))) out("");

fail(`fake docker: no fake for \`docker ${args.join(" ")}\``, 99);
