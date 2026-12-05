# 05: Gate risky changes with a custom Classifier

This tutorial adds a question that a model answers on each code pull request in `acme/app`: how risky is this change to ship? You define the custom Classifier `change_risk`, which answers `low`, `medium` or `high`. The Operator maps the `classifier` Model role that the Classifier runs on. Then you change the code Rule of the Policy from tutorial 04. A `high` change then waits on two people who did not write it, in place of one. Last, you read the answer on a pull request and ask for a new answer with a Command. You also see what a running Steward session does when the answer holds the Approvals Check.

## Before you start

- The Policy in Enforce mode and the branch protection rule for `main` from [tutorial 04](04-approve-docs-gate-code.md).
- The second person with write access from tutorial 04. That person fills the Seat on the pull request in step 2.
- The clone of [tutorial 01](01-first-review.md), with `open-ship.yml`, `.env` and `.alchemy/`. Change the Instance config as in [Change the Instance config](../hosting.md#change-the-instance-config). Edit `open-ship.yml` or `.env`, run `bun src/cli.ts check-config --skip-sandbox`, then run `bun alchemy deploy --stage prod`.
- The Steward on in `acme/app` with `steward.mode: manual` in `.open-ship/config.yml`, as in [tutorial 03](03-steward.md). Steps 4 to 6 need a Steward session.

## Steps

1. The Operator maps the `classifier` Model role. A custom Classifier names the Model role that it runs on, and the `classifier` role has no fallback to another role. In `open-ship.yml`, add the role under `model_roles`, and keep the other lines:

   ```yaml
   # open-ship.yml (part): add the classifier role under model_roles, keep the other lines
   model_roles:
     classifier:
       provider: anthropic
       model: claude-sonnet-4-6
       credential: anthropic
   ```

   Check the config, then deploy the Instance stack (see [Change the Instance config](../hosting.md#change-the-instance-config)):

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   bun alchemy deploy --stage prod
   ```

   The role uses the `anthropic` Credential from tutorial 01, so the Instance Credential pays for each Classifier run. The built-in Classifier `open-ship/diff` also uses this role.

   **Done when:** the deploy ends with `Done:`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`. When the provider has no model with the name that you typed, `check-config` exits with code 1. It prints `model_roles.classifier.model: provider anthropic has no model`. Fix it before you deploy.

2. Push a branch that adds the Classifier definition and changes the Policy, and open a pull request. The definition is `def.yml` in a folder with the name of the Classifier:

   ```yaml
   # .open-ship/classifiers/change_risk/def.yml
   version: 1
   description: How risky is this change to ship?
   model: classifier
   prompt: |
     Rate how risky this change is to ship.
     high: it touches sign-in, billing or a data migration.
     medium: it changes behavior that a user can see.
     low: anything else. When two levels fit, pick the higher one.
   outputs:
     risk: { type: ordinal, values: [low, medium, high] }
   ```

   `description` is the question. `model` names the Model role from step 1. `prompt` tells the model how to answer. `outputs` gives one answer, `risk`. An `ordinal` answer is one word of `values`, least first, so a condition can also compare it with `<`, `<=`, `>` and `>=`.

   In the Policy, add an override at the top of the code Rule. The snippet shows only the code Rule. Keep `mode: enforce` and the docs Rule as in tutorial 04:

   ```yaml
   # .open-ship/approvals.yml (part): add the first override to the code Rule, keep the docs Rule and the other lines
   rules:
     - purpose: Code needs one person who did not write it, and Open Ship approves only after a clean Review
       paths: ["src/**"]
       verdict:
         open_ship: comments
         seats:
           - count: 1
             from: [humans, "!pr/authors"]
       override:
         - if: "repo/change_risk = high"
           verdict:
             seats:
               - count: 2
                 from: [humans, "!pr/authors"]
         - if: "open-ship/code_review = pass"
           verdict: { open_ship: approves }
   ```

   A Rule reads the answer of a custom Classifier as `repo/<name>`. Open Ship reads the overrides from the top and uses the first one whose `if` is true. For a `high` change, the first override replaces the one Seat with two. Open Ship then does not read the second override, so it keeps `open_ship: comments` and does not approve. Two people approve the change. For a `low` or `medium` change, the Rule works as in tutorial 04.

   The two files are protected files. The pull request waits on one person who is not an author, and Open Ship never approves it (see [Protected files](../approvals.md#protected-files)). Ask the second person to comment `@open-ship approve` on it, and merge it. Open Ship reads the Policy and the Classifier definition only from the default branch.

   **Done when:** `.open-ship/approvals.yml` and `.open-ship/classifiers/change_risk/def.yml` are on `main`. The `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/approvals.yml`, `.open-ship/classifiers/change_risk/` in this pull request have ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/approvals.yml`, `.open-ship/classifiers/change_risk/` in this pull request are valid (at <sha>). ``

3. Push a branch that changes a billing file in `src/`, such as `src/billing/invoice.ts`. Open a pull request that is not a draft. The prompt rates a billing change as `high`.

   **Done when:** while the Classifier runs, the title of the `Open Ship Approvals` Check is `Waiting on repo/change_risk`. Open Ship posts a comment that starts with `**Open Ship Approvals** for <sha>:` and the Check title, and edits it at each evaluation. When the Classifier has its answer, the line `` - `repo/change_risk`: risk = high · Instance Credential `` under `Classifiers:` gives the answer and the Payer. For `risk = high`, the Check title is `Waiting on human review from any person who is not an author (0/2)`. When the model gives another answer, the code Rule asks for one Seat, as in tutorial 04. Steps 4 and 5 work with each answer. Step 6 needs the answer `high`.

4. Comment `@open-ship steward` on the billing pull request. This starts a Steward session, and you are its Payer.

   **Done when:** the comment gets the eyes reaction, and the pull request gets the `open-ship-steward` label. Open Ship posts a comment that starts with `**Open Ship Steward** is on this pull request. No check failed on <sha>, so there is nothing to fix now.` When a check failed or the Review left an Important Finding open, the session starts a round for it at once. Then the pull request gets no such comment, and the round ends with a comment that starts with `**Open Ship Steward** pushed`.

5. Comment `@open-ship approvals rerun` on the billing pull request. The Command runs the Classifiers of the head commit again and evaluates the Policy again. Use it also when a Classifier run ended with no result.

   **Done when:** the comment gets the eyes reaction. The Check title goes to `Waiting on repo/change_risk`, and then to the result of the new answer. Open Ship edits the comment that starts with `**Open Ship Approvals** for <sha>:` and posts no new one.

6. Wait for the Steward. With the answer `high`, the Check waits on two Seats, and the answer `low` or `medium` asks for one. So the answer `high` holds the Check, and Open Ship gives the question (the `description`) and the answer to the Steward session. With the answer `low` or `medium`, no other answer asks for fewer Seats, so Open Ship does not wake the session. [Conditions and overrides](../approvals/conditions.md) tells when Open Ship wakes the Steward. The session from step 4 started after the answer of step 3, so the evaluation of step 5 is the first that reaches it. The Steward pushes a change only when a commit can change the answer, for example a missing test. When only a person can decide, it pushes nothing.

   **Done when:** for the answer `high`, the pull request has the `open-ship-steward-working` label while the round runs. When the label goes, the pull request has a comment that starts with `**Open Ship Steward** pushed no change.` or `**Open Ship Steward** pushed 1 commit to`. After no change, the comment gives the reason of the Steward. After a push, the Classifier runs on the new head commit, and the Check title is `Waiting on repo/change_risk` again.

## What you have now

`acme/app` has the custom Classifier `change_risk`, and the Instance runs it on the `classifier` Model role. Open Ship rates each pull request that changes `src/`, and shows the answer in the results comment. A `high` change waits on two people who did not write it. A running Steward session gets the question and the answer when the answer holds the Approvals Check, as `high` does.

## Next

- [Custom Classifiers](../approvals/classifiers.md): `prompt.md`, `budget`, `tools`, the `criteria` and `numeric` outputs, `advisory`, and `run: parallel`.
- [Classifier Findings and comment](../approvals/classifiers.md#classifier-findings-and-comment): let the model explain its answer on the pull request.
- [Classifier inputs](../approvals/classifiers.md#classifier-inputs): one Classifier for several Rules.
- [Conditions and overrides](../approvals/conditions.md): the other facts that a condition reads, and how a missing answer works.
- [Check the Instance config](../configure.md#check-the-instance-config): the Model role that each Agent uses.
- [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo): each event that wakes a Steward session.
- [06: Who pays and how much](06-spend-and-payers.md): the next tutorial.
