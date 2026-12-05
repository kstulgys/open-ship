# Credentials and Spend

## Credentials

A Credential pays for model calls. There are two types:

- **API key** (recommended). Name the environment variable that holds the key:

  ```yaml
  credentials:
    anthropic:
      type: api_key
      env: ANTHROPIC_API_KEY
  ```

- **Subscription sign-in**. Open Ship uses a model subscription that you already pay for. Read the warning about the provider terms in [Sign in to a model subscription](credentials/subscription-sign-in.md) first.

A subscription can pay in one of two ways:

- [Sign in to a model subscription](credentials/subscription-sign-in.md): one subscription pays for the model calls of the Instance.
- [Personal sign-ins](credentials/personal-sign-ins.md): each Member's own subscription pays for the Runs that the Member causes.

## Spend limits

Open Ship records the Spend of each model call in the Instance, in the Rivet engine of the Instance stack. The Spend is the tokens and the estimated cost in US dollars. Open Ship records it against the Run, the Agent, the Repo and the calendar month (UTC). The cost comes from the price list of the model in pi-ai. A call on a Subscription sign-in records tokens and no cost, so it never counts toward a Spend limit. A call on a Personal sign-in also records tokens and no cost, and the login of the Payer. The Spend limits do not stop a Run that a Personal sign-in pays for. The exception is a Run with a Model role that has no model for the provider of that sign-in. With `fallback: instance`, the calls of that role use the Instance Credential, so the Spend limits apply to the Run.

Two kinds of limit apply, both in US dollars:

- `spend_limit` in the Instance config: the most Spend for the whole Instance in one calendar month. When it is reached, all Agents stop.
- `spend_limits` in the Repo config: the most Spend for each Agent in the Repo in one calendar month (`review`, `steward`, `approvals`), and the most Steward Spend for one pull request over all of its Steward sessions (`steward_per_pull_request`).

A limit is reached when the Spend is at the limit or above it, so a limit of 0 turns the Agent off. Open Ship records the Spend after each model response, and checks the limits before a Run starts, between the steps of a Run and after each model response. A model response that reaches a limit is the last one: the agent does not make its next model call. A Run at a limit stops and posts a short comment on the pull request that names the limit. A Steward session is different at a monthly limit (`spend_limit` or `spend_limits.steward`): it does not end, it is Paused (see [Turn on the Steward in a Repo](steward.md#turn-on-the-steward-in-a-repo)). `steward_per_pull_request` ends the session. A Classifier run posts no comment of its own. The Classifier has the result `error`, and the results comment shows it. When the limit stopped a Classifier run that had started, the results comment also names the limit. A Review that stops completes its Check as neutral, with the title "Stopped: Spend limit reached". The monthly totals start again at 0 on the first day of each month (UTC). A model call that is in progress when a limit is reached ends before the Run stops, so the Spend can go a little above the limit.

A model provider can also refuse a model call with HTTP 402 (payment required). For example, the account that pays for the calls can reach its own limit or have no credit. Open Ship then stops the Run, as at a monthly Spend limit. Open Ship does not try the call again until the next event, also when the error text looks temporary. It reads the 402 from the HTTP status when the provider gives the status. Otherwise it reads the 402 from the error text. A Review completes its Check as neutral, with the title "Stopped: model payment limit reached". A Steward session is Paused. A Classifier run has the result `error`, and Open Ship posts one comment on the pull request for each head commit. Each message says that the model payment limit is reached. No message names the provider. Open Ship tries the call again after other provider errors, such as 429 and 5xx.

Before a Review starts, Open Ship also compares the Spend left under each limit that applies (`spend_limit` and `spend_limits.review`) with the expected cost of one Review: the mean cost of the last 10 completed Reviews of the same Review level in the Repo. When the Spend left is lower, the Review does not start, so it cannot stop halfway at the limit. Its Check completes as neutral with the title "Skipped: Spend left is below the cost of one Review", and Open Ship posts one comment that names the limit. Only Reviews that ran their Lenses count toward the expected cost: a reused Review, a stopped Review and a Review with no cost (a Personal or Subscription sign-in paid for all of it) do not. A Repo with no earlier Review at that Review level has no expected cost, and its Review starts as before. A Review that a Personal sign-in pays for in full is never skipped. A request that starts no Review is not compared and is never skipped: a webhook that GitHub sends again, an event for a head commit whose Review already ran, `@open-ship review` while a Review of the head commit runs, and a push whose unchanged diff reuses the earlier Review, which costs nothing. Re-running the Skipped Check starts the Review again on the Review Check of the head commit, and Open Ship compares the Spend left with the expected cost again. When a Policy starts a Review for `open-ship/code_review` and Open Ship skips it, the Classifier has no result.
