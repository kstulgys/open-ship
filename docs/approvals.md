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

Only approvals of the head commit count, and only from people with write access. A bot's approval counts with no write access check, and only in a Seat whose People list names bots. A Rule can keep the approvals of the earlier head commit after a push with `reuse` (see [Reuse after a push](#reuse-after-a-push)). A person with write access who opens a pull request fills one Seat, unless the People list excludes the authors. One approval fills at most one Seat of a Rule.

A file that no Rule covers asks nobody, and Open Ship does not approve a pull request that has one. When every Rule that applies says `approves` and every Seat is filled, Open Ship posts an approving review. Open Ship dismisses that review when a new commit is pushed, unless each Rule that applies keeps its approvals with `reuse`.

When GitHub refuses to dismiss Open Ship's approval in Enforce mode, the Check waits with the title "Open Ship's approval still stands; dismiss it", and its summary names the review. Dismiss that review on the pull request: Open Ship then evaluates the Policy again. Each evaluation also tries the dismissal again, and the Check shows the result of the Policy when the approval is gone.

## Conditions and overrides

A Rule can have an `if` condition, and a list of `override` entries. The Rule applies only where its paths match and its `if` is true. A file that a Rule covers, where no Rule applies, fails the Check with the title "No rule applies to <path>". Overrides are read from the top, and the first one whose `if` is true is chosen: each Verdict field that it writes (`open_ship`, `seats`, `max_age`) replaces the Rule's.

```yaml
  - purpose: Code needs two people, or one after a clean Review
    paths: ["src/**"]
    verdict: { open_ship: comments, seats: 2 }
    override:
      - if: "pr/files_changed > 50"
        verdict: { open_ship: blocks }
      - if: "open-ship/code_review = pass AND pr/diff_lines <= 200"
        verdict: { seats: 1 }
```

A condition is `true`, `false` or a text. It compares a fact with `=`, `!=`, `<`, `<=`, `>` or `>=`, and joins comparisons with `AND` or `OR`. One level holds only one of the two; use parentheses to mix them. A condition is at most 4,096 characters long, with at most 8 levels of parentheses. A Rule has at most 16 overrides, and a Policy at most 128.

- `pr/files_changed`, `pr/files_added`, `pr/files_removed`, `pr/diff_lines`: counts over the whole pull request. `rule/files_changed`, `rule/files_added`, `rule/files_removed`: counts over the files that the Rule's paths match. A renamed file counts as added at its new path and as removed at its old path. Compare a count with a whole number or with another count.
- `ANY pr/authors`, `ALL pr/authors`: every commit author and the opener. `ANY pr/approved_by`, `ALL pr/approved_by`: the people with write access who approved the head commit; an author or a bot never counts. Compare with `=` or `!=` and a People list entry, or a list in brackets: `ALL pr/authors = [acme/payments, 'renovate[bot]']`. Put a login with special characters, and an entry that starts with `!`, in single quotes. On an empty list, `ANY` and `ALL` are false with `=` and true with `!=`. `pr/approved_by = empty` is true when nobody approved.
- `pr/opened_by`: the person who opened the pull request, compared with a People list entry.
- `pr/base`: the base branch, compared with a pattern in single quotes or a list of them: `pr/base = 'release/**'`.
- `open-ship/diff`: the built-in Diff Classifier. It compares the diff of the head commit with the diff of the last head commit that Approvals evaluated, and answers `trivial`, `same_intent` or `different`, least first, so all six operators compare: `open-ship/diff <= same_intent`. See [Reuse after a push](#reuse-after-a-push).
- `open-ship/code_review`: the built-in Classifier. It is `pass` when the Review of the head commit left no Important Finding open, and `fail` otherwise. A condition that reads it starts that Review when none exists, but only where the Repo config allows an automatic Review: the Repo has a Repo config, its `review.trigger` is not `manual`, and the pull request is not a draft and not from a fork. Elsewhere the Classifier has no result until a person comments `@open-ship review`. The Policy is evaluated again when the Review ends. A Review counts against the Review Spend limit. A Finding that a person resolved with a Command stops counting only for a Rule whose `findings.resolution` names that person (see [Finding resolution](#finding-resolution)). A call such as `open-ship/code_review(level=deep)` asks for a Review level (see [Classifier inputs](#classifier-inputs)).
- `open-ship/code_review.severity`: the worst Severity of the Findings that are still open, on the scale `none` < `nit` < `important`. Pre-existing Findings do not count. All six operators compare the places on the scale, for example `open-ship/code_review.severity <= nit`. It reads the same Review as `open-ship/code_review`.

Parts that read only facts are evaluated first, so a fact that settles a condition starts no Review. While the Review runs, the Check waits with the title "Waiting on open-ship/code_review", and Open Ship does not approve. The title of a call with input values shows them, for example "Waiting on open-ship/code_review(level=deep)". An override that reads a Review that is still running, or that ended with no result, stops the reading of the overrides: the Rule's own Verdict holds. A Rule whose own `if` needs a Review that ended with no result fails the Check with the title "A classifier had no result".

When a Rule reads a Classifier, Open Ship posts one comment on the pull request that lists each Classifier result and the Policy state, and it edits that comment at each evaluation. When the Check waits on an open Important Finding, and a Steward session runs on the pull request, Open Ship wakes the session to look at the open Important Findings, once per head commit. In the same way, when another answer of a custom Classifier would change the Check result, Open Ship gives the session the Classifier's question and answer, once per head commit. Only enforce mode wakes the Steward. A Check that waits only on people does not wake the Steward.

## Finding resolution

A person with write access can resolve Findings with no code change: `@open-ship approvals resolve <id> [<id>...]` takes 1 to 8 Finding IDs of the pull request. Open Ship resolves the thread of each Finding and evaluates the Policy again. A Command with more than 8 IDs, a text that is not a Finding ID, or an ID that is no Finding of the pull request resolves nothing, and Open Ship replies with the reason. In a Repo with no Policy, Open Ship resolves the threads and replies once that the resolution changes no Approvals result.

A Finding resolution counts only for a Rule whose `findings.resolution` names the person who resolved the Finding. For that Rule, the Finding no longer counts toward `open-ship/code_review` and `open-ship/code_review.severity`, or toward `repo/<name>.severity` for a Finding of a custom Classifier. A Rule with no `findings.resolution` lets nobody resolve: the thread is resolved, but no answer changes.

```yaml
  - purpose: Code needs two people, or one when no Important Finding is open
    paths: ["src/**"]
    verdict: { open_ship: comments, seats: 2 }
    override:
      - if: "open-ship/code_review = pass"
        verdict: { seats: 1 }
    findings:
      resolution:
        - if: "finding/severity = nit"
          from: [humans]
        - from: [acme/leads]
```

`findings.resolution` is one of these:

- A People list, such as `[acme/leads, "!pr/authors"]`. It applies to every Finding.
- `nobody`: nobody can resolve a Finding for the Rule.
- A map from Classifier names to People lists, such as `{open-ship/code_review: [acme/leads]}`. A Classifier that the map does not name lets nobody resolve its Findings.
- A list of `{if, from}` sets. For each Finding, the first set whose `if` is true gives the People list. The last set has no `if`, and only the last set. The `if` of a set can read `finding/severity`, the Severity of that Finding (`nit` or `important`, on the scale `none` < `nit` < `important`), and the facts of the pull request, but no Classifier. No other condition can read `finding/severity`.

## Custom Classifiers

A custom Classifier asks a model one question about a pull request. Define it in `.open-ship/classifiers/<name>/def.yml` on the default branch. The name has lower-case letters, digits and `_`, at most 64.

```yaml
version: 1
description: How risky is this change to ship?
model: classifier            # a Model role of the Instance config
prompt: |
  Rate how risky this change is to ship.
  high: it touches sign-in, billing or a data migration.
  medium: it changes behavior that a user can see.
  low: anything else. When two levels fit, pick the higher one.
outputs:
  risk: { type: ordinal, values: [low, medium, high] }
budget: { time: 300, cost: 2 }   # seconds and US dollars; default 600 and 10
tools: [code]                    # optional: code, findings and comment (see below)
```

- `description`: the question, at most 1000 characters. Write it in one line where you can; Open Ship checks only the length. The model receives the question with its instructions. In Enforce mode, when the Approvals Check does not pass and another answer would change the Check result, a running Steward session also receives the question.
- `prompt`: the instructions that tell the model how to answer. Write it in `def.yml` or in `prompt.md` beside it, not in both.
- `outputs`: one or more typed answers. `criteria` is one word of `values` with no order (compare with `=` and `!=`). `ordinal` is one word of `values`, least first (all six operators compare the places on the scale). `numeric` is a whole number from `min` to `max`. An output can also have a `description` for the model. The words `true`, `false`, `error`, `incomplete` and `complete` cannot name an output or be an answer. The word `severity` cannot name an output.
- `budget`: a run that takes longer than `time` stops with the result `error`. A run that costs more than `cost` stops with the result `incomplete`, and so does a run that ends with no valid answer.
- `tools`: what the model can use besides the diff. `code` reads the head commit with read, grep, find and ls. `findings` and `comment` post on the pull request; see [Classifier Findings and comment](#classifier-findings-and-comment).

A Rule reads the answer as `repo/<name>` (a Classifier with one output) or `repo/<name>.<output>`, for example `"repo/change_risk <= medium"`. `repo/<name> = error` and `repo/<name> = incomplete` are true when the run ended with that result. The Policy cannot be used when it reads a Classifier that has no definition, an output that does not exist, or a word that the output never answers. A Policy reads at most 16 custom Classifiers.

A missing answer works as for `open-ship/code_review`: an override that needs it stops the reading of the overrides, unless an override above it reads `= error` or `= incomplete`, and a Rule whose own `if` needs it fails the Check with the title "A classifier had no result". An override on `= error` or `= incomplete` must not ask for less than the Rule's own Verdict: a run with too much to read can end with no answer.

Open Ship runs a Classifier when a condition needs its answer, and it keeps the answer for the head commit. A changed definition runs it again. While it runs, the Check waits with the title "Waiting on repo/<name>". Classifier runs count against the Approvals Spend limit. At the limit, a Classifier has the result `error`. A run that GitHub errors stop, after the same retries as a Review, also has the result `error`. For a run with the result `error` or `incomplete`, the Check summary and the results comment show why the run ended, for example "no result (error): the run did not finish: <error>".

`advisory` on a Rule lists Classifiers that run where the Rule's paths match and decide nothing. Their answers show in the results comment and in the Check summary. A Rule with `advisory` can leave out `verdict` (and then has no `if` and no `override`): it covers no file and asks nobody.

```yaml
  - purpose: Try the risk rating before a Rule reads it
    paths: ["src/**"]
    advisory: [repo/change_risk]
```

A pull request that changes a Classifier definition gets a comment that lists its errors, and its Check fails with the title "This change breaks a policy file" until the errors are fixed.

`run` at the top of the Policy sets how the custom Classifiers of one evaluation run. With `sequential` (the default), one Classifier runs at a time: the next one starts when the one that runs has its answer. The built-in Diff Classifier `open-ship/diff` does not wait for them: it runs at once. With `parallel`, Open Ship starts every custom Classifier of each Rule whose paths match a changed file at the same time, also the ones that a condition would not read, so the Check finishes sooner and can cost more. After a push, a Classifier whose answer `reuse` keeps does not start again: Open Ship decides the `reuse` condition first, and the Classifier runs only when its answer is not kept.

```yaml
version: 1
mode: enforce
run: parallel            # or sequential, the default
```

## Classifier Findings and comment

Two Classifier tools let the model explain its answer on the pull request.

- `findings`: the model posts open Findings as review threads, in the same format as a Review: the Severity, the Finding ID and the text, on a line of the diff. Each thread also names the Classifier. A Classifier has at most 16 open Findings on a pull request; Open Ship refuses a seventeenth. The model sees its earlier Findings on the pull request, and a later run can resolve one of them or open a resolved one again. It cannot change the Findings of a Review or of another Classifier.
- `comment`: the model posts one comment of at most 5,000 characters. Open Ship refuses a longer text. Each later run edits the same comment in place.

Open Ship posts what the model asked for when the model is done. A Rule reads the open Findings of a Classifier with the `findings` tool as `repo/<name>.severity`, on the scale `none` < `nit` < `important`, as `open-ship/code_review.severity` reads the Findings of the Review. Pre-existing Findings do not count. A call with input values, such as `repo/review_bot(area=web).severity`, reads only the Findings of the run with those values: each set of input values keeps its own Findings and its own limit of 16 open Findings. `approvals resolve` takes the ID of a Classifier's Finding too, and `findings.resolution` decides whether that resolution counts, for example `{repo/review_bot: [acme/leads]}`.

```yaml
# .open-ship/classifiers/review_bot/def.yml
version: 1
description: Is this change ready to ship?
model: classifier
prompt: Judge the change. Post a Finding for each problem you see.
outputs:
  ready: { type: criteria, values: [yes, no] }
tools: [code, findings, comment]
```

```yaml
    override:
      - if: "repo/review_bot.severity < important"
        verdict: { seats: 1 }
```

Outside text must not make Open Ship post. On a fork pull request, and when the author of the pull request has no write access, a run posts no Finding and no comment, and `repo/<name>.severity` has no result: it is an error, so a condition that reads it fails closed, as for any Classifier with no result. In Observe mode a run keeps only the `findings` and `code` tools, so it posts no comment. The Policy cannot be used when it reads `repo/<name>.severity`, or names `repo/<name>` in `findings.resolution`, for a Classifier that has no definition or no `findings` tool.

## Locals and use

`locals` at the top of the Policy names parts of a Rule that several Rules share. A local can hold `paths`, `if`, `verdict`, `override` and `advisory`. A Rule copies them with `use`, a list of at most 8 local names, each with `@` before it. A key that the Rule writes itself wins over the key of a local. Two locals in one `use` must not hold the same key. A Rule that uses a local that does not exist makes the Policy unusable.

```yaml
locals:
  payments_review:
    verdict:
      open_ship: comments
      seats: [{ count: 1, from: ["acme/payments", "!pr/authors"] }]
rules:
  - purpose: Payments code needs a payments owner
    paths: ["src/payments/**"]
    use: ["@payments_review"]
  - purpose: Billing code needs a payments owner
    paths: ["src/billing/**"]
    use: ["@payments_review"]
```

## Nested Policies

A Nested Policy is a Policy in `.open-ship/approvals.yml` (or `.open-ship/approvals.yaml`) of a folder below the Repo root, for example `services/billing/.open-ship/approvals.yml`. With it, the team that owns a folder writes the Rules for that folder. Open Ship reads Nested Policies only in a Repo that has a root Policy, and only from the default branch.

```yaml
# services/billing/.open-ship/approvals.yml
version: 1
mode: enforce
rules:
  - purpose: Billing code needs a payments owner
    paths: ["src/**"]               # matches services/billing/src/**
    use: ["@payments_review"]       # a local of the root Policy
```

```yaml
# .open-ship/approvals.yml, the root Policy
  - purpose: Migrations need a person who did not write them, in every folder
    paths: ["**/migrations/**"]
    nested: inherit
    verdict:
      open_ship: comments
      seats: [{ count: 1, from: [humans, "!pr/authors"] }]
```

- For each changed file, Open Ship starts at the folder of the file and goes up to the Repo root. The first Policy with a Rule that applies to the file decides for it, and each Rule of that Policy that applies counts. A Rule with no `verdict` (only `advisory`) does not decide.
- A Rule of a Policy above the Policy that decides counts for the file only with `nested: inherit`. Write `nested` on a Rule, or at the top of a Policy for each of its Rules. The default is `overwrite`: the nearer Policy replaces the Rule.
- The paths of a Nested Policy are relative to its folder. In the example, `src/**` matches `services/billing/src/charge.ts`. A file outside the folder never matches.
- Each Policy has its own `mode`. When a Policy in Enforce mode holds a changed file, the Check is in Enforce mode. The root Policy holds every file, and a Nested Policy the files in its folder. In an Enforce mode Check, a Policy in Observe mode counts nowhere: its Rules do not decide and do not apply, its `nested: inherit` Rules included. A file that only Policies in Observe mode cover is then not covered. When each Policy that holds a changed file is in Observe mode, the Check is in Observe mode.
- A Nested Policy can use the locals of each Policy above it. A local of the nearer Policy wins over a local with the same name above it. The paths in a local are relative to the folder of the Policy that uses it.
- `run` applies to the custom Classifiers of the Rules in its own Policy. Classifier definitions are always in `.open-ship/classifiers/` at the Repo root.
- One "Open Ship Approvals" Check covers the whole pull request. Its summary names the Nested Policy of each Rule that applies.
- Each Nested Policy is a protected file. A pull request that changes a Nested Policy gets the comment that lists the errors of the new file, as for the root Policy, and the Check fails with the title "This change breaks a policy file" until the errors are fixed.
- A change to a Policy can remove a local that a Nested Policy below it uses. So a pull request that changes the root Policy or a Nested Policy also checks the Nested Policies below it that the pull request does not change. Open Ship lists the files of the head commit to find them, and reads each of them. Each one that uses a local that it does not write itself is checked with the locals at the head commit. Its errors go in the same comment, each one after the name of its file, and the Check fails with "This change breaks a policy file". When GitHub cannot list every file of the head commit (a very large Repo), the Check fails with that same title.
- Open Ship looks for a Policy file in each folder above a changed file. A pull request that changes files in many folders makes more GitHub API calls.

## How old a result may be

`max_age` in a `verdict` (of a Rule or of an override) limits how old an approval or a Classifier answer may be. It is a whole number and one unit, `s`, `m`, `h` or `d`, from `1m` to `83d`: for example `24h` or `7d`. Of the Verdicts that apply, the shortest `max_age` wins. The age counts from the time of each approval (a review or `@open-ship approve`) and of each Classifier answer: for `open-ship/code_review`, the time when the Review completed, and for `open-ship/diff`, the time when the Diff Classifier answered. The opener's own Seat does not get old, and neither does a `trivial` answer of `open-ship/diff`, which needs no model. A Review or an answer that Open Ship stored before it recorded these times does not get old either.

```yaml
  - purpose: Infrastructure needs a fresh approval
    paths: ["infra/**"]
    verdict: { open_ship: comments, seats: 1, max_age: 1d }
```

An approval or an answer older than `max_age` stops counting. When that changes the result, the Check fails with the title "Results are older than the policy allows", its summary names the old results, and Open Ship takes back its own approval. Open Ship evaluates the Policy again when the next result gets too old, with no event needed. A new approval counts again, and `@open-ship approvals rerun` gets new Classifier answers. Open Ship does not run a Classifier again by itself.

On a pull request from a fork, no Classifier answer counts, `open-ship/code_review` included, until a person with write access vouches for the head commit with `@open-ship approvals rerun <full sha>`. Until then the Check waits with the title "Waiting on a maintainer to vouch for this commit", and no custom Classifier runs.

## Reuse after a push

A push gives the pull request a new head commit, and only approvals of the head commit count. `reuse` on a Rule keeps approvals and Classifier answers of the earlier head commit when its condition is true. The earlier head commit is the last head commit that Approvals evaluated.

```yaml
  - purpose: Code needs two people; a rebase keeps their approvals
    paths: ["src/**"]
    verdict: { open_ship: approves, seats: 2 }
    reuse:
      seats: "open-ship/diff <= same_intent"
      repo/change_risk: "open-ship/diff = trivial"
```

- `seats: <condition>`: the approvals that counted on the earlier head commit fill the Rule's Seats again. This includes `@open-ship approve` comments and approvals that the earlier push kept.
- `<classifier>: <condition>`: the answer of `open-ship/code_review` or `repo/<name>` on the earlier head commit counts again, and the Classifier does not run. A changed Classifier definition keeps no answer.
- A condition with no key, such as `reuse: "open-ship/diff = trivial"`, keeps both the approvals and the answers of every Classifier that the Rule reads.
- `reuse: false` keeps nothing.

`open-ship/diff` answers `trivial` when the new diff adds and removes the same lines as the earlier one, for example after a clean rebase. This needs no model call. Otherwise the `classifier` Model role compares the two diffs and answers `same_intent` (the same change, for example a rebase that fixed a conflict) or `different`. This Diff Classifier run counts against the Approvals Spend limit, as a custom Classifier run does, and its answer shows in the Check summary. On the first head commit that Approvals evaluates there is nothing to compare, and the answer is `different`. An earlier diff longer than 200,000 characters is not kept, and the answer is `different` unless the lines are the same.

A `reuse` condition with no answer keeps nothing: at the Approvals Spend limit, or when the Diff Classifier run has no result, the approvals of the earlier head commit do not count. While the Diff Classifier runs, the Check waits with the title "Waiting on open-ship/diff". A dismissed approval is never kept, and neither is an approval that the same person replaced with a later review.

An override can have `reuse` too, in the same forms as a Rule: `seats: <condition>`, `<classifier>: <condition>`, a condition with no key (both), `false`, or `unset`, which removes the Rule's `reuse`. The override's `reuse` replaces the Rule's key by key: each key that it writes wins, and the Rule's other keys still hold. `false` and `unset` keep nothing. Its Classifier keys keep the answers that the override's own `if` reads, because Open Ship reads that condition to choose the override. Its `seats` key keeps approvals when the override is chosen. An override can have `reuse` and no `verdict`.

Open Ship's own approving review follows `reuse` too. After a push, Open Ship keeps its approval of the earlier head commit when the Policy still lets it approve and each Rule that applies keeps its approvals. While a `reuse` condition waits on the Diff Classifier, Open Ship neither keeps nor dismisses its approval. After a push that is not kept, Open Ship dismisses its approval.

## Classifier inputs

A Classifier can declare inputs, so that one Classifier serves several Rules. A Rule sets an input with a call: the Classifier name, then the inputs in parentheses.

```yaml
# .open-ship/classifiers/change_risk/def.yml
inputs:
  depth: { min: 1, max: 5, default: 1, merge: max, description: How closely to read the change }
  area: { values: [web, api, billing], default: web }
```

```yaml
# .open-ship/approvals.yml
      - if: "repo/change_risk(depth=3, area=billing) <= medium"
```

- An input has `values` (words) or `min` and `max` (whole numbers), and a `default`, which is required. A run gets the default for each input that a call does not give. A call with no parentheses gets every default. An input can have a `description`. The model receives each input value of its run, with the description.
- A call gives each input once, in any order. When the Classifier has several outputs, name the output after the parentheses: `repo/change_risk(depth=3).risk`.
- `merge` tells Open Ship what to do when calls ask for different values:

| `merge` | Calls that differ become |
|---|---|
| none (the default) | one run for each value |
| `left`, `right` | one run with the word that comes first or last in `values` |
| `min`, `max` | one run with the smaller or the larger number |
| `list` | one run with each word that a call asks for. Only here can a call or the `default` give a list, such as `repo/scan(scope=[web, api])` |

- The calls of each Rule whose paths match a changed file merge before a run starts: the calls in its `if` and in its overrides, whatever the conditions say. An `advisory` entry calls the Classifier with every default. When a Classifier has several inputs, only calls that give the same value to each input with no `merge` share a run.
- Each run is its own Classifier run, with its own answer, and each run counts against the Approvals Spend limit. Give an input a `merge` unless each value needs its own answer. List `values` from the lightest to the most thorough and write `merge: right` (`max` for a number), so that the most thorough call sets the run.
- The Check summary and the results comment show each call with its answer, for example `repo/change_risk(depth=3)`: risk = low.
- The Policy cannot be used when a call gives an input that the Classifier does not declare, a word that is not in `values`, a number outside `min` to `max`, or a list to an input that does not merge with `list`. A Policy can ask for at most 32 Classifier runs. Open Ship counts the runs that the calls of all Rules make together: calls that merge count as one run, and `open-ship/code_review` counts as one run.

`open-ship/code_review` takes one input, `level` (`quick`, `standard` or `deep`), which merges as `right`. For example, `"open-ship/code_review(level=deep) = pass"` asks for a Review at the Deep level. When a Rule whose paths match a changed file names a level, each read of `open-ship/code_review` on that pull request reads one Review, at the deepest level that a Rule names. A Review of the head commit at a lower level does not count. Open Ship then starts a Review at the asked level, or at the Repo config level when that level is deeper. The same conditions apply as for any Review that a Policy starts. The new Review writes the same "Open Ship Review" Check. When no Rule names a level, a Review at any level counts.

## Approvals Commands

People with write access can comment these Commands on a pull request:

- `@open-ship approve`: fills a Seat for you on the latest commit, as an approving review would. `@open-ship approve <sha>` fills it on the named commit only. Edit or delete the comment to take the approval back.
- `@open-ship approvals rerun`: runs the custom Classifiers and the Diff Classifier of the head commit again, and evaluates the Policy again. `@open-ship approvals rerun <full sha>` also vouches for that commit of a fork pull request.
- The re-run button on the "Open Ship Approvals" Check: works as `@open-ship approvals rerun` on the head commit. It does not vouch for a fork commit. "Re-run all checks" does the same for the Approvals Check, and starts a Review for the Review Check.
- `@open-ship approvals resolve <id> [<id>...]`: resolves 1 to 8 Findings by their IDs, such as `f-1a2b3c4d`, and evaluates the Policy again. The resolution counts only where the Rule's `findings.resolution` names you. See [Finding resolution](#finding-resolution).

Each Command gets the eyes reaction when Open Ship takes it, and the confused reaction when Open Ship refuses it, as for the Review Commands. `approvals resolve` with one ID that is not known resolves nothing and gets the confused reaction.

## Protected files

A change to a protected file always needs one person with write access who is not an author, whatever the Policy says, and Open Ship never approves it. The protected files are the Policy and each Nested Policy (both file names), the Classifier definitions in `.open-ship/classifiers/`, the Steward instructions file `.open-ship/steward.md`, `REVIEW.md`, `CODEOWNERS`, `.gitattributes`, `.gitmodules`, symlinks and submodule pointers.

GitHub counts Open Ship's approving review as one approval. In branch protection, require the "Open Ship Approvals" Check, require at most one approval, and turn on "Dismiss stale pull request approvals when new commits are pushed". Put larger Seat counts in the Policy.

An evaluation that GitHub errors end gets the same retries as a Review. Then the Check fails with the title "Approvals did not finish: <error>", so that nothing passes without the Policy. In Observe mode it ends neutral. A push, a review or `@open-ship approvals rerun` evaluates the Policy again.

## Policy limits

Open Ship refuses a Policy past one of these limits, with an error that names the limit. They are the limits of Claude Ship.

| What | At most |
|---|---|
| Size of the Policy file | 448 KiB |
| Rules in a Policy | 512 |
| Path patterns in a Rule | 256 |
| Characters in a `purpose` | 1,000 |
| Seats that one `seats` value asks for | 16 |
| `{count, from}` sets in one `seats` value | 8 |
| Entries in a People list | 1,024 |
| Teams in a People list | 10 |
| Locals in a Policy | 512 |
| Names in one `use` | 8 |
| Classifier runs that a Policy asks for | 32 |
| Overrides in a Policy | 128 |
| Custom Classifiers that a Policy reads | 16 |
| Policy files that hold the changed files of one pull request (the root Policy and the Nested Policies) | 1,024 |
| Size of those Policy files together | 8 MiB |

For a pull request that changes a Policy, the two Policy file limits also count the changed Policies and the Nested Policies below them at the head commit. For a change to the root Policy, that is each Policy file of the Repo.

## Large pull requests and shared head commits

- A pull request with 2,000 or more changed files fails the Check with the title "Change too large to evaluate". Open Ship does not read its diff and does not approve it.
- A pull request with more than 250 commits fails the Check with the title "Too many commits to tell who wrote it" when a Seat that applies excludes the authors (`!pr/authors`), the Seat that protected files add included. GitHub lists the authors of 250 commits at most, so Open Ship does not guess who wrote the rest.
- When another open pull request in the Repo has the same head commit, the Check is neutral with the title "Withheld: another open pull request has the same head commit", and Open Ship does not approve. An approval of a commit would count for each of those pull requests. The title is the same in Observe mode. When one of the pull requests closes or gets a new head commit, Open Ship evaluates the others again.

In Observe mode the first two titles start with "(observe mode)" and the Check ends neutral.

## Merge queues

A branch with a merge queue tests a merge group commit before it merges: the base branch with the changes of one or more queued pull requests. When branch protection requires the "Open Ship Approvals" Check, the merge group commit needs that Check too. Open Ship posts it there as the Merge queue stamp:

- "Stamped for merge queue" (success) when the Approvals Check of each pull request in Enforce mode passes. A pull request whose Approvals Check is in Observe mode does not count.
- "Not stamped: the Approvals Check of #<n> does not pass" (failure) when one or more of them waits, fails or has no Approvals Check. The Check summary lists each pull request with the title of its Approvals Check.
- "Not stamped: no pull request found in this merge group" (failure) when Open Ship finds no pull request in the merge group and the root Policy is in Enforce mode.
- "(observe mode) Stamped for merge queue" (neutral) when no pull request in the merge group is in Enforce mode. A merge group with no pull request gets it when the root Policy is in Observe mode.

A merge group holds the pull request it names and each pull request ahead of it in the queue. Open Ship reads the queue to find them, so the app needs the merge queues read permission. A Repo with no Policy gets no stamp.

A GitHub App made before Open Ship posted the Merge queue stamp must get two changes in the app settings (Permissions & events): set **Merge queues** to read, and subscribe to the **Merge group** event. Then accept the new permission on each installation. Without them, Open Ship gets no `merge_group` event, and a merge queue waits for the "Open Ship Approvals" Check on each merge group commit until it times out.

## Policy changes

A push to the default branch can add, change or remove a Policy file (the root Policy or a Nested Policy), or a file under `.open-ship/classifiers/`. Each such push starts a Policy change Run for the Repo, so that no open pull request keeps a Check from the old Policy:

1. Open Ship sets the Approvals Check of each open pull request to wait, with the title "Policy changed: not evaluated yet".
2. Open Ship evaluates each of those pull requests again with the new Policy, one at a time. Nobody needs to push or comment.

For example, after a change from `mode: observe` to `mode: enforce`, the neutral Observe mode Checks become Enforce mode results.

A Classifier answer counts again when the head commit and the Classifier definition did not change, so the Classifier does not run again. A Classifier whose definition changed runs again. A push that changes no Policy file and no Classifier definition starts no Policy change Run. When GitHub cannot list all the changed files of a push (2,048 commits or more), Open Ship starts the Run. A redelivered push starts no second Run.

When the push removes the root Policy, Open Ship evaluates nothing: each Approvals Check from before completes neutral with the title "No Policy", and a pull request with no Approvals Check gets none. With `agents.approvals: off`, a push changes no Check.

The GitHub App must subscribe to the **Push** event, which `setup` turns on.
