# Personal sign-ins

With Personal sign-ins, each Member connects their own model subscription on the dashboard. The Member who causes a Run is its Payer, and the Payer's subscription pays for the Run:

- A Review that a Member asks for with `@open-ship review`: the commenter. With the re-run button of the Review Check: the person who selected it. After `@open-ship review always`, the commenter also pays for the Reviews on later pushes.
- A Steward session: the person who added the `open-ship-steward` label or commented `@open-ship steward`, for every round of the session. An instruction from another person does not change the Payer.
- An automatic Review, a Review that a Policy starts for `open-ship/code_review`, a custom Classifier run, and a Steward session that the Repo config starts: the person who opened the pull request.

A pull request that a bot opened gives no Payer to these automatic Runs. Runs with no Payer, and Runs whose Payer has no working Personal sign-in, use the fallback (see [Fallback](#fallback) below): by default the Instance Credential of each Model role, or the Personal sign-in of the Fallback Payer with `fallback: payer`. A Run keeps its Payer until it ends, also after a restart.

> [!WARNING]
> When an automated service uses a consumer subscription, this can break the terms of the provider, also when each person pays only for their own work. The "My AI subscription" page tells each Member this before they connect.

1. Turn on the dashboard (see [Dashboard](../dashboard.md)). Members connect their sign-ins there.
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

The `personal` map accepts only providers whose sign-in works from a server: `anthropic` (the Member pastes a code), `openai-codex` and `github-copilot` (device codes). The Instance does not start when `personal_sign_ins` is set and the `dashboard` block or the key variable is missing, or when a `personal` map names an unknown provider or model, or a provider with no such sign-in. A Model role with no model for the provider of the Payer's sign-in uses the fallback: with `instance`, its calls use the Instance Credential of the role, and the Spend limits apply to the Run; with `none`, the Run does not start; with `payer`, the Personal sign-in of the Fallback Payer pays (see [Fallback](#fallback)).

A Member opens "My AI subscription" on the dashboard (`/me/sign-in`) and selects a provider. The page offers only the providers that the `personal` maps name. Each provider has its own sign-in flow:

| Provider | Subscription | Flow on "My AI subscription" |
| --- | --- | --- |
| `anthropic` | Claude Pro/Max | Paste a code. The page links to the sign-in page of Anthropic. Sign in there, copy the code that Anthropic shows, and paste it into the field on the page. |
| `openai-codex` | ChatGPT Plus/Pro | Device code. The page shows a code and a URL. Open the URL, sign in, and enter the code. The page reloads until the provider accepts the code. |
| `github-copilot` | GitHub Copilot | Device code, as for `openai-codex`. The sign-in is for github.com. |

The page shows the state of the Member's Personal sign-in first: Connected (with the provider and the time of the connection), Not connected, or Needs reconnect. Under the state, it says what pays for the Runs that the Member causes until the Member connects, as the fallback sets it. A flow in progress shows as one card with its steps and Cancel; a failed flow shows its error and Close. While a flow is in progress, the page offers no other provider. Disconnect says what pays after it. The page uses plain words for the terms of this page: a Personal sign-in is "your AI subscription", the Fallback Payer is "the backup subscription", and the Instance Credential is "the AI account of this Open Ship".

When the sign-in is complete, the page shows the provider, the time of connection and the state. A Member has one sign-in flow at a time: the page refuses a second flow until the first one ends. "Cancel" stops a flow. Open Ship cancels a flow that waits more than 15 minutes. A restart of the Instance stops a sign-in that is not complete, and the Member must start it again. A new connection replaces the earlier one, also when it is for a different provider. "Disconnect" deletes the Member's sign-in file and cancels a sign-in flow that is in progress. The Runs that start after this use the fallback. These requests are the only writes of the dashboard: each one needs the session cookie and a CSRF token of that session. With [sign-in through a trusted proxy](../dashboard.md#sign-in-through-a-trusted-proxy), each one needs the signed header of the proxy and a CSRF token of that login. That token stops working after one hour.

Each Member's sign-in is in its own file, `<data_dir>/personal-sign-ins/<login>.enc`, named by the lower-case GitHub login. The format and the lock are the same as for `sign-ins.enc`, so a refresh for one Member never blocks the sign-in of another. The Operator holds the key and can decrypt every Personal sign-in. A Member whose GitHub login changes must connect again. Model calls stay in the Instance process, so the Sandbox never gets a Personal sign-in.

Each Run shows who paid for its model calls, in a payer line: "Paid by @<login> (<provider> subscription)" when a Personal sign-in paid, "Paid by @<login> (<provider> subscription, Fallback Payer)" when the Personal sign-in of the Fallback Payer paid, "Instance Credential" when the Instance Credential paid, or "Not paid: …" when the fallback is `none` or `payer` and the Run did not start. With `payer`, that line names the Fallback Payer: "Not paid: the Fallback Payer @<login> has no working Personal sign-in", or "Not paid: the Personal sign-in of the Fallback Payer @<login> has no model for the <role> role". The line is in the Check details of a Review, in the comments of a Steward session, beside each Classifier answer in the Approvals Check, and on the Run page of the dashboard. The Run page says it in the words of the dashboard: "Paid by the <provider> subscription of @<login>", with ", the backup subscription" for the Fallback Payer, "Paid by the AI account of this Open Ship" for the Instance Credential, or "Not paid: …". On the AI spend page, "Paid by your AI subscription" shows the tokens that your own Personal sign-in paid for in the month, by Agent and Repo. For the Fallback Payer, this includes the Runs that their sign-in paid for as Fallback Payer.

## Fallback

`personal_sign_ins.fallback` sets what happens when the Payer of a Run has no working Personal sign-in, and when a Run has no Payer (for example, a pull request that a bot opened):

- `instance` (the default): the Instance Credential of each Model role pays.
- `none`: the Instance Credential never pays. The Run does not start and makes no model call. Open Ship posts one comment on the pull request that names the Payer and links to "My AI subscription". The Review Check ends neutral with the same text. A Steward session posts only the comment. For Classifier runs, Open Ship posts one comment for each head commit, and the Approvals Check shows the Classifier as `error`. With no Payer, the comment says that no Member pays for the Run. A Run also does not start when the Payer's sign-in works but one of its Model roles has no model for the provider of that sign-in; then the comment names that role.

```yaml
personal_sign_ins:
  fallback: none
```

- `payer`: the Instance Credential never pays. The Personal sign-in of the Fallback Payer, the Member that `fallback_payer` names by GitHub login, pays for each Run that no other working Personal sign-in pays for: a Run whose Payer has no working Personal sign-in, a Run with no Payer, and a Run whose Payer's sign-in has no model for one of its Model roles. A Member with a working Personal sign-in that has a model for each Model role of the Run still pays for their own Runs. The Fallback Payer is then the Payer of the Run, and the Run keeps this Payer until it ends, also after a restart. The Spend limits do not count these Runs, the same as for other Personal sign-ins. There is no second fallback.

  When the Fallback Payer has no working Personal sign-in, a Run that needs the Fallback Payer does not start and makes no model call. Open Ship posts one comment that names the Fallback Payer and links to "My AI subscription": "@<fallback payer> is the Fallback Payer of this Instance and has no working Personal sign-in. @<fallback payer>, connect your subscription on My AI subscription, then start the Run again: <url>". The comment does not tell the Member who caused the Run to connect. The Review Check ends neutral with the same text. When the sign-in of the Fallback Payer works but one of the Model roles of the Run has no model for its provider, the comment names the Fallback Payer, the provider and the role. A Steward session posts only the comment. For Classifier runs, Open Ship posts one comment for each head commit, and the Approvals Check shows the Classifier as `error`.

  When the provider rejects the sign-in of the Fallback Payer, the Run ends with one comment that names the Fallback Payer (see [When the provider rejects a sign-in](#when-the-provider-rejects-a-sign-in)). "My AI subscription" shows Needs reconnect for the Fallback Payer. The later Runs that need the Fallback Payer do not start until the Fallback Payer connects again.

```yaml
personal_sign_ins:
  fallback: payer
  fallback_payer: alice
```

`fallback: payer` puts the load of the team on the plan of one Member. This breaks the terms of the provider more clearly than the use of one person (see [ADR 0004](../adr/0004-members-pay-with-own-subscriptions.md)). Name a Member only when that Member agrees to take this risk to their account. Open Ship compares `fallback_payer` with GitHub logins in lower case. The Instance does not start, and `check-config` fails, when `fallback: payer` has no `fallback_payer`, when `fallback_payer` is set with another fallback, or when `fallback_payer` is not a GitHub login.

With `fallback: payer`, "My AI subscription" tells a Member with no working Personal sign-in that the Fallback Payer pays for the Runs that they cause. It tells the Fallback Payer that their sign-in pays for each Run that no other Personal sign-in pays for, and that after Disconnect those Runs do not start.

With `fallback: none` or `payer`, the Instance needs no Instance Credential. A Model role on a built-in provider can leave out `credential`, and the Instance config can leave out the `credentials` block. Then only Personal sign-ins pay for model calls, and `check-config` makes no model call. With `fallback: instance`, each Model role on a built-in provider must name a Credential.

The link in the comment is `<public_url>/me/sign-in`. Set `dashboard.public_url`, or the comment has only the path `/me/sign-in`.

## When the provider rejects a sign-in

The provider can reject a Personal sign-in, for example when the Member signed out of all sessions, or when another program used the same refresh token. Open Ship counts a refresh as rejected only when the provider answers with the OAuth error `invalid_grant`, `refresh_token_reused`, `invalid_token` or `unauthorized_client`, or with HTTP 401. Then the Run ends: Open Ship posts one comment that names the Member and links to "My AI subscription", and the Check of a Review ends neutral. "My AI subscription" shows the state Needs reconnect. Until the Member connects again, the Runs of that Member use the fallback. With `fallback: payer`, the Member can be the Fallback Payer: then the comment names the Fallback Payer, and the Runs that need the Fallback Payer do not start until the Fallback Payer connects again.

To fix this, the Member opens "My AI subscription" and connects the subscription again. Do not use the same sign-in in a second program, such as a local agent: Codex refresh tokens change at each refresh, so one of the two programs loses its sign-in.

A usage limit of the plan, and any other refresh error (for example a bare HTTP 400 or 403, or a timeout), does not change the state. The Run reports the provider error as it reports other model errors, and the Review Check says that the Review did not finish.

When a model call fails, the Review Check and the Steward comment name the error: its class (for example `Authentication error` or `Rate limit error`) and the provider message. Open Ship removes anything that looks like a key, a token or a password from the message before it posts it. Run `check-config` to test each Credential.

## List and remove Personal sign-ins

On an Instance stack, run these commands in the clone, with the `RIVET_*` values of the stack (see [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer)) and the sign-in key variable in `.env`:

```sh
bun src/cli.ts personal-sign-ins list --config open-ship.yml
bun src/cli.ts personal-sign-ins remove <login> --config open-ship.yml
```

`list` prints one line for each Member who has a Personal sign-in: the login, the provider, the time of connection (ISO 8601, UTC) and the state (`working` or `needs-reconnect`). It prints no token.

`remove` deletes the Personal sign-in of a Member, for example when a person leaves the team. A running Instance sees the change at once: the next Run of that Member pays as for a Member with no Personal sign-in. `remove` exits with code 1 when the Member has no Personal sign-in.

Both commands also work when the Instance config has no `personal_sign_ins`, so you can remove the sign-ins after you turn Personal sign-ins off.
