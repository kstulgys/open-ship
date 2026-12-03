# Sandbox environments can carry secrets that the Operator names

A Steward session must often install private dependencies or call a test service, and the Sandbox had no way to get a secret for that. The Instance config now defines named Sandbox environments. Each one has an image, a setup script, a network setting, and a list of environment variable names whose values come from the Instance environment. A Repo config selects a Sandbox environment by name. Model-written commands in the Sandbox can read these values and can send them out over the network. We accept that risk for the secrets that an Operator names on purpose, and we keep the limit of ADR 0003: the Forge token, the GitHub App keys, the sign-in key and every model Credential never enter a Sandbox. `check-config` and `serve` refuse a Sandbox environment that names one of those variables.

Amended 2026-11-30 by [ADR 0009](0009-repo-config-can-set-its-sandbox-setup.md): with `sandbox.repo_environments: true`, a Repo config can define the Sandbox environment of its own Steward rounds (`steward.sandbox`). It names Sandbox secrets only from the list that the Operator allows in `sandbox.repo_secrets`, and the Instance reads it only from the base branch.

Superseded in part by ADR 0007 and commit be38f7e (`remote` backend): a Sandbox environment on the `sprites` or `remote` backend has no image, and its setup script prepares the Sandbox.

Superseded in part by commit 6aab140 (`e2b` backend): a Sandbox environment on the `e2b` backend names an E2B template in place of an image.

## Considered Options

- No secrets in the Sandbox, only a per-Repo image and setup script. This is safer, but the Steward then cannot fix pull requests in Repos that need a private registry or a service token to build.
- Secrets in the Repo config. Anyone who can merge to the default branch could then send any Instance secret into a Sandbox. The Operator must choose which values leave the Instance process.
