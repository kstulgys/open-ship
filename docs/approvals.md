# Turn on Approvals in a Repo

Approvals reads a Policy: the file `.open-ship/approvals.yml` on the default branch of the Repo. When that file does not exist, Open Ship reads `.open-ship/approvals.yaml`. A Repo with a Policy gets an "Open Ship Approvals" Check on each pull request. Open Ship reads the Policy only from the default branch, so a pull request cannot change the rules that judge it. When a pull request changes the Policy, Open Ship posts a comment that lists each error in the new file, and the Check fails until the errors are fixed.

```yaml
version: 1
mode: observe            # or enforce
rules:
  - purpose: Docs changes are routine
    paths: ["docs/**", "*.md"]
    verdict:
      open_ship: approves
  - purpose: Payments code needs a payments owner who did not write it
    paths: ["src/payments/**", "!src/payments/fixtures/**"]
    verdict:
      open_ship: comments
      seats:
        - count: 1
          from: ["acme/payments", "!pr/authors"]
```

- `mode`: start with `observe`. In Observe mode the Check ends neutral, its title starts with "(observe mode)", and Open Ship never approves. In `enforce` mode the Check passes, fails or waits.
- `paths`: glob patterns from the Repo root. `*` matches inside one folder, `**` matches any number of folders, `?` matches one character, and a pattern that ends in `/` matches the whole folder. `{a,b}` matches one of its texts, for example `src/{web,api}/**`; one `{...}` cannot hold another. `[ab]`, `[a-z]` and `[!a]` match one character of a set inside one folder name, for example `src/[ab]*.ts`. A pattern that starts with `!` excludes. The last pattern that matches a path decides.
- `verdict.open_ship`: `approves` (Open Ship may approve), `comments` (Open Ship never approves) or `blocks` (the Check fails). The strictest Verdict of the Rules that apply wins.
- `verdict.seats`: a number of people, or a list of `{count, from}`. `from` is a People list: `humans`, `bots`, `everyone`, `nobody` (no one; the Seat is never filled), a login (write `@nobody` for a user with that login), `org/team`, `bot:<name>`, `pr/authors` (every commit author and the opener) and `pr/opened_by`. An entry that starts with `!` removes people, for example `!pr/authors`. A bot's approval fills only a Seat whose People list names bots with `bots` or `bot:<name>`; `everyone` does not let a bot fill a Seat.

Only approvals of the head commit count, and only from people with write access. A bot's approval counts with no write access check, and only in a Seat whose People list names bots. A Rule can keep the approvals of the earlier head commit after a push with `reuse` (see [Reuse after a push](approvals/reuse.md)). A person with write access who opens a pull request fills one Seat, unless the People list excludes the authors. One approval fills at most one Seat of a Rule.

A file that no Rule covers asks nobody, and Open Ship does not approve a pull request that has one. When every Rule that applies says `approves` and every Seat is filled, Open Ship posts an approving review. Open Ship dismisses that review when a new commit is pushed, unless each Rule that applies keeps its approvals with `reuse`.

When GitHub refuses to dismiss Open Ship's approval in Enforce mode, the Check waits with the title "Open Ship's approval still stands; dismiss it", and its summary names the review. Dismiss that review on the pull request: Open Ship then evaluates the Policy again. Each evaluation also tries the dismissal again, and the Check shows the result of the Policy when the approval is gone.

## A Default Policy for each Repo

An Operator can give a Policy to each Repo that has no Policy file: `default_policy` in the Instance config, in the format of `.open-ship/approvals.yml`. A Repo whose default branch has no `.open-ship/approvals.yml` and no `.open-ship/approvals.yaml` then gets the "Open Ship Approvals" Check from the Default Policy. A Policy file in the Repo root replaces the Default Policy completely; nothing is merged. Nested Policies apply below the Default Policy, as below a root Policy file. The Check summary and the results comment say when the Policy comes from the Instance config.

This Default Policy lets Open Ship approve a pull request when its Review leaves no Important Finding open:

```yaml
default_policy:
  version: 1
  mode: enforce
  rules:
    - purpose: Open Ship approves a pull request when its Review leaves no Important Finding open
      paths: ["**"]
      verdict: { open_ship: approves, seats: 0 }
      override:
        - if: "open-ship/code_review != pass"
          verdict: { open_ship: comments }
```

`seats: 0` asks for no Seat. `open-ship/code_review` starts the Review that it needs only where the Repo config, or the Default Repo config, has a Review trigger other than `manual`, or after `@open-ship review always`. Protected files still need one person with write access (see [Protected files](#protected-files)).

`serve` does not start, and `check-config` fails with each error, when the Default Policy breaks the rules or the limits of a Policy file. `check-config` prints whether a Default Policy is set, and its mode.

The Instance config holds no separate file of the Default Policy. Open Ship writes `default_policy` as YAML, and Approvals reads that text as a Policy file. So the size limit of a Policy file applies to that YAML, not to the lines in the Instance config. In each Repo on the Default Policy, the Default Policy counts as one Policy file toward the limits on the number of Policy files and on their bytes.

## Approvals Commands

People with write access can comment these Commands on a pull request:

- `@open-ship approve`: fills a Seat for you on the latest commit, as an approving review would. `@open-ship approve <sha>` fills it on the named commit only. Edit or delete the comment to take the approval back.
- `@open-ship approvals rerun`: runs the custom Classifiers and the Diff Classifier of the head commit again, and evaluates the Policy again. `@open-ship approvals rerun <full sha>` also vouches for that commit of a fork pull request.
- The re-run button on the "Open Ship Approvals" Check: works as `@open-ship approvals rerun` on the head commit. It does not vouch for a fork commit. "Re-run all checks" does the same for the Approvals Check, and starts a Review for the Review Check.
- `@open-ship approvals resolve <id> [<id>...]`: resolves 1 to 8 Findings by their IDs, such as `f-1a2b3c4d`, and evaluates the Policy again. The resolution counts only where the Rule's `findings.resolution` names you. See [Finding resolution](approvals/conditions.md#finding-resolution).

Each Command gets the eyes reaction when Open Ship takes it, and the confused reaction when Open Ship refuses it, as for the Review Commands. `approvals resolve` with one ID that is not known resolves nothing and gets the confused reaction.

## Protected files

A change to a protected file always needs one person with write access who is not an author, whatever the Policy says, and Open Ship never approves it. The protected files are the Policy and each Nested Policy (both file names), the Classifier definitions in `.open-ship/classifiers/`, the Steward instructions file `.open-ship/steward.md`, `REVIEW.md`, `CODEOWNERS`, `.gitattributes`, `.gitmodules`, symlinks and submodule pointers.

GitHub counts Open Ship's approving review as one approval. In branch protection, require the "Open Ship Approvals" Check, require at most one approval, and turn on "Dismiss stale pull request approvals when new commits are pushed". Put larger Seat counts in the Policy.

An evaluation that GitHub errors end gets the same retries as a Review. Then the Check fails with the title "Approvals did not finish: <error>", so that nothing passes without the Policy. In Observe mode it ends neutral. A push, a review or `@open-ship approvals rerun` evaluates the Policy again.

## More about Policies

- [Conditions and overrides](approvals/conditions.md): `if` and `override`, the facts and built-in Classifiers that a condition reads, and Finding resolution.
- [Custom Classifiers](approvals/classifiers.md): define a Classifier, let it post Findings and a comment, and give it inputs.
- [Reuse after a push](approvals/reuse.md): keep approvals and Classifier answers after a push, and limit their age with `max_age`.
- [Locals and Nested Policies](approvals/nested-policies.md): share parts of Rules, and let a team write the Rules of its folder.
- [Policy limits](approvals/limits.md): the size limits, large pull requests and shared head commits.
- [Merge queues](approvals/merge-queues.md): the Merge queue stamp on a merge group commit.
- [Policy changes](approvals/policy-changes.md): what a push that changes a Policy does to open pull requests.