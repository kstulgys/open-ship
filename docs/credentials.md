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

- **Subscription sign-in**. Open Ship uses a model subscription that you already pay for. Read the terms risk below first.

### Sign in to a model subscription

> **Terms risk.** Anthropic's consumer terms limit how Claude Pro/Max sign-ins can be used in third-party and automated tools. Other providers have similar rules for their consumer plans. Open Ship is an automated service on a server, so a Subscription sign-in can break those terms, and the provider can then limit or close your account. When that risk matters to you, use an API key.

1. Set `OPEN_SHIP_SIGN_IN_KEY` to a long random secret, for example the output of `openssl rand -base64 32`. This key encrypts the sign-ins on the data volume. Keep it with your other secrets. To use a different variable, set `sign_in_key_env` in the Instance config.
2. Run the login command with the same Instance config and environment as `serve`. With Docker Compose, run `docker compose run --rm open-ship login <provider>`. In a running container, run `docker exec -it <container> node /app/src/cli.ts login <provider>`.

   ```sh
   open-ship login anthropic --config open-ship.yml
   ```

   | Provider | Subscription | On a server without a browser |
   |---|---|---|
   | `anthropic` | Claude Pro/Max | Choose "Copy code login", open the URL on any computer, and paste the code. |
   | `openai-codex` | ChatGPT Plus/Pro (Codex) | Choose the device code login, and enter the code at the URL it shows. |
   | `github-copilot` | GitHub Copilot | Leave the Enterprise domain blank for github.com, then enter the device code. |
   | `openrouter` | OpenRouter | Open the URL, then paste the URL that your browser was sent to. This stores an OpenRouter API key. |

   The maintainers tested Open Ship with these 4 providers. `login` also accepts the other OAuth providers of pi-ai.

3. Name the sign-in in the Instance config, and map a Model role to it. The provider of the Model role must be the provider of the sign-in.

   ```yaml
   credentials:
     claude:
       type: subscription
       provider: anthropic
   model_roles:
     lens:
       provider: anthropic
       model: claude-haiku-4-5
       credential: claude
   ```

4. Run `open-ship check-config`.

The sign-ins are in `<data_dir>/sign-ins.enc`, encrypted with AES-256-GCM. When an access token expires, Open Ship refreshes it before the next model call and writes the new token under a lock, so Runs at the same time refresh it once. The Instance does not start when the config names a Subscription sign-in and the key variable is not set, when the key cannot decrypt the file, or when no sign-in is stored for the provider. If you lose the key, delete the file and sign in again.

### Personal sign-ins

With Personal sign-ins, each Member connects their own model subscription on the dashboard. The Member who causes a Run is its Payer, and the Payer's subscription pays for the Run:

- A Review that a Member asks for with `@open-ship review`: the commenter. After `@open-ship review always`, the commenter also pays for the Reviews on later pushes.
- A Steward session: the person who added the `open-ship-steward` label or commented `@open-ship steward`, for every round of the session. An instruction from another person does not change the Payer.
- An automatic Review, a Review that a Policy starts for `open-ship/code_review`, a custom Classifier run, and a Steward session that the Repo config starts: the person who opened the pull request.

A pull request that a bot opened gives no Payer to these automatic Runs. Runs with no Payer, and Runs whose Payer has no working Personal sign-in, use the fallback (see [Fallback](#fallback) below): by default the Instance Credential of each Model role. A Run keeps its Payer until it ends, also after a restart.

> **Terms risk.** When an automated service uses a consumer subscription, this can break the terms of the provider, also when each person pays only for their own work. The "My sign-in" page tells each Member this before they connect.

1. Turn on the dashboard (see [Dashboard](dashboard.md#dashboard)). Members connect their sign-ins there.
2. Set the sign-in key, as for a Subscription sign-in: `OPEN_SHIP_SIGN_IN_KEY`, or the variable that `sign_in_key_env` names. The same key encrypts the Personal sign-ins.
3. Add `personal_sign_ins` to the Instance config. Give each Model role that Personal sign-ins pay for a `personal` map: for each provider, the model that the role calls on a sign-in of that provider.

   ```yaml
   personal_sign_ins: {}
   model_roles:
     lens:
       provider: anthropic
       model: claude-haiku-4-5
       credential: anthropic
       personal:
         anthropic: claude-haiku-4-5
         openai-codex: gpt-5.6-luna
   ```

4. Run `open-ship check-config`.

The `personal` map accepts only providers whose sign-in works from a server: `anthropic` (the Member pastes a code), `openai-codex` and `github-copilot` (device codes). The Instance does not start when `personal_sign_ins` is set and the `dashboard` block or the key variable is missing, or when a `personal` map names an unknown provider or model, or a provider with no such sign-in. A Model role with no model for the provider of the Payer's sign-in uses the fallback: with `instance`, its calls use the Instance Credential of the role, and the Spend limits apply to the Run; with `none`, the Run does not start (see [Fallback](#fallback)).

A Member opens "My sign-in" on the dashboard (`/me/sign-in`) and selects a provider. The page offers only the providers that the `personal` maps name. Each provider has its own sign-in flow:

| Provider | Subscription | Flow on "My sign-in" |
| --- | --- | --- |
| `anthropic` | Claude Pro/Max | Paste a code. The page links to the sign-in page of Anthropic. Sign in there, copy the code that Anthropic shows, and paste it into the field on the page. |
| `openai-codex` | ChatGPT Plus/Pro | Device code. The page shows a code and a URL. Open the URL, sign in, and enter the code. The page reloads until the provider accepts the code. |
| `github-copilot` | GitHub Copilot | Device code, as for `openai-codex`. The sign-in is for github.com. |

When the sign-in is complete, the page shows the provider, the time of connection and the state. A Member has one sign-in flow at a time: the page refuses a second flow until the first one ends. "Cancel the sign-in" stops a flow. Open Ship cancels a flow that waits more than 15 minutes. A restart of the Instance stops a sign-in that is not complete, and the Member must start it again. A new connection replaces the earlier one, also when it is for a different provider. "Disconnect" deletes the Member's sign-in file and cancels a sign-in flow that is in progress. The Runs that start after this use the fallback. These requests are the only writes of the dashboard: each one needs the session cookie and a CSRF token of that session.

Each Member's sign-in is in its own file, `<data_dir>/personal-sign-ins/<login>.enc`, named by the lower-case GitHub login. The format and the lock are the same as for `sign-ins.enc`, so a refresh for one Member never blocks the sign-in of another. The Operator holds the key and can decrypt every Personal sign-in. A Member whose GitHub login changes must connect again. Model calls stay in the Instance process, so the Sandbox never gets a Personal sign-in.

Each Run shows who paid for its model calls, in a payer line: "Paid by @<login> (<provider> subscription)" when a Personal sign-in paid, "Instance Credential" when the Instance Credential paid, or "Not paid: …" when the fallback is `none` and the Run did not start. The line is in the Check details of a Review, in the comments of a Steward session, beside each Classifier answer in the Approvals Check, and on the Run page of the dashboard. On the Spend page, "My Spend" shows the tokens that your own Personal sign-in paid for in the month, by Agent and Repo.

#### Fallback

`personal_sign_ins.fallback` sets what happens when the Payer of a Run has no working Personal sign-in, and when a Run has no Payer (for example, a pull request that a bot opened):

- `instance` (the default): the Instance Credential of each Model role pays.
- `none`: the Instance Credential never pays. The Run does not start and makes no model call. Open Ship posts one comment on the pull request that names the Payer and links to "My sign-in". The Review Check ends neutral with the same text. A Steward session posts only the comment. For Classifier runs, Open Ship posts one comment for each head commit, and the Approvals Check shows the Classifier as `error`. With no Payer, the comment says that no Member pays for the Run. A Run also does not start when the Payer's sign-in works but one of its Model roles has no model for the provider of that sign-in; then the comment names that role.

```yaml
personal_sign_ins:
  fallback: none
```

The link in the comment is `<public_url>/me/sign-in`. Set `dashboard.public_url`, or the comment has only the path `/me/sign-in`.

#### When the provider rejects a sign-in

The provider can reject a Personal sign-in, for example when the Member signed out of all sessions, or when another program used the same refresh token. Open Ship counts a refresh as rejected only when the provider answers with the OAuth error `invalid_grant`, `refresh_token_reused`, `invalid_token` or `unauthorized_client`, or with HTTP 401. Then the Run ends: Open Ship posts one comment that names the Member and links to "My sign-in", and the Check of a Review ends neutral. "My sign-in" shows the state `needs reconnect`. Until the Member connects again, the Runs of that Member use the fallback.

To fix this, the Member opens "My sign-in" and connects the subscription again. Do not use the same sign-in in a second program, such as a local agent: Codex refresh tokens change at each refresh, so one of the two programs loses its sign-in.

A usage limit of the plan, and any other refresh error (for example a bare HTTP 400 or 403, or a timeout), does not change the state. The Run reports the provider error as it reports other model errors, and the Review Check says that the Review did not finish.

When a model call fails, the Review Check and the Steward comment name the error: its class (for example `Authentication error` or `Rate limit error`) and the provider message. Open Ship removes anything that looks like a key, a token or a password from the message before it posts it. Run `check-config` to test each Credential.

#### List and remove Personal sign-ins

Use these commands in a shell on the Instance host. They need the sign-in key variable.

```sh
open-ship personal-sign-ins list --config open-ship.yml
open-ship personal-sign-ins remove <login> --config open-ship.yml
```

`list` prints one line for each Member who has a Personal sign-in: the login, the provider, the time of connection (ISO 8601, UTC) and the state (`working` or `needs-reconnect`). It prints no token.

`remove` deletes the Personal sign-in of a Member, for example when a person leaves the team. A running Instance sees the change at once: the next Run of that Member pays as for a Member with no Personal sign-in. `remove` exits with code 1 when the Member has no Personal sign-in.

Both commands also work when the Instance config has no `personal_sign_ins`, so you can remove the files after you turn Personal sign-ins off. With Docker Compose, run `docker compose run --rm open-ship personal-sign-ins list`.

## Spend limits

Open Ship records the Spend of each model call in `<data_dir>/spend.sqlite`: the tokens and the estimated cost in US dollars, against the Run, the Agent, the Repo and the calendar month (UTC). The cost comes from the price list of the model in pi-ai. A call on a Subscription sign-in records tokens and no cost, so it never counts toward a Spend limit. A call on a Personal sign-in also records tokens and no cost, and the login of the Payer. The Spend limits do not stop a Run that a Personal sign-in pays for, unless one of its Model roles has no model for the provider of that sign-in: with `fallback: instance`, that role's calls use the Instance Credential, so the Spend limits apply to the Run.

Two kinds of limit apply, both in US dollars:

- `spend_limit` in the Instance config: the most Spend for the whole Instance in one calendar month. When it is reached, all Agents stop.
- `spend_limits` in the Repo config: the most Spend for each Agent in the Repo in one calendar month (`review`, `steward`, `approvals`), and the most Steward Spend for one pull request over all of its Steward sessions (`steward_per_pull_request`).

A limit is reached when the Spend is at the limit or above it, so a limit of 0 turns the Agent off. Open Ship records the Spend after each model response, and checks the limits before a Run starts, between the steps of a Run and after each model response. A model response that reaches a limit is the last one: the agent does not make its next model call. A Run at a limit stops and posts a short comment on the pull request that names the limit. A Steward session is different at a monthly limit (`spend_limit` or `spend_limits.steward`): it does not end, it is Paused (see [Turn on the Steward in a Repo](steward.md#turn-on-the-steward-in-a-repo)). `steward_per_pull_request` ends the session. A Classifier run posts no comment of its own. The Classifier has the result `error`, and the Approvals results comment shows it. When the limit stopped a Classifier run that had started, the results comment also names the limit. A Review that stops completes its Check as neutral, with the title "Stopped: Spend limit reached". The monthly totals start again at 0 on the first day of each month (UTC). A model call that is in progress when a limit is reached ends before the Run stops, so the Spend can go a little above the limit.

Before a Review starts, Open Ship also compares the Spend left under each limit that applies (`spend_limit` and `spend_limits.review`) with the expected cost of one Review: the mean cost of the last 10 completed Reviews of the same Review level in the Repo. When the Spend left is lower, the Review does not start, so it cannot stop halfway at the limit. Its Check completes as neutral with the title "Skipped: Spend left is below the cost of one Review", and Open Ship posts one comment that names the limit. Only Reviews that ran their Lenses count toward the expected cost: a reused Review, a stopped Review and a Review with no cost (a Personal or Subscription sign-in paid for all of it) do not. A Repo with no earlier Review at that Review level has no expected cost, and its Review starts as before. A Review that a Personal sign-in pays for in full is never skipped. A request that starts no Review is not compared and is never skipped: a webhook that GitHub sends again, an event for a head commit whose Review already ran, `@open-ship review` while a Review of the head commit runs, and a push whose unchanged diff reuses the earlier Review, which costs nothing. Re-running the Skipped Check starts the Review again on the Review Check of the head commit, and Open Ship compares the Spend left with the expected cost again. When a Policy starts a Review for `open-ship/code_review` and Open Ship skips it, the Classifier has no result.
