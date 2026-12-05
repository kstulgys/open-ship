# 06: Who pays and how much

This tutorial puts a ceiling on what the Instance from [tutorial 01](01-first-review.md) costs in a month, and lets each Member pay for their own Runs. You set an Instance Spend limit and Repo Spend limits for `acme/app`. Then you turn on the dashboard, and read what each Agent cost on its Spend and Review pages. Last, you turn on Personal sign-ins. A Member connects their own model subscription, and their subscription pays for the Runs that they cause. With `fallback: none`, the Instance Credential never pays.

## Before you start

- The Instance from [tutorial 01](01-first-review.md), with at least one Review on a pull request in `acme/app`. The GitHub App must be installed on the organization `acme`. The dashboard uses it to check that each person who signs in is a member of `acme`.
- The clone of [tutorial 01](01-first-review.md), with `open-ship.yml`, `.env` and `.alchemy/`. Change the Instance config as in [Change the Instance config](../hosting.md#change-the-instance-config): edit `open-ship.yml` or `.env`, run `bun src/cli.ts check-config --skip-sandbox`, then run `bun alchemy deploy --stage prod`.
- Membership of the organization `acme`, and write access to `acme/app`.
- A Claude Pro or Max subscription, for the Personal sign-in in step 6.

## Steps

1. Set the Instance Spend limit. In `open-ship.yml`, add `spend_limit`. It is the most US dollars that the whole Instance can spend in one calendar month (UTC).

   ```yaml
   # open-ship.yml (part): add spend_limit, keep the other lines
   spend_limit: 100
   ```

   Check the config, then deploy the Instance stack (see [Change the Instance config](../hosting.md#change-the-instance-config)):

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   bun alchemy deploy --stage prod
   ```

   When the limit is reached, all Agents stop until the first day of the next month. A Run that stops posts a comment on the pull request that names the limit.

   **Done when:** the deploy ends with `Done:`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`. For an amount that is not a number, `check-config` exits with code 1 and prints `spend_limit: must be a number of US dollars, 0 or more`.

2. Set the Repo Spend limits. In `acme/app`, open a pull request that adds `spend_limits` to `.open-ship/config.yml` (create the file when the Repo has none). `review` and `steward` limit the Spend of one Agent in the Repo for one month. `steward_per_pull_request` limits the Steward Spend on one pull request over its whole life. [Spend limits](../credentials.md#spend-limits) gives the other limits.

   ```yaml
   # .open-ship/config.yml (part): add spend_limits, keep the other keys
   spend_limits:
     review: 40
     steward: 40
     steward_per_pull_request: 5
   ```

   Merge the pull request. Open Ship reads the Repo config from the base branch.

   **Done when:** the `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/config.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/config.yml` in this pull request is valid (at <sha>). `` The default branch of `acme/app` has the `spend_limits` lines.

3. Turn on the dashboard. In `open-ship.yml`, add the `dashboard` block with the Fly domain of the Instance. `client_id` is the client ID of the GitHub App: `setup` in tutorial 01 wrote it to `data/github-app/app.json` in the clone. `GITHUB_CLIENT_SECRET` is the client secret that tutorial 01 added to `.env`. `setup` also added `https://<app>.fly.dev/auth/callback` to the app as its callback URL.

   ```yaml
   # open-ship.yml (part): add the dashboard block, keep the other lines
   dashboard:
     organization: acme
     public_url: https://<app>.fly.dev
     client_id: Iv1.0123456789abcdef
     client_secret_env: GITHUB_CLIENT_SECRET
   ```

   Check the config, then deploy the Instance stack (see [Change the Instance config](../hosting.md#change-the-instance-config)):

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   bun alchemy deploy --stage prod
   ```

   Open `https://<app>.fly.dev/`, and sign in with GitHub.

   **Done when:** the page **Pull requests** lists the Review from tutorial 01, and the avatar menu at the top of the page shows `Signed in with GitHub as <login>`. The page **Membership not confirmed** means that the GitHub App is not installed on the organization `acme`.

4. Select **AI spend** at the top of the dashboard, then **Reviews**. The AI spend page gives the Spend of one month as a total, then the Spend of each Agent in each Repo. The Reviews page gives the Reviews of each Repo for one month, their Findings by Severity and the average cost of one Review. The arrows beside the month name select the earlier and the later month. The current month has no arrow to a later month.

   **Done when:** the page **AI spend** has a row for `acme/app` with a cost in the `Review` column. The page **Reviews** has a row for `acme/app` with 1 or more in the `Reviews` column.

5. Turn on Personal sign-ins. Make a long random secret, and add it to `.env` as `OPEN_SHIP_SIGN_IN_KEY`. The deploy below gives it to the Instance.

   ```sh
   echo "OPEN_SHIP_SIGN_IN_KEY=$(openssl rand -base64 32)" >> .env
   ```

   The key encrypts the Personal sign-ins in the data folder. Keep it with your other secrets. In `open-ship.yml`, add `personal_sign_ins`, and give the `lens` Model role a `personal` map. The map names the model that the role calls for each provider of a Personal sign-in. The `verifier` and `steward` roles use the `lens` role, because this Instance config does not map them. Your Instance config can map more Model roles, such as `classifier` from tutorial 05. Give each one a `personal` map too.

   ```yaml
   # open-ship.yml (part): add personal_sign_ins and the personal map of lens, keep the other lines
   personal_sign_ins: {}
   model_roles:
     lens:
       personal:
         anthropic: claude-haiku-4-5
   ```

   Check the config, then deploy the Instance stack (see [Change the Instance config](../hosting.md#change-the-instance-config)):

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   bun alchemy deploy --stage prod
   ```

   > When an automated service uses a consumer subscription, this can break the terms of the provider. This is also true when each person pays only for their own work. Read [Sign in to a model subscription](../credentials/subscription-sign-in.md) before you turn Personal sign-ins on. The "My AI subscription" page tells each Member this before they connect.

   **Done when:** the top of the dashboard shows **My AI subscription**. The page **My AI subscription** shows **Not connected** and says `You have not connected an AI subscription. Until you do, the AI account of this Open Ship pays for the Runs that you cause.` When `.env` has no `OPEN_SHIP_SIGN_IN_KEY`, `check-config` exits with code 1 and prints `sign_in_key_env: the environment variable OPEN_SHIP_SIGN_IN_KEY is not set; it holds the key of the Personal sign-ins`. Fix it before you deploy.

6. Connect your Personal sign-in. On **My AI subscription**, select **Connect Anthropic (Claude Pro/Max)**. Select **Open the sign-in page**, and sign in to Anthropic. Copy the code that Anthropic shows, paste it into the field `Paste the code Anthropic shows after you sign in:`, and select **Send**.

   **Done when:** the card **Your AI subscription** shows **Connected** and the provider `Anthropic (Claude Pro/Max)`.

7. See who pays. Open a new pull request in `acme/app`. You opened it, so you are the Payer of its automatic Review, and your Personal sign-in pays for it. [Personal sign-ins](../credentials/personal-sign-ins.md) gives the Payer of each kind of Run. The Spend limits do not count the Spend that a Personal sign-in pays for.

   **Done when:** the details of the `Open Ship Review` Check of the pull request show `Paid by @<login> (anthropic subscription)`, and the Run page on the dashboard shows `Paid by the Anthropic (Claude Pro/Max) subscription of @<login>.` On the AI spend page, **Paid by your AI subscription** shows the tokens that your Personal sign-in paid for.

8. Stop the Instance Credential from paying. With the default fallback `instance`, the Instance Credential pays for each Run whose Payer has no working Personal sign-in. It also pays for each Run with no Payer, such as on a pull request that a bot opened. With `fallback: none`, these Runs do not start. With `fallback: payer` and `fallback_payer: <login>`, the Personal sign-in of that one Member, the Fallback Payer, pays for these Runs, and the payer line ends with `Fallback Payer` (see [Fallback](../credentials/personal-sign-ins.md#fallback)). This tutorial uses `none`. Set the fallback in `open-ship.yml`.

   ```yaml
   # open-ship.yml (part): set the fallback of personal_sign_ins, keep the other lines
   personal_sign_ins:
     fallback: none
   ```

   Check the config, then deploy the Instance stack (see [Change the Instance config](../hosting.md#change-the-instance-config)):

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   bun alchemy deploy --stage prod
   ```

   To see the result, select **Disconnect** on **My AI subscription**, and open a new pull request in `acme/app`.

   **Done when:** the `Open Ship Review` Check has the title `Not started: no Personal sign-in pays`, and the pull request has the comment `**Open Ship** did not start this Review: @<login> has no working Personal sign-in, and on this Instance only Personal sign-ins pay for Runs. @<login>, connect your subscription on My AI subscription, then start the Run again: https://<app>.fly.dev/me/sign-in`. Then connect your sign-in again as in step 6, and comment `@open-ship review` on the pull request. The new Review shows `Paid by @<login> (anthropic subscription)`.

## What you have now

The Instance spends at most $100 in a month, and the Agents in `acme/app` have their own Spend limits. The dashboard shows what each Agent cost, in each Repo and month. Each Member pays for the Runs that they cause with their own subscription, and a Run that no Personal sign-in pays for does not start.

## Next

- [Credentials and Spend](../credentials.md#spend-limits): how Open Ship counts Spend, when a Review is skipped, and what a Paused Steward session is.
- [Personal sign-ins](../credentials/personal-sign-ins.md): the Payer of each kind of Run, the providers that a `personal` map accepts, and the [Fallback](../credentials/personal-sign-ins.md#fallback). It also tells what happens to a rejected sign-in, and how an Operator lists and removes Personal sign-ins.
- [Dashboard](../dashboard.md): the pull requests list, the live view, and the dashboard sign-in.
- [07: Let each team own its folder](07-nested-policies.md): the next tutorial.
