# Remote Sandbox protocol

The `remote` Sandbox backend (see [Remote Sandbox service](remote-sandboxes.md#remote-sandbox-service)) talks this HTTP protocol to a Sandbox service. Write a service that answers it, and an Instance can run its Steward Sandboxes there. Version 1 of the protocol has the paths below `/v1`.

## Terms

- Service: the HTTP server that runs the Sandboxes. Its base URL is `sandbox.remote.url`.
- Sandbox: one isolated Linux machine or container on the service. It has `sh`, `git`, `uname`, `mkdir`, `chmod` and `rm`, and a home folder that the Sandbox's own user can write to. The pi-env daemon that the Instance puts in it is a static Linux binary for `x86_64` or `aarch64`.
- Sandbox id: the name of a Sandbox. It has 1 to 63 characters: lower-case letters, digits and `-`, and it starts with a letter or a digit. The Instance chooses it. The same id finds the same Sandbox after an Instance restart.

## Authentication

Each request has the header `Authorization: Bearer <token>`. The Instance reads the token from the environment variable that `sandbox.remote.token_env` names. The service answers `401` to a request with no valid token.

The token goes only in this header. It is never in a URL, a request body or a command. `serve` and `check-config` refuse a Sandbox environment that names the token variable, so the token never enters a Sandbox (ADR 0005).

## Errors

An answer with a status other than `2xx` is an error. Its body should be JSON with an `error` string:

```json
{ "error": "authentication failed" }
```

The Instance shows it as `Remote Sandbox API error <status>: <error>`, for example in `check-config`.

## Calls

| Call | Request | Answer |
| --- | --- | --- |
| Create | `POST /v1/sandboxes` with a JSON body | `201` and the Sandbox JSON. `409` when the id exists. `429` at the Sandbox limit. |
| Get | `GET /v1/sandboxes/{id}` | `200` and the Sandbox JSON. `404` when there is no such Sandbox. |
| List | `GET /v1/sandboxes` | `200` and `{"sandboxes": [<Sandbox JSON>, ...]}` |
| Destroy | `DELETE /v1/sandboxes/{id}` | `204`. `404` when there is no such Sandbox. |
| Put a file | `PUT /v1/sandboxes/{id}/files?path=<absolute path>` with the bytes as the body | `204` |
| Get a file | `GET /v1/sandboxes/{id}/files?path=<absolute path>` | `200` and the bytes. `404` when there is no such file. |
| Run a command | `GET /v1/sandboxes/{id}/exec`, upgraded to a WebSocket | See [Run a command](#run-a-command). |

### Create

The body names the Sandbox and its Sandbox environment:

```json
{
  "id": "steward-4f1c2a9e8b7d6c5b4a3f2e1d",
  "environment": {
    "name": "node-private",
    "setup": "npm ci\n",
    "network": "off",
    "env": { "NPM_TOKEN": "<value>" }
  }
}
```

- `environment.name`: the name of the Sandbox environment. The service keeps it and gives it back in the Sandbox JSON.
- `environment.setup`: the setup script, or `null`. The service must not run it. The Instance runs it as a command in the workspace, before the model's first command, and shows its output when it fails. A service can use it to prepare or reuse a base for the Sandbox.
- `environment.network`: `on` or `off`. With `off`, the service must enforce it. No process in the Sandbox can open a network connection to a host outside the Sandbox, from the first command on, also while the setup script runs. The Instance cannot check this from outside.
- `environment.env`: the variables of the Sandbox environment, with their values. The service gives them to every command in the Sandbox.
- `size`: optional. The Sandbox size: `small`, `standard` or `large`. The service sets the CPU, memory and disk of each size. The Instance sends `standard` or `large` when the Repo config sets `steward.sandbox_size`, and no `size` when it does not. For the merge of `update_branch: behind`, which runs only git and no setup script, the Instance sends `small`, whatever the Repo config says. A Repo config cannot select `small`. `small` is a hint: a service with no `small` size gives the Sandbox its default size.

A service with sizes gives a request with no `size` its default size. It also gives `small` its default size when it has no `small` size. It answers `400` to any other size that it does not know. A service with no sizes ignores the field. A create request with a size:

```json
{
  "id": "steward-4f1c2a9e8b7d6c5b4a3f2e1d",
  "environment": { "name": "default", "setup": null, "network": "on", "env": {} },
  "size": "large"
}
```

The Sandbox JSON:

```json
{ "id": "steward-4f1c2a9e8b7d6c5b4a3f2e1d", "environment": "node-private", "network": "off" }
```

`network` is the network setting that the service enforces. When the Sandbox environment has `network: off` and the service reports another value, the Instance destroys the Sandbox and the round stops before the model runs. The Instance reads the setting again after a restart, before it uses the Sandbox of a round.

### Sandbox limit

A service can limit how many Sandboxes the token's owner runs at the same time. It answers `429` to a create past the limit, with a `Retry-After` header: a number of seconds or an HTTP date.

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 60
Content-Type: application/json

{ "error": "sandbox limit reached" }
```

For the create of a round, the Instance sends the same create again after the `Retry-After` time. With no `Retry-After` header that it can read, it waits 30 seconds. It waits at least 1 second between two creates. When the service still answers `429` after 30 minutes, or the next wait goes past 30 minutes, the round fails with the last `429` error. `check-config` does not send the create again: it shows the `429` at once.

### Files

The Instance puts and gets files in the Sandbox's home folder: the code goes in as a git bundle, the pi-env daemon goes in as a binary, and the new commits come out as a git bundle. The Instance sends each file in one request, and a code bundle can be larger than 16 MiB, so the service must take a large body. Put makes the folders of the path and replaces a file that exists.

### Run a command

A command runs over a WebSocket on `GET /v1/sandboxes/{id}/exec`, with the `Authorization` header on the upgrade request. Each command has its own WebSocket.

1. The Instance sends a text message: `{"type": "start", "argv": ["git", "status"], "cwd": "/home/user/workspace"}`. `argv` is the program and its arguments, with no shell. `cwd` is optional; the default is the home folder.
2. The Instance sends the stdin of the command as binary messages, then the text message `{"type": "eof"}`, which closes stdin.
3. The service sends stdout and stderr as binary messages while the command runs.
4. When the command ends, the service sends the text message `{"type": "exit", "code": <exit code>}` and closes the WebSocket. A command that a signal stopped has the code 128 + the signal number.

The first byte of a binary message is the stream, and the other bytes are the data: `0` stdin, `1` stdout, `2` stderr.

- The service starts each command with the variables of the Sandbox environment and its own fixed variables: `PATH`, `HOME` (the home folder of the Sandbox's user), `LANG`. A fixed variable wins over a variable of the same name in the Sandbox environment.
- When the WebSocket closes before the command ends, the service stops the command.
- The pi-env daemon of the coding tools runs as one long command over its own WebSocket, with its protocol on stdin and stdout.

## What the Instance does

For each round of a Steward session, the Instance:

1. Gets the Sandbox of the round. When it exists and has the ready marker, the round continues in it. For `network: off`, the Instance checks the `network` of the answer before the round continues.
2. Otherwise, destroys a half-made Sandbox with the same id, then creates the Sandbox, with the Sandbox size of the Repo config when it sets one. A create that gets `429` runs again after the `Retry-After` time, for at most 30 minutes (see [Sandbox limit](#sandbox-limit)). For `network: off`, the Instance gets the Sandbox and checks its `network` before it runs a command.
3. Runs `sh -c 'printf "%s\n%s\n" "$HOME" "$PATH"'` to find the home folder and `PATH`.
4. Makes `~/workspace` and `~/.open-ship/tmp`, runs `uname -m`, puts the pi-env daemon in `~/.open-ship/pi-env` and runs `chmod 755` on it.
5. Puts the code bundle in `~/.open-ship/tmp`, makes the checkout in `~/workspace` with git, and writes the ready marker `~/.open-ship/ready` last. The ready marker holds the name of the Sandbox environment.
6. Runs the setup script of the Sandbox environment as a command in `~/workspace`, then the model's commands. The Instance runs the setup script. The service does not run it.
7. Gets the bundle of the new commits, and pushes them with the app token. The Sandbox never gets the Forge token (ADR 0003).
8. Destroys the Sandbox when the round ends.

`check-config` creates a Sandbox with the id `check-<random hex>` from the default Sandbox environment, runs `git --version` in it and destroys it.

## What the service must do

- Keep each Sandbox apart from the other Sandboxes, from the service's own secrets and from the Instance.
- Enforce `network: off`.
- Not run the setup script. The Instance runs it as a command.
- Answer only for the Sandboxes of the token's owner: a token cannot read, run in or destroy a Sandbox of another owner.
- Keep a Sandbox and its files until the Instance destroys it, also while no command runs.
