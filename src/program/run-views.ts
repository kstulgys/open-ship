// The Runs of an Instance as the dashboard reads them on the Instance program: the list of Runs, what the Review Runs
// and the Steward sessions recorded, and the live view of one Run. The list comes from the `RunList` view of the
// Instance, and so does the live view of a Run with no agent. The live view reads the history and the status of each
// agent session of the Run again and again, because the live events of a session stay in the object that hosts it: a
// reader outside it sees only `status` and `history`.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { DashboardRuns } from "../dashboard/dashboard.ts";
import type { Json } from "../shared/json.ts";
import type { ReviewRecords } from "../review/result.ts";
import type { RunAgentView, RunMessage, RunSummary, RunView, RunWatch } from "../runs/views.ts";
import type { SetupScriptRun } from "../steward/setup-record.ts";
import type { InstanceModels, PaidBy } from "../models/models.ts";
import type { SpendAgent } from "../spend/spend.ts";
import { stopText } from "./agent-stop.ts";
import type { ClassifierRun } from "../approvals/classifier-run.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";
import { type AgentTranscript, type LiveAgent, type ReviewAgents } from "./review-agents.ts";
import type { RunList, RunRow } from "./run-list.ts";
import type { SagaRunView } from "./review-saga.ts";
import type { StewardAgents } from "./steward-agent.ts";
import type { StewardSession } from "./steward-session.ts";
import type { AgentStop } from "./agent-stop.ts";

type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** How often the live view reads the sessions of a Run that works, and of a Run that ended, in milliseconds. */
const POLL_MS = 200;
const IDLE_POLL_MS = 2_000;
/** The longest text of one message in the live view. */
const TEXT_LIMIT = 8_000;

export interface ProgramRunsOptions {
	readonly instance: InstanceId;
	readonly runList: Context.Service.Shape<typeof RunList>;
	/** What the Review Runs recorded. */
	readonly reviews: ReviewRecords;
	/** The setup scripts of the rounds of a Steward session, by its Run name. */
	readonly setupScripts: (runName: string) => Promise<readonly SetupScriptRun[]>;
	readonly agents: Context.Service.Shape<typeof ReviewAgents>;
	readonly steward: Context.Service.Shape<typeof StewardAgents>;
	/** The Steward sessions, which hold the Runs of the Steward. */
	readonly stewardSessions: Context.Service.Shape<typeof StewardSession>;
	/** The Classifier runs, each on its own aggregate. */
	readonly classifierRuns?: Context.Service.Shape<typeof ClassifierRun>;
	readonly run: RunPromise;
	readonly models: InstanceModels;
	/** The live view of a saga Run: its row, Payer, agents and their stops; `undefined` for no saga Run of that name. */
	readonly sagaRun?: (name: string) => Promise<SagaRunView | undefined>;
}

/** What the dashboard reads of the Runs of one Instance on the Instance program. */
export function programRuns(options: ProgramRunsOptions): DashboardRuns {
	const { instance, run } = options;

	/** Every Run of the Instance as the `RunList` view holds it, newest first. */
	async function scan(): Promise<{ name: string; row: RunRow }[]> {
		const list = await run(Effect.map(options.runList.get(instance), Option.getOrUndefined));
		const found = Object.entries(list?.runs ?? {}).map(([name, row]) => ({ name, row }));
		return found.sort((a, b) => (b.row.startedAt ?? 0) - (a.row.startedAt ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	/** The summary of a Run, from its row. */
	function summarize(name: string, row: RunRow): RunSummary {
		const input = (row.input ?? {}) as Record<string, Json>;
		const { owner, repo, number, headSha } = input;
		const agent = row.agent as SpendAgent | undefined;
		return {
			name,
			workflow: row.kind,
			agent,
			repo: row.repo ?? (typeof owner === "string" && typeof repo === "string" ? `${owner}/${repo}` : undefined),
			pullRequest: row.pullRequest ?? (typeof number === "number" ? number : undefined),
			headSha: row.headSha ?? (typeof headSha === "string" ? headSha : undefined),
			status: row.status,
			startedAt: row.startedAt,
			endedAt: row.endedAt,
			paidBy: agent === undefined ? undefined : ((row.paidBy as PaidBy | null | undefined) ?? { type: "instance" }),
		};
	}

	function modelOf(agent: Pick<LiveAgent, "role">, paidBy: PaidBy): string | undefined {
		try {
			const model = options.models.role(agent.role, paidBy);
			return `${model.provider}/${model.modelId}`;
		} catch {
			return undefined;
		}
	}

	return {
		async listRuns() {
			return (await scan()).map(({ name, row }) => summarize(name, row));
		},
		reviews: options.reviews,
		setupScripts: options.setupScripts,
		async watchRun(name, listener): Promise<RunWatch | undefined> {
			const source = (await stewardSource(name)) ?? (await classifierSource(name)) ?? (await sagaSource(name));
			if (source === undefined) return watchRow(name, listener);
			let stopped = false;
			let stop!: () => void;
			const closed = new Promise<void>((resolve) => {
				stop = resolve;
			});
			const sessions = new Map<string, { messages: RunMessage[]; after: number | undefined; working: boolean; failure?: string }>();
			let last = "";
			const read = async (): Promise<boolean> => {
				const found = await source();
				if (found === undefined) return false;
				const { summary, paidBy, stopOf } = found;
				const agents: RunAgentView[] = [];
				for (const [id, agent] of found.agents.entries()) {
					const kept = sessions.get(agent.key) ?? { messages: [], after: undefined, working: false };
					sessions.set(agent.key, kept);
					const transcript: AgentTranscript = await run(
						agent.ask === undefined
							? options.steward.transcript(instance, name, agent.key, kept.after)
							: options.agents.transcript(instance, name, agent.key, agent.ask, kept.after),
					).catch(() => ({ working: false, items: [] }));
					// A session that stopped told its Run why (`AgentStopped`): a failed model call shows as the failure of the
					// agent, and the answer that ended the session is not a message of the model.
					const stop = stopOf(agent.key);
					if (stop?.reason === "model-error") kept.failure = stop.error;
					for (const { seq, item } of transcript.items) {
						kept.after = seq;
						const ended = stop !== undefined && item.type === "assistant" && item.toolCalls.length === 0 && item.text === stopText(stop);
						if (!ended) kept.messages.push(...messagesOf(item));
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
			// The first view goes out before `watchRun` answers: a watcher gets the current view at once.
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

	/** What the live view reads of a Run: its summary, its Payer, its agents and their stops. */
	type Source = () => Promise<
		| {
				summary: RunSummary;
				paidBy: PaidBy;
				agents: readonly Pick<LiveAgent, "key" | "role" | "ask">[];
				stopOf: (key: string) => AgentStop | undefined;
		  }
		| undefined
	>;

	/** A Steward session, which the StewardSession aggregate of its pull request holds while it is the last session. */
	async function stewardSource(name: string): Promise<Source | undefined> {
		const row = (await scan()).find((r) => r.name === name)?.row;
		if (row === undefined || row.kind !== "openship.steward") return undefined;
		return async () => {
			const state = await run(options.stewardSessions.get(row.owner));
			if (state.run !== name) return { summary: summarize(name, row), paidBy: (row.paidBy as PaidBy) ?? { type: "instance" }, agents: [], stopOf: () => undefined };
			const status = state.status === "Ended" ? (state.outcome === "done" ? "completed" : (state.outcome ?? "failed")) : state.status === "Watching" || state.status === "Paused" ? "waiting" : "running";
			return {
				summary: summarize(name, { ...row, status, ...(state.endedAt !== null && { endedAt: state.endedAt }) }),
				paidBy: state.paidBy as PaidBy,
				agents: state.agents.map((a) => ({ key: a.key, role: a.role as LiveAgent["role"] })),
				stopOf: (key) => state.stops.find((s) => s.key === key)?.stop as AgentStop | undefined,
			};
		};
	}

	/** A Review Run, which its ReviewRun aggregate holds. */
	async function sagaSource(name: string): Promise<Source | undefined> {
		if ((await options.sagaRun?.(name)) === undefined) return undefined;
		return async () => {
			const view = await options.sagaRun?.(name);
			if (view === undefined) return undefined;
			return { summary: summarize(name, view.row), paidBy: view.paidBy, agents: view.agents, stopOf: (key) => view.stops[key] };
		};
	}

	/** A Classifier run, which its ClassifierRun aggregate holds, with its one agent. */
	async function classifierSource(name: string): Promise<Source | undefined> {
		const runs = options.classifierRuns;
		if (runs === undefined || !/#\d+\/classifier\//.test(name)) return undefined;
		const id = objectKey(instance, name);
		if ((await run(runs.get(id))).status === "None") return undefined;
		return async () => {
			const state = await run(runs.get(id));
			const status = state.status === "Ended" ? (state.outcome === "done" ? "completed" : (state.outcome ?? "failed")) : "running";
			const pr = /^(.+)#(\d+)$/.exec(state.pullRequest);
			const row: RunRow = {
				kind: "openship.classifier",
				owner: id,
				status,
				paidBy: state.paidBy,
				...(pr && { repo: pr[1]!, pullRequest: Number(pr[2]) }),
				headSha: state.headSha,
				agent: "approvals",
				...(state.startedAt !== null && { startedAt: state.startedAt }),
				...(state.endedAt !== null && { endedAt: state.endedAt }),
			};
			const asked = state.asked;
			const agents =
				asked === null
					? []
					: [
							{
								key: "classifier",
								role: asked.role as LiveAgent["role"],
								ask: {
									role: asked.role as LiveAgent["role"],
									output: { name: asked.output },
									...(asked.checkout !== undefined && { checkout: asked.checkout }),
									...(asked.tools !== undefined && { tools: asked.tools }),
								},
							},
						];
			return {
				summary: summarize(name, row),
				paidBy: state.paidBy as PaidBy,
				agents,
				stopOf: (key) => (key === "classifier" ? ((state.stop ?? undefined) as AgentStop | undefined) : undefined),
			};
		};
	}

	/**
	 * The live view of a saga Run with no agent, such as a Merge queue stamp: its row of the `RunList` view, read again
	 * until the Run ends. `undefined` when the view has no Run of that name.
	 */
	async function watchRow(name: string, listener: (view: RunView) => void): Promise<RunWatch | undefined> {
		const rowOf = async () => (await run(Effect.map(options.runList.get(instance), Option.getOrUndefined)))?.runs[name];
		const first = await rowOf();
		if (first === undefined) return undefined;
		let stopped = false;
		let stop!: () => void;
		const closed = new Promise<void>((resolve) => {
			stop = resolve;
		});
		let last = "";
		const send = (row: RunRow): boolean => {
			const view: RunView = { run: summarize(name, row), agents: [] };
			const text = JSON.stringify(view);
			if (text !== last && !stopped) {
				last = text;
				listener(view);
			}
			return row.status === "running" || row.status === "waiting";
		};
		let active = send(first);
		(async () => {
			while (!stopped) {
				await new Promise((resolve) => setTimeout(resolve, active ? POLL_MS : IDLE_POLL_MS));
				if (stopped) break;
				const row = await rowOf().catch(() => undefined);
				if (row !== undefined) active = send(row);
			}
		})();
		return {
			closed,
			async stop() {
				stopped = true;
				stop();
			},
		};
	}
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
