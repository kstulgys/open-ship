# A Repo config can set the setup script of its Steward Sandbox

An Instance that a Control plane runs gets an Instance config with no Sandbox environments. So a Repo on it got no setup script and no secrets, and the Steward model started in a bare checkout. The model could fail to reproduce a failing check, or push a fix that it never built or tested. Two changes answer this. First, when no setup script runs, the round prompt tells the model to find the toolchain from the files of the Repo, install the dependencies, and run the command of each failing check before and after its fix. Second, an Instance config with `sandbox.repo_environments: true` lets a Repo config define the Sandbox environment of its own Steward rounds in `steward.sandbox`: a setup script, the network setting and the names of Sandbox secrets. This amends the rule of ADR 0005 that only the Operator defines a Sandbox environment.

The limits of ADR 0003 and ADR 0005 stay. The Instance reads `steward.sandbox` from the Repo config on the base branch, so a pull request cannot change the setup script of its own rounds. The setup script runs in the Sandbox, which gets the code as a git bundle and no Forge token. A Repo config names a Sandbox secret only by name. The name must be in `sandbox.repo_secrets` of the Instance config, so the Operator still chooses each value that leaves the Instance process. A secret value never enters a model prompt. The setting is off by default, so a self-hosted Instance works as before after an upgrade.

## Considered Options

- Inference only, with no setup script in the Repo config. It needs no new key, but the model cannot install from a private registry with no token, and it cannot find a step that only the team knows.
- Secret values, or any variable of the Instance environment, in the Repo config. Anyone who can merge to the base branch could then send any Instance variable into a Sandbox, which ADR 0005 refused.
- One Sandbox environment for each Repo in the Instance config, which the Control plane writes. Each change to a setup script then needs a change on the Control plane, and the people who know the build of the Repo cannot make it.
