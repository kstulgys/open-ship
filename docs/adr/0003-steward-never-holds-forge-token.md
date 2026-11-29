# The Steward never holds the Forge token

A Steward session runs in a Sandbox that has no Forge token. When the Steward wants to push, it asks the Instance, and the Instance pushes the Sandbox commits with the app token. The Instance pushes only to the pull request head branch, refuses force-pushes and tags, and has no tool to approve, merge, or change branch protection. Claude Ship puts the same limits in its hosted service. In a self-hosted service we can enforce them only in our own process, so the token must never enter a place where model-driven code runs.

ADR 0005 lets the Operator give a Sandbox environment named secrets. The Forge token, the GitHub App keys, the sign-in key and the model Credentials stay out of every Sandbox.

ADR 0006 lets a Sandbox run off the Instance host, on a remote Docker host or on E2B. The same limit applies there: the code goes in and the commits come out as git bundles, and the Instance pushes with the app token.

"No tool to approve" limits the tools that the Steward reaches through the Instance: `push`, `reply_to_review_comment` and `rerun_failed_job`. `rerun_failed_job` runs a failed GitHub Actions job of the pull request head commit again, at most once for each job and head commit, and refuses checks that GitHub Actions did not run. Approvals approves with the app token in Enforce mode on purpose. Approvals does this when the Policy result lets Open Ship approve (see Verdict and Enforce mode in `GLOSSARY.md`).

Amended 2026-11-29 by [ADR 0008](0008-control-plane-gives-tokens-sandboxes-and-sign-in.md): with a token broker, the GitHub App private key is outside the Instance, and the Instance holds only installation tokens that expire. The Instance still pushes the Steward commits, and no token enters a Sandbox.
