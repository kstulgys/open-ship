// The Runs of an Instance as the dashboard reads them on the Instance program: the list of Runs, the records, and the
// live view of one Run. The list comes from the aggregates that the Instance aggregate names as Run owners. The live
// view reads the history and the status of each agent session of the Run again and again, because the live events of a
// session stay in the object that hosts it: a reader outside it sees only `status` and `history`.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { DashboardRuns } from "../dashboard/dashboard.ts";
import type { Json, Workflow } from "../runs/workflow.ts";
import type { RunAgentView, RunMessage, RunStatus, RunSummary, RunView, RunWatch } from "../runs/views.ts";
import type { InstanceModels, PaidBy } from "../models/models.ts";
import type { SpendAgent } from "../spend/spend.ts";
import { INITIAL_INSTANCE_STATE, type InstanceAggregate, instanceAggregateId, type InstanceState } from "./instance-aggregate.ts";
import type { InstanceId } from "./instance-id.ts";
import type { PullRequest, PullRequestState } from "./pull-request.ts";
import {
	type AgentTranscript,
	BUDGET_STOP,
	FORGE_ERROR,
	type LiveAgent,
	liveAgentKey,
	MODEL_ERROR,
	type ReviewAgents,
	SPEND_STOP,
} from "./review-agents.ts";
import { runRecords } from "./runs.ts";
import type { StewardAgents } from "./steward-agent.ts";

type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;
type StoredRun = PullRequestState["runs"][string];

/** How often the live view reads the sessions of a Run that works, and of a Run that ended, in milliseconds. */
const POLL_MS = 200;
const IDLE_POLL_MS = 2_000;
/** The starts of the answers that end a session without a model call: they are not messages of the model. */
const STOP_MARKERS = [SPEND_STOP, BUDGET_STOP, FORGE_ERROR];
/** The longest text of one message in the live view. */
const TEXT_LIMIT = 8_000;

export interface ProgramRunsOptions {
	readonly instance: InstanceId;
	readonly prs: Context.Service.Shape<typeof PullRequest>;
	readonly instances: Context.Service.Shape<typeof InstanceAggregate>;
	readonly agents: Context.Service.Shape<typeof ReviewAgents>;
	readonly steward: Context.Service.Shape<typeof StewardAgents>;
	readonly run: RunPromise;
	readonly workflows: ReadonlyMap<string, Workflow<any, any>>;
	readonly models: InstanceModels;
}

/** What the dashboard reads of the Runs of one Instance on the Instance program. */
export function programRuns(options: ProgramRunsOptions): DashboardRuns {
	const { instance, prs, run } = options;
	const records = runRecords(prs, run, instance);

	/** Every Run of the Instance with the state of its aggregate, newest first. */
	async function scan(): Promise<{ name: string; stored: StoredRun; state: PullRequestState }[]> {
		const found: { name: string; stored: StoredRun; state: PullRequestState }[] = [];
		for (const owner of await ownersOf()) {
			const state = await run(prs.get(owner));
			for (const [name, stored] of Object.entries(state.runs)) found.push({ name, stored, state });
		}
		return found.sort((a, b) => (b.stored.startedAt ?? 0) - (a.stored.startedAt ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	function summarize(name: string, stored: StoredRun): RunSummary {
		const workflow = options.workflows.get(stored.workflow);
		const input = (stored.input ?? {}) as Record<string, Json>;
		let account: { agent: SpendAgent; repo: string; pullRequest?: number } | undefined;
		try {
			account = workflow?.spend?.account(input);
		} catch {
			account = undefined;
		}
		const { owner, repo, number, headSha } = input;
		return {
			name,
			workflow: stored.workflow,
			agent: account?.agent,
			repo: account?.repo ?? (typeof owner === "string" && typeof repo === "string" ? `${owner}/${repo}` : undefined),
			pullRequest: account?.pullRequest ?? (typeof number === "number" ? number : undefined),
			headSha: typeof headSha === "string" ? headSha : undefined,
			status: statusOf(stored),
			startedAt: stored.startedAt,
			endedAt: stored.endedAt,
			paidBy: account === undefined ? undefined : ((stored.paidBy as PaidBy | null) ?? { type: "instance" }),
		};
	}

	/** The agents of a Run, in the order that they started. */
	function agentsOf(state: PullRequestState, name: string): LiveAgent[] {
		const found: LiveAgent[] = [];
		for (const [key, value] of Object.entries(state.records)) {
			const agent = value as unknown as LiveAgent | null;
			if (key.endsWith("/live") && agent?.run === name && key === liveAgentKey(`${name}/${agent.key}`)) found.push(agent);
		}
		return found;
	}

	function modelOf(agent: LiveAgent, paidBy: PaidBy): string | undefined {
		try {
			const model = options.models.role(agent.role, paidBy);
			return `${model.provider}/${model.modelId}`;
		} catch {
			return undefined;
		}
	}

	return {
		async listRuns() {
			return (await scan()).map(({ name, stored }) => summarize(name, stored));
		},
		readRecord: (key) => records.read(key),
		async watchRun(name, listener): Promise<RunWatch | undefined> {
			const aggregate = await aggregateOf(name);
			if (aggregate === undefined) return undefined;
			let stopped = false;
			let stop!: () => void;
			const closed = new Promise<void>((resolve) => {
				stop = resolve;
			});
			const sessions = new Map<string, { messages: RunMessage[]; after: number | undefined; working: boolean; failure?: string }>();
			let last = "";
			const read = async (): Promise<boolean> => {
				const state = await run(prs.get(aggregate));
				const stored = state.runs[name];
				if (!stored) return false;
				const summary = summarize(name, stored);
				const paidBy = (stored.paidBy as PaidBy | null) ?? { type: "instance" as const };
				const agents: RunAgentView[] = [];
				for (const [id, agent] of agentsOf(state, name).entries()) {
					const kept = sessions.get(agent.key) ?? { messages: [], after: undefined, working: false };
					sessions.set(agent.key, kept);
					const transcript: AgentTranscript = await run(
						agent.ask === undefined
							? options.steward.transcript(instance, name, agent.key, kept.after)
							: options.agents.transcript(instance, name, agent.key, agent.ask, kept.after),
					).catch(() => ({ working: false, items: [] }));
					for (const { seq, item } of transcript.items) {
						kept.after = seq;
						// The answers that the Model role writes for a failed model call show as the failure of the agent.
						if (item.type === "assistant" && item.text.startsWith(MODEL_ERROR)) kept.failure = item.text.slice(MODEL_ERROR.length);
						else if (!(item.type === "assistant" && STOP_MARKERS.some((marker) => item.text.startsWith(marker)))) kept.messages.push(...messagesOf(item));
					}
					kept.working = transcript.working;
					agents.push({
						id,
						key: agent.key,
						model: modelOf(agent, paidBy),
						busy: kept.working,
						messages: [...kept.messages],
						streaming: undefined,
						tools: [],
						failure: kept.failure,
					});
				}
				const view: RunView = { run: summary, agents };
				const text = JSON.stringify(view);
				if (text !== last && !stopped) {
					last = text;
					listener(view);
				}
				return summary.status === "running" || agents.some((a) => a.busy);
			};
			// The first view goes out before `watchRun` answers, as the old runtime sends the current view at once.
			let active = await read();
			(async () => {
				while (!stopped) {
					await new Promise((resolve) => setTimeout(resolve, active ? POLL_MS : IDLE_POLL_MS));
					if (stopped) break;
					active = await read().catch(() => active);
				}
			})();
			return {
				closed,
				async stop() {
					stopped = true;
					stop();
				},
			};
		},
	};

	/** The aggregate that holds the Run `name`: its pull request, or its Repo; `undefined` for no Run of that name. */
	async function aggregateOf(name: string): Promise<string | undefined> {
		for (const owner of await ownersOf()) if ((await run(prs.get(owner))).runs[name]) return owner;
		return undefined;
	}

	async function ownersOf(): Promise<readonly string[]> {
		const state = ((await run(options.instances.get(instanceAggregateId(instance)))) as InstanceState | undefined) ?? INITIAL_INSTANCE_STATE;
		return state.runOwners ?? [];
	}
}

function statusOf(stored: StoredRun): RunStatus {
	if (stored.status === "done") return "completed";
	if (stored.status === "running") return stored.sleep === undefined ? "running" : "waiting";
	return stored.status;
}

/** The messages of the live view for one transcript item of a session. */
function messagesOf(item: import("@alchemy.run/ai").SessionItem): RunMessage[] {
	if (item.type === "user") return [{ role: "user", text: clip(item.text) }];
	if (item.type === "assistant") {
		const text = [item.text, ...item.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.input ?? {})})`)].filter(Boolean).join("\n");
		return [{ role: "assistant", text: clip(text), ...(item.toolCalls.length > 0 && { tools: item.toolCalls.map((call) => call.name) }) }];
	}
	return [{ role: "tool", text: clip(item.output), tools: [item.name], isError: item.isError }];
}

function clip(text: string): string {
	return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n[${text.length - TEXT_LIMIT} more characters]` : text;
}
