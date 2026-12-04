// A reverse tunnel from the containers of a stack to servers of the test process on this machine. A host firewall can
// drop every connection from a container to the host (ufw with an input policy of DROP does), so a container cannot
// reach a test server at the address of a Docker gateway. Connections from the host to a published port of a container
// do pass. So the relay is a container with one published port for each test server, on the gateway address, and one
// published port on 127.0.0.1 for its back connections. The test process keeps idle back connections open to the relay;
// the relay joins each connection of a container to one of them, and the test process joins that one to its server.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";

/** The image of the relay: the Bun image of the Instance stack's own runtime. */
const IMAGE = "oven/bun:1.4.5-slim";
const BACK_PORT = 7000;
/** Idle back connections that the test process keeps open for each server. */
const IDLE = 4;

/** The program of the relay container. Back port: the first byte of a back connection names its server. */
const RELAY = `
const net = require("node:net");
const count = Number(process.env.TARGETS);
const idle = Array.from({ length: count }, () => []);
const waiting = Array.from({ length: count }, () => []);
function join(client, back) {
	for (const chunk of client.held) back.write(chunk);
	client.held = undefined;
	client.back = back;
	back.on("data", (chunk) => client.write(chunk));
	for (const [x, y] of [[client, back], [back, client]]) {
		x.on("end", () => y.end());
		x.on("error", () => y.destroy());
		x.on("close", () => y.destroy());
	}
}
function pair(i) {
	while (idle[i].length > 0 && waiting[i].length > 0) join(waiting[i].shift(), idle[i].shift());
}
net.createServer((back) => {
	back.on("error", () => {});
	back.once("data", (first) => {
		const i = first[0];
		if (!(i < count) || first.length !== 1) return back.destroy();
		idle[i].push(back);
		back.once("close", () => { idle[i] = idle[i].filter((s) => s !== back); });
		pair(i);
	});
}).listen(${BACK_PORT}, "0.0.0.0");
for (let i = 0; i < count; i++) {
	net.createServer((client) => {
		client.held = [];
		client.on("error", () => {});
		client.on("data", (chunk) => { if (client.held) client.held.push(chunk); else client.back.write(chunk); });
		waiting[i].push(client);
		client.once("close", () => { waiting[i] = waiting[i].filter((s) => s !== client); });
		pair(i);
	}).listen(${BACK_PORT} + 1 + i, "0.0.0.0");
}
console.log("relay ready");
`;

export class HostRelay {
	private readonly sockets = new Set<Socket>();
	private stopped = false;
	private readonly container: string;
	private readonly targets: readonly URL[];
	private readonly reachable: readonly string[];
	private readonly backPort: number;

	private constructor(container: string, targets: readonly URL[], reachable: readonly string[], backPort: number) {
		this.container = container;
		this.targets = targets;
		this.reachable = reachable;
		this.backPort = backPort;
	}

	/**
	 * Start a relay for the servers at `urls` (on 127.0.0.1). A container reaches them at `address`, an address of this
	 * machine on a Docker network, such as the gateway of the docker_gwbridge network.
	 */
	static async start(urls: readonly string[], address: string): Promise<HostRelay> {
		const container = `open-ship-test-relay-${randomBytes(4).toString("hex")}`;
		const ports = urls.flatMap((_, i) => ["-p", `${address}::${BACK_PORT + 1 + i}`]);
		const run = spawnSync(
			"docker",
			["run", "-d", "--rm", "--name", container, "--label", "open-ship.test=relay", "-e", `TARGETS=${urls.length}`, "-p", `127.0.0.1::${BACK_PORT}`, ...ports, IMAGE, "bun", "-e", RELAY],
			{ encoding: "utf8" },
		);
		if (run.status !== 0) throw new Error(`The relay container did not start: ${run.stderr}`);
		const port = (inner: number) => Number(spawnSync("docker", ["port", container, `${inner}/tcp`], { encoding: "utf8" }).stdout.trim().split("\n")[0]!.split(":").pop());
		const reachable = urls.map((url, i) => {
			const target = new URL(url);
			return `${target.protocol}//${address}:${port(BACK_PORT + 1 + i)}${target.pathname === "/" ? "" : target.pathname}`;
		});
		const relay = new HostRelay(container, urls.map((url) => new URL(url)), reachable, port(BACK_PORT));
		const end = Date.now() + 60_000;
		while (!spawnSync("docker", ["logs", container], { encoding: "utf8" }).stdout.includes("relay ready")) {
			if (Date.now() > end) {
				await relay.stop();
				throw new Error("The relay container did not get ready in 60 s");
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		for (let i = 0; i < urls.length; i++) for (let n = 0; n < IDLE; n++) relay.openBack(i);
		return relay;
	}

	/** The URL at which a container reaches the server at `url`. */
	url(url: string): string {
		const i = this.targets.findIndex((target) => target.href === new URL(url).href);
		if (i < 0) throw new Error(`The relay has no server at ${url}`);
		return this.reachable[i]!;
	}

	/** Keep one idle back connection for server `i`. When a container connection uses it, open the next one. */
	private openBack(i: number): void {
		if (this.stopped) return;
		const back = connect(this.backPort, "127.0.0.1", () => back.write(Buffer.from([i])));
		this.sockets.add(back);
		let used = false;
		back.once("data", (first) => {
			used = true;
			this.openBack(i);
			back.pause();
			const target = this.targets[i]!;
			const server = connect(Number(target.port), target.hostname, () => {
				server.write(first);
				back.pipe(server);
				server.pipe(back);
				back.resume();
			});
			this.sockets.add(server);
			for (const [a, b] of [[back, server], [server, back]] as const) {
				a.on("error", () => b.destroy());
				a.on("close", () => {
					b.destroy();
					this.sockets.delete(a);
				});
			}
		});
		back.on("error", () => {});
		back.once("close", () => {
			this.sockets.delete(back);
			if (!used) setTimeout(() => this.openBack(i), 200);
		});
	}

	async stop(): Promise<void> {
		this.stopped = true;
		for (const socket of this.sockets) socket.destroy();
		spawnSync("docker", ["rm", "-f", this.container], { stdio: "ignore" });
	}
}
