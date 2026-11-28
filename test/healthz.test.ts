import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, withDashboard } from "./harness/dashboard.ts";
import { TestInstance } from "./harness/test-instance.ts";

describe("GET /healthz", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function healthz(): Promise<{ status: number; body: unknown }> {
		const response = await fetch(new URL("/healthz", instance!.url));
		return { status: response.status, body: await response.json() };
	}

	it("answers 200 with status ok on a running Instance, with no sign-in and no log line", async () => {
		instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
		const logged = instance.logs.length;

		const answer = await healthz();

		expect(answer).toEqual({ status: 200, body: { status: "ok" } });
		expect(instance.logs).toHaveLength(logged);
	});

	it("answers 503 when the SQLite storage cannot be read", async () => {
		instance = await TestInstance.start();
		const logged = instance.logs.length;
		// Take the storage files away, as a volume that comes off the host would.
		for (const suffix of ["", "-wal", "-shm"]) await rm(join(instance.dataDir, `state.sqlite${suffix}`), { force: true });

		const answer = await healthz();

		expect(answer.status).toBe(503);
		expect(answer.body).toMatchObject({ status: "failing" });
		expect(instance.logs).toHaveLength(logged);
	});
});
