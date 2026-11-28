// The Agent switches of the Instance config (`agents.review`, `agents.steward`, `agents.approvals`) as the Dispatcher
// applies them. An event that starts Runs by itself asks `on`, and starts nothing and says nothing when the Agent is
// off. A person's request (a Command, a re-run button, the Steward label) asks `refuses`, which says once per pull
// request and Agent why nothing starts.
import type { Forge, PullRequestRef } from "../forge/forge.ts";
import type { AgentName, AgentSwitches } from "../instance-config/instance-config.ts";

const AGENT_TITLES: Readonly<Record<AgentName, string>> = { review: "Review", steward: "Steward", approvals: "Approvals" };

export interface AgentGate {
	/** Whether `agent` is on. Each Agent is on unless the Instance config turns it off. */
	on(agent: AgentName): boolean;
	/**
	 * Whether the Operator turned `agent` off for the whole Instance, so a person's request starts nothing; then say so
	 * once per pull request and Agent.
	 */
	refuses(ref: PullRequestRef, agent: AgentName): Promise<boolean>;
}

/** `agents`: the Agents that are on (default: all of them). */
export function createAgentGate(forge: Forge, triggerPhrase: string, agents?: AgentSwitches): AgentGate {
	const on = (agent: AgentName) => agents?.[agent] ?? true;
	return {
		on,
		async refuses(ref, agent) {
			if (on(agent)) return false;
			const marker = `<!-- open-ship-off: ${agent} -->`;
			if (!(await forge.listComments(ref)).some((c) => c.body.includes(marker))) {
				// Turning the Steward off stops no session that runs, so `stop` still works for one.
				const running =
					agent === "steward" ? ` A Steward session that started before runs on until it ends, and \`${triggerPhrase} stop\` ends it.` : "";
				await forge.postComment(
					ref,
					`Open Ship ${AGENT_TITLES[agent]} is off on this Open Ship: the Operator turned it off with \`agents.${agent}: off\` in the Instance config.${running}\n\n${marker}`,
				);
			}
			return true;
		},
	};
}
