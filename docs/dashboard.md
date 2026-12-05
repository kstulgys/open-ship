# Dashboard

The dashboard is a web page on the same port as the webhooks. It only reads, except for "My AI subscription" (see [Personal sign-ins](credentials/personal-sign-ins.md)). It shows:

- the pull requests (`/`): one row for each pull request, newest activity first, with a badge for each Agent that ran (the status of its newest Review, Steward session or Approvals evaluation), the Spend and a link to the pull request on GitHub. A Run with no pull request, such as a Policy change Run, is a row of its own. Each page groups the newest 50 Runs, with a link to the older Runs, so a pull request can show on two pages. The JSON answer lists the Runs of the page and gives the path of the next page in `next`;
- on the pull request page, the Findings of the newest Review by Severity, each with its file and line, then the Steward pushes with their commits ("Steward fixes"), then all the Runs of the pull request. The Run page of a Review shows its Findings in the same form, and the Run page of a Steward session its pushes under the same title;
- on the Run page of a Steward session, the setup script of each round: its exit code, its duration and the end of its output (see [The workspace of a round](steward.md#the-workspace-of-a-round));
- a live view of each Run ("Live activity" on the Run page). It has one card for each Lens, verifier or Steward round. A card shows each message of the model when it is finished, and a `Working` badge while the agent works. It folds the tool output until you open it. The live view shows no streamed partial text. The Run page opens with one sentence that names the Agent, the pull request, the status and the Spend of the Run, with the Run name under it;
- the AI spend page (`/spend`): the Spend of a calendar month (UTC) as one total, then by Repo with a column for each Agent. The totals count only the Repos you can read. A total with no cost (the calls of a Subscription sign-in or a Personal sign-in) shows as "Paid by subscription". The month picker names the month ("November 2026") between links to the earlier and the later month, each with its month name ("October 2026", or "Oct" on a phone), with the `month` parameter. The current month has no link to a later month;
- the Reviews page (`/review`): for each Repo you can read and each calendar month (UTC), the number of Reviews, the Findings by Severity, the Findings that a later Review resolved, and the average cost of one Review. A Review counts in the month when it started. A resolved Finding counts in the month of the Review that resolved its thread. The average cost counts only the Reviews with a cost, so a reused Review and a Review that a Personal or Subscription sign-in paid for in full do not count. The page gives the totals of the month, then the numbers of each Repo. Select the month as on the AI spend page. The JSON answer has the same numbers;
- with Personal sign-ins, the payer line of each Run, and on the AI spend page "Paid by your AI subscription": the tokens that your own Personal sign-in paid for.

To turn the dashboard on, add `dashboard` to the Instance config (see `open-ship.example.yml`):

```yaml
dashboard:
  organization: acme
  client_id: Iv1.0123456789abcdef        # from <data_dir>/github-app/app.json
  client_secret_env: GITHUB_CLIENT_SECRET
  public_url: https://open-ship.example.com
```

People sign in with GitHub, through the OAuth flow of the GitHub App. A person can sign in only when they are a member of `organization`.

The GitHub App must be installed on `organization`, because GitHub lets the app check the membership only in an organization where the app is installed. Create the app with `setup --org <organization>`, then install it on that organization. Without `--org`, `setup` makes a private app of your personal account, and GitHub does not let a private app be installed on an organization. Without the installation, each person sees "Membership not confirmed", members and owners too. Each person sees only the Runs of connected Repos where they have read access. Open Ship asks GitHub for the permission again after one minute. A sign-in lasts 12 hours, and the next sign-in checks the membership again. The session cookie is signed with a key that the Instance keeps in the Rivet engine, so a restart or a second node does not sign people out.

When the Instance config sets no `github.app_id`, the Instance takes the GitHub App from `<data_dir>/github-app/` or from the setup page. The setup page keeps it in the Instance aggregate (see [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page)). The dashboard block can then leave out `client_id` and `client_secret_file`: the Instance takes them from the same place. With the keys of `setup` in `.env` on an Instance stack, set `client_id` and `client_secret_env` (see [The GitHub App on an Instance stack](hosting.md#the-github-app-on-an-instance-stack)).

GitHub sends people back to `<public_url>/auth/callback`. `setup` adds this callback URL to the GitHub App. For an app that you made before, add the callback URL in the app settings on GitHub.

## Sign-in through a trusted proxy

A proxy in front of the Instance can do the sign-in in place of GitHub OAuth. The proxy checks who the person is and who may open the dashboard, then sends the person's GitHub login to the Instance in a signed header. The Instance then needs no OAuth client ID or client secret, and it does not check the membership of an organization. Set `sign_in: proxy` and name the environment variable that holds the secret that the proxy signs with:

```yaml
dashboard:
  sign_in: proxy                          # default: github
  proxy_secret_env: OPEN_SHIP_PROXY_SECRET
  public_url: https://open-ship.example.com
```

With `sign_in: proxy`, do not set `organization`, `client_id`, `client_secret_env` or `client_secret_file`. The Instance does not start when one of them is set.

The proxy adds this header to each request, including the WebSocket request of the live view:

```text
X-Open-Ship-Sign-In: <login>:<time>:<signature>
```

- `<login>` is the GitHub login of the person.
- `<time>` is the current Unix time in seconds.
- `<signature>` is the HMAC-SHA256 of `<login>:<time>` with the proxy secret as the key, in lower-case hex (64 characters).

For example, in JavaScript:

```js
import { createHmac } from "node:crypto";
const time = Math.floor(Date.now() / 1000);
const signature = createHmac("sha256", secret).update(`${login}:${time}`).digest("hex");
headers.set("x-open-ship-sign-in", `${login}:${time}:${signature}`);
```

The Instance accepts a header only when the signature is correct and `<time>` is at most 60 seconds from the clock of the Instance. Sign each request again. The Instance answers 401 to a request with no header or with a header that is not valid, and it does not serve `/auth/login`, `/auth/callback` or `/auth/logout`. The page has no "Sign out" link, because the proxy holds the sign-in.

The proxy must remove each `X-Open-Ship-Sign-In` header that comes from the browser, and the Instance port must be reachable only through the proxy. A person who can send a request to the Instance directly with a valid header can sign in as any login. Keep the proxy secret out of every Sandbox environment: the Instance does not start when a Sandbox environment names its variable.

Each person still sees only the Runs of connected Repos where they have read access. With Personal sign-ins on, "My AI subscription" works as with GitHub sign-in. Each write needs the CSRF token from the page. With proxy sign-in there is no session cookie. The token then belongs to the login, and it stops working one hour after the page made it.

## The top bar and the assets

Each signed-in page has a top bar: the Open Ship mark, the organization, the nav and the avatar of the person who is signed in. With GitHub sign-in, the organization is `organization`. With proxy sign-in, it is the owner of the connected Repos when all of them have the same owner; otherwise the top bar shows no organization. The menu of the avatar has "Sign out" only with GitHub sign-in.

To link the organization to a page of your own about this Instance, set `home_url` in the `dashboard` block, with either sign-in. The value must be an http or https URL; the Instance does not start with any other value. With `home_url`, the organization in the top bar is a link to it, and a "Go back" button to it shows on the "Not signed in" page (proxy sign-in) and on the "Not a member" page (GitHub sign-in). Without `home_url`, the organization is plain text and these two pages have no button. The "Not a member" page offers no new sign-in, because GitHub signs the same account in again; it tells the person to ask an owner of the organization to add them.

```yaml
dashboard:
  sign_in: proxy
  proxy_secret_env: OPEN_SHIP_PROXY_SECRET
  home_url: https://example.com/orgs/acme   # optional
```

The pages load their stylesheet, the Geist font (SIL Open Font License 1.1), the Open Ship mark and the live view script of the Run page from `/assets/`. Each file name carries a hash of its content, so a browser keeps the file for one year. The asset route needs no sign-in, because the files hold no data, and it answers 404 for any other path. The Content Security Policy of each page allows only these files and the avatars from `avatars.githubusercontent.com`. No inline script runs: the Run page gives the Run name to the live view script in a JSON data block, which does not run. Each page has the header `Referrer-Policy: same-origin`, so a request to another site, such as the avatar request to GitHub, does not carry the dashboard URL.

## Writes and the live view

The dashboard cannot change settings or start Runs: it answers only GET and HEAD requests (ADR 0002). The one exception: with Personal sign-ins on, "My AI subscription" takes POST requests to connect or disconnect the Member's own Personal sign-in (ADR 0004). The live view uses a WebSocket at `/live`. After a reconnect or a restart of the Instance, the page connects again and shows the current state of the Run. Streamed text reaches storage within about 1 second, so a crash can lose the last second of streamed text from the view.