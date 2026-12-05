// Evaluate the Instance stack as `bun alchemy plan` does before it calls a cloud API, and print the resources that it
// declares as JSON: the type, the logical id, the removal policy and the props of each. A Redacted value prints as
// {"redacted":true}, a value that another resource gives at deploy time as {"output":true}, and a resource in the props
// as {"resource":"<logical id>"}. So the plan of the fly and hetzner hosts can be tested with no cloud token.
// Usage: bun test/stack/declared.ts <stage>   (the deploy environment, such as OPEN_SHIP_HOST, comes from the environment)
import { evalStack } from "alchemy/EvalStack";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import stack from "../../alchemy.run.ts";

const stage = process.argv[2] ?? "plan";

function describe(value: unknown): unknown {
	if (Redacted.isRedacted(value)) return { redacted: true };
	if (Output.isOutput(value) || Output.isExpr(value)) return { output: true };
	if (Array.isArray(value)) return value.map(describe);
	if (value !== null && typeof value === "object") {
		if ("LogicalId" in value && "Type" in value) return { resource: (value as { LogicalId: string }).LogicalId };
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describe(item)]));
	}
	return value;
}

interface Declared {
	type: string;
	id: string;
	removalPolicy: string;
	props: unknown;
}

// evalStack provides the services of a stack (the state store, the artifact store) itself; its type does not say so.
const declared = (
	evalStack(
		stack,
		(compiled) =>
			Effect.succeed(
				Object.values(compiled.resources).map((resource) => ({
					type: resource.Type,
					id: resource.LogicalId,
					removalPolicy: resource.RemovalPolicy,
					props: describe(resource.Props),
				})),
			),
		{ stage },
	) as Effect.Effect<Declared[], unknown>
);
process.stdout.write(`${JSON.stringify(await Effect.runPromise(declared))}\n`);
