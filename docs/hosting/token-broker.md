# GitHub tokens from a token broker

A Control plane is a service that runs Instances for many teams. It can hold the GitHub App itself, and give each Instance only the installation tokens of that Instance's own installation. The Instance then never holds the App private key and never makes an App JWT. The Control plane serves the token broker, a small HTTP API, and the `github` section of the Instance config names it.

Without `github.token_broker`, nothing changes. The Instance uses its own GitHub App, as [Configure an Instance](../configure.md#create-the-github-app) says.

## Instance config

```yaml
github:
  token_broker:
    url: https://control-plane.example.com/github
    token_env: OPEN_SHIP_BROKER_TOKEN
  webhook_secret_env: GITHUB_WEBHOOK_SECRET
```

| Key | Meaning |
|---|---|
| `token_broker.url` | The base URL of the broker. The Instance adds the paths of the protocol to it. |
| `token_broker.token_env` | The environment variable that holds the Instance token. The Instance sends this token to the broker in each request. No Sandbox environment can name this variable. |
| `webhook_secret_env` or `webhook_secret_file` | Required, as without a broker. The Instance checks each webhook delivery with this secret, so the sender of the deliveries signs each one with it. |
| `base_url` | Optional, as without a broker: the REST API URL of GitHub Enterprise Server. |

With `token_broker`, the section must not set `app_id`, `private_key_env` or `private_key_file`. The Instance does not read a GitHub App from `<data_dir>/github-app/`. It does not enter Setup state and makes no Setup token, and `/setup` answers 404.

## Protocol

Each request carries the header `Authorization: Bearer <Instance token>`. Each answer is JSON.

### `GET <url>/app`

The broker answers 200 with the slug of the GitHub App:

```json
{ "slug": "open-ship" }
```

The App writes reviews and comments as `<slug>[bot]`. The Instance uses this login to find its own reviews and review threads. `check-config` also calls this path.

### `POST <url>/installation-token`

The request body names the Repo:

```json
{ "owner": "acme", "repo": "app" }
```

For a call that is not about one Repo, such as a read of the members of a team, the body has no `repo`: `{ "owner": "acme" }`.

The broker answers 200 or 201:

```json
{ "installation_id": 7, "token": "ghs_…", "expires_at": "2026-11-29T17:00:00Z" }
```

| Field | Meaning |
|---|---|
| `installation_id` | The installation of the GitHub App on the owner. |
| `token` | An installation token of that installation. The Instance sends it to the GitHub API as `Authorization: token <token>`, and to git over HTTPS as the password of `x-access-token`. |
| `expires_at` | When the token expires, in ISO 8601. |

The broker gives tokens only for the installation of the Instance that sent the Instance token. For each other owner or Repo, it answers 403.

### Errors

The broker answers an error with a status that is not 2xx, and the body `{ "message": "<why>" }`:

| Status | Meaning |
|---|---|
| 401 | The Instance token is not valid. |
| 403 | The owner or the Repo is not in the installation of this Instance. |
| 5xx | The broker cannot give a token now. |

The Instance handles each broker error in the same way, and also a network error or an answer that is not JSON. It does not retry, because each GitHub call fails the same way until the broker answers again.

- A webhook delivery that needs a token gets 503, and the Instance logs `GitHub token broker: no token for acme/app: 401 <message>. Open Ship did not act on this delivery.`
- A Run that needs a token stops, and the Instance logs `GitHub token broker: no token for acme/app: 503 <message>. The Run stopped; the next event starts it again.` The Run does not update its Check, because that also needs a token.

The next event of the pull request, such as a push or a `@open-ship review` comment, starts the work again.

## Token expiry

The Instance keeps each token in memory, for the installation that the answer names, until one minute before `expires_at`. Then it asks for a new token. The Instance does the same with the tokens of its own GitHub App. It writes no token to disk. Calls at the same time for the same Repo share one request.

## Check the broker

`check-config` calls `GET <url>/app` with the Instance token. It prints `GitHub token broker <url>: working, app <slug>`, or `GitHub token broker <url>: failing:` with the status and the message. A failure gives exit code 1.
