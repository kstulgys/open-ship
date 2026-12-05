# Open Ship

Open Ship is a self-hosted service that reviews, fixes and approves pull requests on a team's repos, with the team's own model credentials. It is an open-source counterpart to Claude Ship.

## Deployment

**Instance**:
Open Ship serving one team, with its own **Instance config**, **Runs**, **Spend** and sign-ins. One **Instance stack** can run many Instances.
_Avoid_: tenant, server, installation

**Instance stack**:
The deployment that runs one or more **Instances**: where their state lives, where their code runs, and the address that the **Forge** sends webhooks to. The **Operator** deploys it.
_Avoid_: cluster, infra, template, image

**Rivet engine**:
The Rivet server of an **Instance stack**. It keeps the state of each **Instance** on the stack, and it puts each **Run** on one node of the pool at a time. It is not a **Control plane**.
_Avoid_: Rivet control plane, control plane

**Operator**:
The person who deploys an **Instance stack** and edits the **Instance config** of each **Instance** on it.
_Avoid_: admin, owner

**Control plane**:
The service that runs Instances for many teams. It holds the GitHub App and every secret that those Instances share, and it gives each Instance only what that Instance's team may use.
_Avoid_: hub, orchestrator, backend

**Token broker**:
The part of a Control plane that gives an Instance GitHub installation tokens for its own installation. The Token broker holds the GitHub App private key, so the Instance does not.
_Avoid_: token service, GitHub proxy, key server

**Proxy sign-in**:
A dashboard sign-in that a trusted proxy in front of the Instance does. The proxy names the Member's GitHub login in a signed header, and the Instance does no GitHub OAuth.
_Avoid_: SSO, header auth, forward auth

**Setup state**:
The state of an Instance that has no GitHub App and no Token broker. In it, the Instance answers only the setup page and the health check, and does no work for a Repo.
_Avoid_: setup mode, first-run mode

**Setup token**:
A one-time secret that an Instance in Setup state writes to its log. Only a person with the Setup token can create the GitHub App from the setup page of the Instance.
_Avoid_: password, admin key

**Member**:
A person who signs in to the dashboard of an Instance. With GitHub sign-in, only members of the organization that the Instance config names can sign in. With Proxy sign-in, the proxy decides who can sign in.
_Avoid_: user, account, developer

**Instance config**:
The settings file of an Instance: the GitHub App or a Token broker, Credentials, custom model providers, Model roles, connected Repos, the Default Repo config, the Default Policy, the Agents that are on, the trigger phrase, the tip comments, the Sandbox backend and Sandbox environments, the default Review level, the Instance Spend limit, the dashboard and Personal sign-ins.
_Avoid_: server settings, env

**Forge**:
The git host where Repos and pull requests live. GitHub is the only Forge in v1.
_Avoid_: provider, SCM, host

**Repo**:
A Forge repository that the Instance is connected to.
_Avoid_: project

**Repo config**:
The settings file in a Repo that sets Review, Steward and Spend limit behavior for that Repo. It is read from the base branch.
_Avoid_: repo settings, .yml

**Default Repo config**:
The Repo config that the Instance config gives to each connected Repo that has no Repo config file. A Repo config file replaces it completely.
_Avoid_: org defaults, fallback config

## Models

**Credential**:
One way to pay for model calls: an API key, or a Subscription sign-in.
_Avoid_: token, secret, auth

**Subscription sign-in**:
A Credential that uses a person's model subscription (for example Claude Pro/Max or ChatGPT) through an OAuth sign-in.
_Avoid_: OAuth token, plan

**Personal sign-in**:
A Subscription sign-in that one Member connects for themselves on the dashboard. It pays for the Runs that this Member is the Payer of. A Credential in the Instance config is not a Personal sign-in.
_Avoid_: user credential, my subscription, account link

**Payer**:
The Member whose Personal sign-in pays for a Run. A Command can start a Review or a Steward session, or turn on Reviews that start later. The person who commented the Command pays for those Runs. The person who started a Steward session pays for that session. The person who re-runs the Review Check pays for the Review that it starts. The entry Automatic Review gives the Payer of an Automatic Review. For other Runs, such as each Classifier run, the person who opened the pull request pays. A Run that no Member pays for uses a Credential from the Instance config, or does not start when the Personal sign-in fallback is `none`. When the fallback is `payer` and the fallback applies, the Fallback Payer is the Payer of the Run.
_Avoid_: owner, billed user, sponsor

**Fallback Payer**:
The Member whose Personal sign-in pays for each Run that no other Member's working Personal sign-in pays for, when the Personal sign-in fallback is `payer`. These are the Runs whose Payer has no working Personal sign-in, the Runs with no Payer (for example on a pull request that a bot opened), and the Runs whose Payer's sign-in has no model for a Model role. The Instance config names the Fallback Payer by GitHub login in `personal_sign_ins.fallback_payer`.
_Avoid_: team payer, sponsor, default payer

**Model role**:
A named job that a model does: lens, verifier, deep_verifier, steward or classifier. The Instance config maps each Model role to one model, and to one Credential when the provider is a built-in one, except with the Personal sign-in fallback `none` or `payer`, where no Credential pays. Only lens is required. When the Instance config does not map verifier, deep_verifier or steward, that job uses the model of another Model role. For each Model role, the Instance config can also name one model for each provider of Personal sign-ins.
_Avoid_: agent model, profile

## Work

**Agent**:
One of the three parts of Open Ship that act on pull requests: Review, Steward and Approvals.
_Avoid_: bot, worker

**Run**:
One unit of Agent work that is kept in durable storage and continues after a restart. A Review, a Steward session, a Classifier run, an Approvals evaluation, a Policy change Run and a Repo config check are each a Run. Open Ship also posts each Merge queue stamp in a Run.
_Avoid_: job, task, execution

**Command**:
A top-level pull request comment that starts with the trigger phrase and tells an Agent what to do.
_Avoid_: slash command, mention

**Check**:
The Forge check that an Agent owns on a pull request head commit.
_Avoid_: status, CI job

**Spend**:
The tokens, and the estimated cost, that a Run used.
_Avoid_: usage, cost, billing

**Spend limit**:
The most Spend allowed for one Agent in one Repo, or for the Instance, in one calendar month; or for the Steward on one pull request, over the whole life of that pull request.
_Avoid_: budget, cap, quota

## Review

**Review**:
A Run that reads one head commit of a pull request and reports Findings.
_Avoid_: code review job, scan

**Review Run**:
The Run of one Review. One head commit can have more than one Review Run, for example when a Review runs again at a deeper Review level.
_Avoid_: review job, review pass

**Automatic Review**:
A Review that starts with no person asking for it. The Repo config, the Command `review always` or a Policy that reads `open-ship/code_review` starts it. The person who opened the pull request pays for it. After `review always` on a pull request, the person who commented that Command pays for each Automatic Review of that pull request: the Reviews on later pushes and the Reviews that a Policy starts.
_Avoid_: auto review, scheduled review

**Review level**:
How deep a Review goes: Quick, Standard or Deep.
_Avoid_: effort, mode

**Lens**:
One point of view that a Review uses to look for problems, such as correctness or security.
_Avoid_: pass, reviewer, subagent

**Candidate finding**:
A problem that a Lens reports before verification.
_Avoid_: raw finding, suspect

**Finding**:
A Candidate finding that verification did not disprove. It has one Severity and points at a file and line. A custom Classifier with the `findings` tool can also post Findings. No other Classifier and no Review can resolve or reopen such a Finding. The Classifier that posted it can, and a person's Finding resolution can also resolve it.
_Avoid_: issue, comment, bug, defect

**Finding thread**:
The inline comment thread on a pull request that carries one Finding on its file and line. Only a thread that the Instance started is a Finding thread. A thread that a person or another bot starts is not one, even when its text looks like a Finding.
_Avoid_: finding comment, review comment

**Severity**:
How much a Finding matters: Important, Nit or Pre-existing.
_Avoid_: priority, level

**Review instructions**:
The text that tells a Review what to look for and what to skip. It comes from REVIEW.md, from the files that the root REVIEW.md includes with `@<path>` lines, and from the project's agent instruction files on the base branch.
_Avoid_: rules, prompt

## Steward

**Steward session**:
A Run in which the Steward watches one pull request and pushes fixes, from its start until it stops.
_Avoid_: job, watch, loop

**Steward round**:
One turn of a Steward session in which the model works. The round works in its own Sandbox, runs the setup script, and gives the model the failing checks, merge conflicts, review comments, Findings, failing Classifier answers and instructions that no round tried yet. The Sandbox is removed when the round ends. The merge that `steward.update_branch: behind` makes has no model call, so it is not a round.
_Avoid_: iteration, attempt, pass

**Paused**:
The state of a Steward session that a monthly Spend limit or a model payment refusal (HTTP 402) stopped. It keeps watching the pull request. It works again at the next event when the limit allows.
_Avoid_: suspended, stopped

**Steward push**:
A commit that the Steward pushes to a pull request head branch, followed by a comment that says what changed and how to undo it.
_Avoid_: fix commit, auto-commit

**Sandbox**:
The isolated workspace where a Steward session runs commands on a copy of the pull request branch.
_Avoid_: container, VM, environment

**Sandbox environment**:
A named set of things that a Sandbox starts with: a setup script, environment variables, network access and, on a Sandbox backend that uses one, an image or a template. The Instance config defines it, and a Repo config selects one by name. When the Instance config allows it, a Repo config can also define one for its own Steward rounds (`steward.sandbox`).
_Avoid_: env, runtime, bundle

**Sandbox size**:
The size of a Sandbox that a Repo config asks for with `steward.sandbox_size`: `standard` or `large`. Without the key, the create request has no size, and the Sandbox service uses its default size. Only the `remote` Sandbox backend sends it, and the Sandbox service sets the CPU, memory and disk of each size. The merge of `update_branch: behind` asks for `small`, which a Repo config cannot select.
_Avoid_: shape, tier, machine type

**Sandbox secret**:
A secret that a Repo config can give to the Sandbox of its Steward rounds, by name, in `steward.sandbox.secrets`. The Operator lists the names that a Repo config may use in `sandbox.repo_secrets` of the Instance config, and each value comes from the Instance environment. Code in a pull request can read it, so it must be a secret that each pull request author may read, such as a read-only registry token.
_Avoid_: repo secret, env var, credential

**Sandbox limit**:
How many Sandboxes a Sandbox service runs at the same time for one token. A create past the limit gets HTTP `429`. The Instance sends the create of a round again after the `Retry-After` time, for at most 30 minutes.
_Avoid_: quota, slots, concurrency cap

**Sandbox backend**:
Where the Sandboxes of an Instance run: a Docker daemon on the Instance host or on a remote Docker host, a hosted sandbox service, a Sandbox service, or a folder on the Instance host for development.
_Avoid_: runner, executor, provider

**Sandbox driver**:
The code of one Sandbox backend that works on its platform: it starts a Sandbox, finds it, reads back its network, runs a command, reads and writes a file, and destroys the Sandbox. The retries and keep-alives of the platform stay in it. The Sandbox lifecycle calls it. A new Sandbox backend is one file, with its Sandbox driver and what the backend knows about the Instance config, and one entry in the list of Sandbox backends.
_Avoid_: adapter, plugin, provider

**Sandbox lifecycle**:
The steps that create, open, destroy and check a Sandbox, written once over a Sandbox driver. It sets the order of the steps: the network read-back, the ready marker that create writes last, and the destroy of a Sandbox when a step fails or the Sandbox reports the wrong network. A Sandbox with no ready marker is half-made: open does not give it, and create destroys it and starts again.
_Avoid_: sandbox manager, orchestrator

**Sandbox service**:
An HTTP service that creates, runs and destroys Sandboxes for the `remote` Sandbox backend. It answers the Remote Sandbox protocol. The Operator chooses the service.
_Avoid_: sandbox provider, sandbox API, runner

**Steward instructions**:
The text that tells the Steward how to work in one Repo. It comes from the Steward instructions file `.open-ship/steward.md` and the project's agent instruction files `AGENTS.md` and `CLAUDE.md` on the base branch.
_Avoid_: steward skill, house rules

## Approvals

**Policy**:
The approvals file in a Repo that says who must approve a change to which paths. A Repo can have one Policy in its root and Nested Policies in folders.
_Avoid_: CODEOWNERS, approval config

**Nested Policy**:
A Policy in a folder below the Repo root. For a file in that folder, the nearest Policy with a Rule that applies decides, and a Rule of a higher Policy counts only when it inherits.
_Avoid_: sub-policy, folder policy

**Default Policy**:
The Policy that the Instance config gives to each connected Repo whose default branch has no root Policy file. A root Policy file replaces it completely. The Nested Policies of the Repo apply below it, as below a root Policy file.
_Avoid_: org policy, fallback policy

**Governing Policies**:
The Policies that apply to a pull request: the root Policy (or the Default Policy) and the Nested Policies in the folders above its changed files, read from the default branch.
_Avoid_: applicable policies, effective policy

**Rule reach**:
The changed files for which a Rule can count. A Rule can count for a file when its paths match the file and no nearer Policy decides the file. A Rule that inherits can count under a nearer Policy too. Before Open Ship reads a condition, a nearer Rule takes a file away only when it surely applies. A Rule surely applies when it has a Verdict and no condition.
_Avoid_: reached Rule, matching Rule

**Rule**:
One entry in a Policy: a purpose, the paths it matches, an optional condition, a Verdict and optional overrides. A Rule that only runs advisory Classifiers has no Verdict.
_Avoid_: policy entry, clause

**Verdict**:
What a Rule asks for: what Open Ship may do (approve, comment or block), the Seats that people must fill, and how old an approval or a Classifier answer may be before it stops counting (`max_age`).
_Avoid_: decision, outcome

**Local**:
A named part of a Rule (its paths, condition, Verdict, overrides or advisory Classifiers) that a Policy writes once and that Rules copy with `use`.
_Avoid_: variable, template, anchor

**Seat**:
One approval that a Rule requires, taken from a People list.
_Avoid_: reviewer slot, approval count

**People list**:
The set of people and bots who can fill a Seat.
_Avoid_: group, team list

**Classifier**:
A question about a pull request, with typed answers that Rules can read. A model answers a custom Classifier. The built-in Classifier `open-ship/code_review` reads the Review result, and the built-in Diff Classifier `open-ship/diff` compares the diff of a push with the diff of the earlier head commit.
_Avoid_: check, judge, LLM rule

**Classifier run**:
A Run that gets one Classifier answer for one head commit and one set of Classifier input values. A Classifier with the `findings` or `comment` tool can also post its Findings or one comment on the pull request, except on a fork pull request or for an author without write access. In Observe mode, it posts no comment.
_Avoid_: classification

**Classifier input**:
A value that a Rule gives a Classifier in a call, such as `depth` in `repo/change_risk(depth=3)` or `level` in `open-ship/code_review(level=deep)`. Each different set of input values is its own Classifier run, unless the input's merge joins the calls into one run.
_Avoid_: parameter, argument

**Reuse**:
A Rule setting that keeps approvals and Classifier answers from an earlier head commit after a push, when its condition is true.
_Avoid_: carry-over, sticky approval

**Finding resolution**:
A person closes an open Finding with a Command, with no code change. The Command names the Finding by its ID, such as `f-1a2b3c4d`, which each Finding shows. It counts for Approvals only when the Policy names that person, in `findings.resolution` on the Rule.
_Avoid_: dismissal, waiver

**Merge queue stamp**:
The Approvals Check that Open Ship posts on a merge queue commit, from the Approvals Checks of the pull requests in that commit.
_Avoid_: queue approval

**Policy change Run**:
A Run that a push to the default branch starts when the push adds, changes or removes a Policy file or a Classifier definition. It sets the Approvals Check of each open pull request to wait, then evaluates each of those pull requests again with the new Policy, one at a time.
_Avoid_: re-evaluation, policy refresh

**Observe mode**:
A Policy state in which Approvals reports what it would ask for, but its Check never blocks and Open Ship never approves.
_Avoid_: dry run, shadow mode

**Enforce mode**:
A Policy state in which the Approvals Check passes or fails on the Policy result.
_Avoid_: live mode

**Withheld**:
The Approvals Check result of a pull request whose head commit is also the head commit of another open pull request. One approval of a commit would count for each of them, so Open Ship does not evaluate the Policy and does not approve until only one open pull request has that head commit.
_Avoid_: blocked, duplicate
