# Tutorials

Each tutorial takes one use case from a goal to a result that you can see on GitHub or on the Instance. All tutorials use one running example: the organization `acme` and the Repo `acme/app`. Tutorial 01 deploys the Instance, and each later tutorial continues on it. Each numbered step ends on a **Check:** line. Go to the next step only when its Check is true. The tutorials give the smallest setting that works, and link to the reference pages in the [Docs list](../README.md#docs) for each other option.

- Get a first Review: [01: A first Review on a pull request](tutorials/01-first-review.md). You have an Instance on Railway, the GitHub App in the organization `acme`, and the `Open Ship Review` Check on a pull request in `acme/app`.
- Let the Steward fix a pull request: [03: A Steward push that fixes a failing check](tutorials/03-steward.md). The Steward runs in `acme/app` on request, follows the Repo rules in `.open-ship/steward.md`, and installs private npm packages from a Sandbox environment on E2B.
- Auto-approve docs and gate code: [04: Auto-approve docs changes and gate code changes](tutorials/04-approve-docs-gate-code.md). You have a Policy in Enforce mode in `acme/app`: Open Ship approves docs pull requests, a code pull request waits on one person who did not write it, and GitHub requires the `Open Ship Approvals` Check.
