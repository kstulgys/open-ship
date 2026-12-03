// One Lens of a Review as an AI.Process on the Pi harness, with one tool that writes a Finding to the fake Forge.
import * as AI from "@alchemy.run/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FAKES = process.env.FAKES_URL ?? "http://127.0.0.1:7700";

export class PostFinding extends AI.Tool<PostFinding>()("post_finding", {
	description: "Post one Finding on the pull request, on a line of the diff.",
	parameters: Schema.Struct({ path: Schema.String, line: Schema.Number, body: Schema.String }),
	success: Schema.Struct({ url: Schema.String }),
}) {}

export const PostFindingLive = PostFinding.make(
	Effect.fn(function* ({ path, line, body }) {
		const call = yield* AI.ToolCall;
		// The tool call id makes the write idempotent, as Forge writes are today.
		const key = `${call.conversationId}:${call.callId}`;
		const response = yield* Effect.promise(() =>
			fetch(`${FAKES}/forge/findings`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ key, path, line, body }),
			}).then((r) => r.json() as Promise<{ url: string }>),
		);
		return { url: response.url };
	}),
);

export class Smart extends AI.Model<Smart>()("smart") {}

export class Lens extends AI.Process<Lens>()("Lens", {}) {}

export const LensLive = Lens.toLayer({
	description: "Review one pull request for one kind of problem.",
})`
  Review the diff you are given for correctness problems.
  Post each problem you find with ${PostFinding}, then reply with one line that counts them.
`;
