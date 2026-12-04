import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { InstanceConfigError } from "../src/instance-config/instance-config.ts";
import { type ConfigObject, RUNTIMES, type Runtime, TestInstance } from "./harness/test-instance.ts";

/** The issues that boot reports for an Instance config, or an empty list when it boots. */
async function bootIssues(configIn: "file" | "env", config: (c: ConfigObject) => void, runtime: Runtime = "old"): Promise<readonly string[]> {
	try {
		const started = await TestInstance.start({ configIn, config, runtime });
		await started.close();
		return [];
	} catch (error) {
		if (error instanceof InstanceConfigError) return error.issues;
		throw error;
	}
}

describe.each(RUNTIMES)("Instance config from OPEN_SHIP_CONFIG_YAML (%s runtime)", (runtime) => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("boots with no config file and handles a webhook", async () => {
		instance = await TestInstance.start({ configIn: "env", runtime });
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 7 });

		const response = await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(response.status).toBe(202);
		expect(instance.forge.checks("acme/app")).toMatchObject([{ name: "Open Ship Review", status: "completed" }]);
	});

	it("wins over a config file, and check-config says that it read the variable", async () => {
		instance = await TestInstance.start({ configIn: "env", boot: false, runtime });
		await writeFile(instance.configPath, "data_dir: 5\nnot_a_key: true\n");
		instance.lens.reply(fauxAssistantMessage("OK"));

		await instance.boot();
		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain(
			"Instance config from the environment variable OPEN_SHIP_CONFIG_YAML is valid. The config file is not read.\n",
		);
		expect(output.code).toBe(0);
	});

	it("stops boot with the same errors as a config file with the same text", async () => {
		const invalid = (c: ConfigObject) => {
			c.model_roles.lens.thinking = "very";
			c.unknown_key = true;
		};

		const fromEnv = await bootIssues("env", invalid, runtime);

		expect(fromEnv).toEqual(await bootIssues("file", invalid, runtime));
		expect(fromEnv).toEqual(await bootIssues("env", invalid, "old"));
		expect(fromEnv).toEqual(expect.arrayContaining([expect.stringContaining("model_roles.lens.thinking: must be one of")]));
	});
});
