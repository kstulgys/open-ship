# Dashboard

The dashboard is a web page on the same port as the webhooks. It only reads, except for "My sign-in" (see [Personal sign-ins](credentials/personal-sign-ins.md)). It shows:

- the Runs of each Repo and pull request, with their status and Spend. The Runs list shows the newest 50 Runs on each page, with a link to the older Runs. The JSON answer gives the path of the next page in `next`;
- the Findings that each Review posted, and the Steward pushes with their commits;
- a live view of each Run: the model output and the tool calls as they stream, for each Lens, verifier or Steward round;
- the Spend for each Agent and each Repo in a calendar month (UTC). The totals count only the Repos you can read. Calls on a Subscription sign-in or a Personal sign-in show tokens only;
- the Review page (`/review`): for each Repo you can read and each calendar month (UTC), the number of Reviews, the Findings by Severity, the Findings that a later Review resolved, and the average cost of one Review. A Review counts in the month when it started. A resolved Finding counts in the month of the Review that resolved its thread. The average cost counts only the Reviews with a cost, so a reused Review and a Review that a Personal or Subscription sign-in paid for in full do not count. Select the month as on the Spend page. The JSON answer has the same numbers;
- with Personal sign-ins, the payer line of each Run, and "My Spend": the tokens that your own Personal sign-in paid for.

To turn the dashboard on, add `dashboard` to the Instance config (see `open-ship.example.yml`):

```yaml
dashboard:
  organization: acme
  client_id: Iv1.0123456789abcdef        # from <data_dir>/github-app/app.json
  client_secret_file: /data/github-app/client-secret
  public_url: https://open-ship.example.com
```

People sign in with GitHub, through the OAuth flow of the GitHub App. A person can sign in only when they are a member of `organization`.

The GitHub App must be installed on `organization`, because GitHub lets the app check the membership only in an organization where the app is installed. Create the app with `setup --org <organization>`, then install it on that organization. Without `--org`, `setup` makes a private app of your personal account, and GitHub does not let a private app be installed on an organization. Without the installation, each person sees "Membership not confirmed", members and owners too. Each person sees only the Runs of connected Repos where they have read access. Open Ship asks GitHub for the permission again after one minute. A sign-in lasts 12 hours, and the next sign-in checks the membership again. The session cookie is signed with a key in `<data_dir>/dashboard/session-key`, so a restart does not sign people out.

When the Instance config sets no `github.app_id`, the Instance takes the GitHub App from `<data_dir>/github-app/` (see [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page)). The dashboard block can then leave out `client_id` and `client_secret_file`: the Instance takes them from that folder too.

GitHub sends people back to `<public_url>/auth/callback`. `setup` adds this callback URL to the GitHub App. For an app that you made before, add the callback URL in the app settings on GitHub.

The dashboard cannot change settings or start Runs: it answers only GET and HEAD requests (ADR 0002). The one exception: with Personal sign-ins on, "My sign-in" takes POST requests to connect or disconnect the Member's own Personal sign-in (ADR 0004). The live view uses a WebSocket at `/live`. After a reconnect or a restart of the Instance, the page connects again and shows the current state of the Run. Streamed text reaches storage within about 1 second, so a crash can lose the last second of streamed text from the view.
