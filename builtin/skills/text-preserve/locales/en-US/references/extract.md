# Text Preserve Extraction and Organization

This workflow is used to extract protected structures, find omissions, or systematically organize Text Preserve rules. Before executing, read `references/rule.md` and evaluate objects and plans according to its criteria for protection eligibility, fields, pattern safety, and coverage.

## Task Scope

Determine task scope per user requirements:

- When the user does not restrict the scope, cover the entire current project
- When the user specifies an issue, investigate that issue and its necessary associations
- Run full-dataset searches, statistics, and feature filtering via `workspace_run` scripts
- Read dispersed samples and script-matched contexts in the current conversation and make semantic judgments; only read through entry by entry when the user explicitly requests line-by-line analysis

## Self-Heuristic Loop

- Characteristic patterns or concrete leads distilled from task objectives, existing materials, investigation findings, and coverage gaps for subsequent probing are called `Seeds`
- Discover the next batch of targets to investigate from Seeds, then distill new Seeds from investigation and processing results
- Repeat the above process until task objectives are complete and all Seeds are consumed; this is called the `Self-Heuristic Loop`

## Seed Ledger

The Seed Ledger is saved in `work/TASKNAME-seeds.json` and read/written via `workspace_run`:

- The ledger records real-time investigation state and must be updated every round; backfilling across rounds is forbidden
- Rounds start at `1`; newly added Seeds or Seeds requiring re-investigation are set to `consumed = false`
- After completing evidence collection, result processing, and follow-up Seed distillation, set target Seeds to `consumed = true`; Seeds still needing follow-up checks or blocked remain `consumed = false`
- Processing multiple Seeds, searches, or samples in the same round counts as one round; `completedRounds` increments by `1` when the round finishes

Ledger example:

```jsonc
{
  "completedRounds": 1,   // Completed rounds, including the entry round
  "seeds": {
    "1": [                // Round in which the seeds were discovered
      {
        "pattern": "Search for curly-brace fragments similar to confirmed placeholder {name}; verify substitution purpose, parameter variants, and natural-language boundaries against source format and context.",
        "consumed": false
      }
    ]
  }
}
```

## Loop Execution

### Loop Entry

The task begins at the following loop entry: sample at least one Work Unit dispersed across at least 3 non-contiguous content regions as the dataset for this round.

### Loop Round

Executing the following steps completely in order each time constitutes one `Loop Round`. Every Loop Round must end by writing the `Seed Ledger` file:

1. At the start of the round, start from Loop Entry or read unconsumed `Seeds` from the `Seed Ledger`
2. Probe according to the characteristic patterns in `Seeds`, form review conclusions, and prepare change data without committing yet
3. Review the probing and processing steps, distill new `Seeds`, and update the `completedRounds` count and the status of consumed `Seeds`
4. Write the `Seed Ledger` file

Repeat Loop Rounds until all of the following are satisfied simultaneously:

1. All task objectives are complete
2. No new `Seeds` were generated in this round, and all `Seeds` in the ledger have been consumed
3. Including the entry round, at least 2 rounds of loop probing have been performed, i.e., `completedRounds >= 2`

If the round count is insufficient and there are no unconsumed Seeds, sample at least one Work Unit dispersed across at least 3 non-contiguous content regions as the dataset for this round.

## Domain Reference

Both Loop Entry and subsequent Seed investigations collect evidence, make judgments, and accept deliverables as described below; related patterns may be investigated in batches. Save evidence locations, object conclusions, actual processed scope, and Pending items by round number in Work Materials, and keep the relation graph and rule plan in sync.

### Seed Probing

Seed probing may proceed in the following directions without being limited to them; errors, correct cases, and differing treatments all provide leads:

- **Discover Candidates**: Extract searchable leads from delimiters, tags, control prefixes, escapes, and fixed markers to investigate structural purpose and protection eligibility.
  - Example: After seeing `ようこそ、{name}さん！` ("Welcome, {name}!"), inspect the source format and context to verify whether `{name}` is a runtime-substituted name placeholder.
- **Expand Same-Class Items**: Extract features from the parameters, prefixes/suffixes, positions, and combinations of confirmed structures to investigate other variants that may require protection.
  - Example: After confirming `{name}` is a placeholder, investigate other curly-brace fragments, repeated slots, and parameter usages across different files.
- **Verify Discrepancies**: When encountering similar structures handled differently, corrupted structures in translations, or related warnings, investigate whether the differences match each structure's purpose and context.
  - Example: After finding `<br>` preserved while `<br/>` was altered, verify the format purpose and rule coverage of both forms.
- **Trace Associations**: After confirming a new containment, duplication, or coverage relation, investigate other structures and rules affected by the finding. When handling Glossary terms simultaneously, hand names inside structural slots over to the Glossary workflow for investigation.
  - Example: After confirming container tags wrap translatable body text, investigate combinations of opening and closing tags, nesting, and each tag's covering rules.
- **Check Boundaries**: Extract leads from newly added matches, natural-language counterexamples, and coverage gaps to investigate pattern narrowing conditions and necessary branches.
  - Example: After `<[^>]+>` matches both tags and comparison expressions, investigate actual tag names and parameter shapes to verify safe substructures that can be protected independently.

### Evidence Collection and Object Judgment

- **Structure Source and Purpose**: Obtain evidence from original `items`, existing preserve rules, and related `warnings`; actually read representative fragments and necessary contexts; when format or purpose facts are missing, read `sources/<file_path>` from the source manuscript to supplement evidence.
- **Pattern Matches**: Use this package's `scanPatterns` to compile each pattern independently and scan raw `item.src` across the declared scope completely, saving matched entries, lines, fragments, files, and text-type distributions, and verify match-evidence completeness (see `references/scripts.md` for usage).
- **Safety and Boundaries**: Verify each match category and natural-language counterexample per `Single-Pattern Safety` in `references/rule.md`; re-acquire affected evidence after narrowing or splitting patterns. Record any necessary structure lacking a safe pattern as Pending, saving attempted plans, failure causes, and format facts needed to proceed.

### Relation Graph and Rule Plan

Object records, the Mermaid structure-and-rule coverage graph, and the rule plan share the same factual basis and update together as structures, patterns, and coverage change:

- Nodes represent protected structures or rules; labels use recognizable structure samples or concise rule descriptions; necessary structures not yet covered by a safe rule are marked as Pending
- Edges represent containment, duplication, or coverage relations and directions supported by project evidence; both nodes and edges link to object records and evidence; unconfirmed relations are added to the follow-up check record
- Verify relations between structures and patterns by grouping identical regular expressions by `src` to obtain member evidence, then judging duplication and merges from actual match behavior (see `references/scripts.md` for example usage)
- Formulate a complete plan following `Structure and Rule Coverage` and `Single-Pattern Safety` in `references/rule.md`, saving structure-to-rule coverage mappings, safe branches, and their evidence, and tracing the destination of each member after merges, splits, and deletions

### Result Acceptance

- **Complete Investigation**: Actual scope matches evidence; all discovered objects have conclusions; follow-up issues are resolved or documented with concrete Pending explanations. Pending objects still count toward unfinished coverage targets.
- **Credible Relations**: Necessary structures and final rules within scope are all included in the graph; inspect for duplicate objects, erroneous edges, relation conflicts, and coverage gaps; containment, duplication, and coverage relations all have evidence.
- **Valid Rules**: Verify protection eligibility, fields, and pattern safety per `references/rule.md`; each pattern has independent safety evidence; after merges, splits, and deletions, necessary structures retain safe coverage and member destinations remain traceable.
- **Consistent Deliverables**: The relation graph, object records, rule plan, and coverage mappings align; nodes and edges trace back to evidence; diagrams render properly with clear display scope.

If the investigation scope is not yet covered, or if acceptance reveals omissions, inconsistencies, or facts pending verification, add or update Seeds and continue investigating.

## Delivery

First, display the structure-and-rule coverage graph(s) in your reply:

- Display at most 3 relation graphs, with no more than 10 nodes per graph, prioritizing key relations.
- Split graphs along actual structural relations such as containment, duplication, or coverage; use concise structure samples or rule descriptions as labels and keep cross-graph object names identical.

Next, merge the change data from all rounds and commit with `workspace_apply`, then provide links to the Seed Ledger and Work Materials, and state:

- Actual investigation scope and degree of coverage, distinguishing programmatic scanning, actual reading, and structural judgment
- Key findings, grounds for protection or exclusion, as well as adopted patterns, safe branches, and representative boundary evidence; if no protected structures were found, state the investigation basis
- Counts for confirmed structures, purpose-unconfirmed candidates, and rules respectively, deduplicated separately by structure identity and rule identity, distinguishing scan match counts from matched item counts
- Completion or blockage status and Pending items, distinguishing the proposed plan from the actual written result, keeping relation graphs consistent with the corresponding deliverables
