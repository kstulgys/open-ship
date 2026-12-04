// The agent sessions of a saga Run, for the live view of the dashboard: one aggregate per Run, keyed by
// `<Instance id>/<Run name>`. The activity that starts a session names it here first, with what the Run asked of it, so
// the live view finds the session and reads its transcript.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

/** An agent session of a Run: its key in the Run, and what the Run asked of it. */
export const RunAgent = Schema.Struct({
	key: Schema.String,
	role: Schema.String,
	/** The name of the output tool. */
	output: Schema.String,
	checkout: Schema.NullOr(Schema.String),
	tools: Schema.optional(Schema.Array(Schema.String)),
});
export type RunAgent = typeof RunAgent.Type;

export class RunAgentStarted extends Domain.Event("RunAgentStarted", { agent: RunAgent }) {}

/** The Run starts an agent session. An agent that started before records nothing. */
export class StartRunAgent extends Domain.Command("StartRunAgent", {
	input: { run: Schema.String, agent: RunAgent },
	events: [RunAgentStarted],
}) {}

export class RunAgents extends Domain.Aggregate("RunAgents", {
	id: Schema.String,
	state: Schema.Struct({ agents: Schema.Array(RunAgent) }),
	initial: { agents: [] },
	commands: [StartRunAgent],
	keyOf: (command) => command.run,
	decide: {
		StartRunAgent: (state, { agent }) => (state.agents.some((a) => a.key === agent.key) ? [] : [new RunAgentStarted({ agent })]),
	},
	evolve: {
		RunAgentStarted: (state, { agent }) => ({ agents: [...state.agents, agent] }),
	},
}) {}
