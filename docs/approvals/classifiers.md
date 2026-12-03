# Custom Classifiers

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

- `description`: the question, at most 1000 characters. Write it in one line where you can; Open Ship checks only the length. The model receives the question with its instructions. In Enforce mode, when the Approvals Check does not pass and another answer would bring the Check nearer to a pass, a running Steward session also receives the question (see [Conditions and overrides](conditions.md)).
- `prompt`: the instructions that tell the model how to answer. Write it in `def.yml` or in `prompt.md` beside it, not in both.
- `outputs`: one or more typed answers. `criteria` is one word of `values` with no order (compare with `=` and `!=`). `ordinal` is one word of `values`, least first (all six operators compare the places on the scale). `numeric` is a whole number from `min` to `max`. An output can also have a `description` for the model. The words `true`, `false`, `error`, `incomplete` and `complete` cannot name an output or be an answer. The word `severity` cannot name an output.
- `budget`: a run that takes longer than `time` stops with the result `error`. A run that costs more than `cost` stops with the result `incomplete`, and so does a run that ends with no valid answer.
- `tools`: what the model can use besides the diff. `code` reads the head commit with read, grep, find and ls. `findings` and `comment` post on the pull request; see [Classifier Findings and comment](#classifier-findings-and-comment).

A Rule reads the answer as `repo/<name>` (a Classifier with one output) or `repo/<name>.<output>`, for example `"repo/change_risk <= medium"`. `repo/<name> = error` and `repo/<name> = incomplete` are true when the run ended with that result. The Policy cannot be used when it reads a Classifier that has no definition, an output that does not exist, or a word that the output never answers. A Policy reads at most 16 custom Classifiers.

A missing answer works as for `open-ship/code_review`: an override that needs it stops the reading of the overrides, unless an override above it reads `= error` or `= incomplete`, and a Rule whose own `if` needs it fails the Check with the title "A classifier had no result". An override on `= error` or `= incomplete` should ask for at least the Rule's own Verdict: a run with too much to read can end with no answer.

Open Ship runs a Classifier when a condition needs its answer, and it keeps the answer for the head commit. A changed definition runs it again. While it runs, the Check waits with the title "Waiting on repo/<name>". Classifier runs count against the Approvals Spend limit. At the limit, a Classifier has the result `error`. A run that GitHub errors stop, after the same retries as a Review, also has the result `error`. For a run with the result `error` or `incomplete`, the Check summary and the results comment show why the run ended, for example "no result (error): the run did not finish: <error>".

`advisory` on a Rule lists Classifiers that run where the Rule's paths match and decide nothing. Their answers show in the results comment and in the Check summary. A Rule with `advisory` can leave out `verdict` (and then has no `if`, no `override` and no `reuse`): it covers no file and asks nobody.

```yaml
  - purpose: Try the risk rating before a Rule reads it
    paths: ["src/**"]
    advisory: [repo/change_risk]
```

A pull request that changes a Classifier definition gets a comment that lists its errors, and its Check fails with the title "This change breaks a policy file" until the errors are fixed.

`run` at the top of the Policy sets how the custom Classifiers of one evaluation run. With `sequential` (the default), one Classifier runs at a time: the next one starts when the one that runs has its answer. The built-in Diff Classifier `open-ship/diff` does not wait for them: it runs at once. With `parallel`, Open Ship starts every custom Classifier of each Rule that can count for a changed file at the same time, also the ones that a condition would not read, so the Check finishes sooner and can cost more. A Rule that can count for no changed file starts no run (see [Nested Policies](nested-policies.md#nested-policies)). After a push, a Classifier whose answer `reuse` keeps does not start again: Open Ship decides the `reuse` condition first, and the Classifier runs only when its answer is not kept.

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

- The calls of each Rule that can count for a changed file merge before a run starts: the calls in its `if` and in its overrides, whatever the conditions say. A Rule can count for a file when its paths match the file. A nearer Rule that surely applies to the file takes the file away, unless the Rule has `nested: inherit`. A Rule surely applies when it has a `verdict` and no `if`. So the calls of a replaced Rule do not make a run heavier. A nearer Rule with an `if` does not take a file away, so the higher Rule keeps its calls. An `advisory` entry calls the Classifier with every default. When a Classifier has several inputs, only calls that give the same value to each input with no `merge` share a run.
- Each run is its own Classifier run, with its own answer, and each run counts against the Approvals Spend limit. Give an input a `merge` unless each value needs its own answer. List `values` from the lightest to the most thorough and write `merge: right` (`max` for a number), so that the most thorough call sets the run.
- The Check summary and the results comment show each call with its answer, for example `repo/change_risk(depth=3)`: risk = low.
- The Policy cannot be used when a call gives an input that the Classifier does not declare, a word that is not in `values`, a number outside `min` to `max`, or a list to an input that does not merge with `list`. A Policy can ask for at most 32 Classifier runs. Open Ship counts the runs that the calls of all Rules make together: calls that merge count as one run, and `open-ship/code_review` counts as one run.

`open-ship/code_review` takes one input, `level` (`quick`, `standard` or `deep`), which merges as `right`. For example, `"open-ship/code_review(level=deep) = pass"` asks for a Review at the Deep level. When a Rule that can count for a changed file names a level, each read of `open-ship/code_review` on that pull request reads one Review, at the deepest level that a Rule names. A Review of the head commit at a lower level does not count. Open Ship then starts a Review at the asked level, or at the Repo config level when that level is deeper. The same conditions apply as for any Review that a Policy starts. The new Review writes the same "Open Ship Review" Check. When no Rule names a level, a Review at any level counts.
