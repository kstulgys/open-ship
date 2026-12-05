// The HTTP API of the Instance program: the health check, the setup page, the GitHub webhook route and the dashboard
// with its live Run view.
//
// These routes run in a server process of their own: an Alchemy Server runtime beside the Rivet pool. A spike found two
// reasons to keep them off the nodes of the pool. The Rivet gateway asks for the namespace token on each call, and
// GitHub cannot send that token, so a public route needs a process that holds it. And a Durable Object answers one call at a time, so
// routes in one object would queue each webhook and each dashboard read behind the one before it. The server reaches the
// sessions and the Domain model through the gateway, and it scales and restarts apart from the pool.
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { CloseEvent } from "effect/socket/Socket";
import type { LiveConnection } from "../dashboard/dashboard.ts";
import { isSetupPath, SETUP_WAIT_TEXT } from "../forge/setup-page.ts";
import { readWebhook } from "../forge/webhooks.ts";
import { InstanceConfigSource, type LoadedInstance } from "./config-source.ts";
import { ControlPlane } from "./control-plane.ts";
import { Dashboards } from "./dashboards.ts";
import { Deliveries } from "./deliveries.ts";
import type { InstanceId } from "./instance-id.ts";

export const WEBHOOK_PATH = "/webhooks/github";
export const HEALTH_PATH = "/healthz";

/** Answer one request. */
export const handle = (request: Request) =>
	Effect.gen(function* () {
		const path = new URL(request.url).pathname;
		if (request.method === "POST" && path === WEBHOOK_PATH) return yield* webhook(request);
		const source = yield* InstanceConfigSource;
		const loaded = yield* loadInstance(yield* source.byHost(request.headers.get("host") ?? ""));
		if (Option.isNone(loaded)) return text(404, "not found");
		const [, instance] = loaded.value;
		if (instance.kind === "setup") {
			if (request.method === "GET" && path === HEALTH_PATH) return yield* health("setup");
			if (isSetupPath(path)) return yield* Effect.promise(() => instance.setup.handle(request));
			return text(503, SETUP_WAIT_TEXT);
		}
		if (request.method === "GET" && path === HEALTH_PATH) return yield* health("ok");
		// The setup page answers only while no GitHub App is set.
		if (isSetupPath(path) || path === WEBHOOK_PATH) return text(404, "not found");
		const dashboard = yield* dashboardOf(loaded.value[0]);
		if (dashboard !== undefined) return yield* Effect.promise(() => dashboard.fetch(request));
		return text(404, "not found");
	});

/** The dashboard of an Instance, when the program serves dashboards and the Instance config turns it on. */
const dashboardOf = (instance: InstanceId) =>
	Effect.gen(function* () {
		const dashboards = yield* Effect.serviceOption(Dashboards);
		if (Option.isNone(dashboards)) return undefined;
		return yield* dashboards.value.of(instance).pipe(Effect.orDie);
	});

/** The HTTP API as an Effect HTTP handler, as an Alchemy host serves it. */
export const httpApp = Effect.gen(function* () {
	const server = yield* HttpServerRequest.HttpServerRequest;
	const request = yield* HttpServerRequest.toWeb(server);
	if (new URL(request.url).pathname === LIVE_PATH && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
		return yield* liveView(server, request);
	}
	return HttpServerResponse.fromWeb(yield* handle(request));
});

/** The path of the live Run view, a WebSocket. */
const LIVE_PATH = "/live";

/**
 * The live view of a Run: the dashboard checks who may watch the Run, then the server takes the WebSocket and sends a
 * view of the Run at each change until either side closes it.
 */
const liveView = (server: HttpServerRequest.HttpServerRequest, request: Request) =>
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const loaded = yield* loadInstance(yield* source.byHost(request.headers.get("host") ?? ""));
		if (Option.isNone(loaded) || loaded.value[1].kind !== "ready") return HttpServerResponse.empty({ status: 404 });
		const dashboard = yield* dashboardOf(loaded.value[0]);
		if (dashboard === undefined) return HttpServerResponse.empty({ status: 404 });
		const checked = yield* Effect.promise(() => dashboard.live(request));
		if (checked instanceof Response) return HttpServerResponse.fromWeb(checked);
		const socket = yield* server.upgrade.pipe(Effect.orDie);
		yield* Effect.scoped(
			Effect.gen(function* () {
				const writer = yield* socket.writer;
				const context = yield* Effect.context<never>();
				let closeConnection!: () => void;
				const closed = new Promise<void>((resolve) => {
					closeConnection = resolve;
				});
				const connection: LiveConnection = {
					send: (text) => void Effect.runPromiseWith(context)(Effect.ignore(writer.write(text))),
					close: (code = 1000) => {
						void Effect.runPromiseWith(context)(Effect.ignore(writer.write(new CloseEvent(code)))).finally(closeConnection);
					},
					closed,
				};
				yield* Effect.promise(() => checked(connection));
				// The live view takes no input: read until the client or the server closes the connection.
				const reader = yield* socket.reader.pipe(Effect.option);
				if (Option.isSome(reader)) yield* Effect.ignore(Effect.forever(reader.value.pull));
				closeConnection();
			}),
		);
		return HttpServerResponse.empty({ status: 101 });
	});

/**
 * A GitHub webhook delivery. It finds the Instance by the installation in the payload, then checks the signature with
 * the webhook secret of that Instance.
 */
const webhook = (request: Request) =>
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const body = yield* Effect.promise(() => request.text());
		const loaded = yield* loadInstance(yield* source.byInstallation(installationOf(body)));
		// No Instance on this stack serves the installation. A single Instance gives the same answer to a delivery for a Repo
		// that it does not serve: accepted, and no Run starts.
		if (Option.isNone(loaded)) return text(202, "accepted");
		const [id, instance] = loaded.value;
		if (instance.kind === "setup") return text(503, SETUP_WAIT_TEXT);
		const result = yield* Effect.promise(() => readWebhook(instance.config.github.webhookSecret, Object.fromEntries(request.headers), body));
		if (!result.ok) return text(result.status, result.reason);
		// The answer comes once the delivery is kept, not once Open Ship acted on it. A delivery that was not kept gets 503,
		// so the Forge can send it again.
		const kept = yield* (yield* Deliveries).deliver(id, result.event).pipe(
			Effect.as(true),
			Effect.catchTag("DeliveryNotKept", () => Effect.succeed(false)),
		);
		return kept ? text(202, "accepted") : text(503, "try again later");
	});

/**
 * The health check, with no sign-in and no log line, because the platform calls it often. 200 when the control plane
 * that holds the state of the Instance answers, 503 when not.
 */
/** The health check: `status` while the Rivet engine answers, and 503 `failing` when it does not, also in setup state. */
const health = (status: "ok" | "setup") =>
	Effect.gen(function* () {
		const ok = yield* (yield* ControlPlane).answers;
		return json(ok ? 200 : 503, { status: ok ? status : "failing" });
	});

const loadInstance = (id: Option.Option<InstanceId>) =>
	Effect.gen(function* () {
		if (Option.isNone(id)) return Option.none<readonly [InstanceId, LoadedInstance]>();
		const source = yield* InstanceConfigSource;
		return yield* source.load(id.value).pipe(
			Effect.map((instance) => Option.some([id.value, instance] as const)),
			Effect.catchTag("UnknownInstance", () => Effect.succeed(Option.none<readonly [InstanceId, LoadedInstance]>())),
		);
	});

/** The installation ID in a webhook payload, or `undefined` when the body names none. */
function installationOf(body: string): number | undefined {
	try {
		const id = (JSON.parse(body) as { installation?: { id?: unknown } } | null)?.installation?.id;
		return typeof id === "number" ? id : undefined;
	} catch {
		return undefined;
	}
}

function text(status: number, body: string): Response {
	return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
