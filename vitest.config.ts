import { defineConfig } from "vitest/config";

/**
 * The tests that start a Rivet engine or deploy an Instance stack. They run after the other tests, one file at a time:
 * an engine that waits too long on its storage under load fences itself and exits.
 */
const RIVET = ["test/rivet-*.test.ts", "test/instance-stack-docker.test.ts", "test/instance-stack-review.test.ts", "test/instance-stack-setup.test.ts", "test/instance-stack-docker-sandbox.test.ts"];

export default defineConfig({
	test: {
		environment: "node",
		testTimeout: 30_000,
		hookTimeout: 30_000,
		projects: [
			{ extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: RIVET, sequence: { groupOrder: 0 } } },
			{ extends: true, test: { name: "rivet", include: RIVET, fileParallelism: false, sequence: { groupOrder: 1 } } },
		],
	},
});
