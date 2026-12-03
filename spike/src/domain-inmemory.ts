// A small Domain model (one pull request aggregate) on Domain.InMemory, on Bun.
import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const PullRequestId = Schema.String.pipe(Schema.brand("PullRequestId"));

class FindingRecorded extends Domain.Event("FindingRecorded", { findingKey: Schema.String, count: Schema.Number }) {}
class AlreadyRecorded extends Domain.Rejection("AlreadyRecorded") {}

class RecordFinding extends Domain.Command("RecordFinding", {
	input: { pullRequest: PullRequestId, findingKey: Schema.String },
	events: [FindingRecorded],
	rejects: [AlreadyRecorded],
	reply: { count: Schema.Number },
}) {}

const State = Schema.Struct({ keys: Schema.Array(Schema.String) });

class PullRequest extends Domain.Aggregate("PullRequest", {
	id: PullRequestId,
	state: State,
	initial: { keys: [] },
	commands: [RecordFinding],
	keyOf: (cmd) => cmd.pullRequest,
	decide: {
		RecordFinding: (s, cmd) =>
			s.keys.includes(cmd.findingKey) ? new AlreadyRecorded() : [new FindingRecorded({ findingKey: cmd.findingKey, count: s.keys.length + 1 })],
	},
	evolve: { FindingRecorded: (s, e) => ({ keys: [...s.keys, e.findingKey] }) },
	reply: { RecordFinding: (s) => ({ count: s.keys.length }) },
}) {}

class Reviews extends Domain.Model("Reviews", { aggregates: [PullRequest] }) {}

const Live = Reviews.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory));

const program = Effect.gen(function* () {
	const prs = yield* PullRequest;
	const a = yield* prs.send(new RecordFinding({ pullRequest: PullRequestId.make("acme/widgets#1"), findingKey: "f1" }));
	const b = yield* prs.send(new RecordFinding({ pullRequest: PullRequestId.make("acme/widgets#1"), findingKey: "f1" })).pipe(Effect.result);
	console.log("first:", JSON.stringify(a), "second:", JSON.stringify(b));
});

await Effect.runPromise(program.pipe(Effect.provide(Live), Effect.scoped) as never);
process.exit(0);
