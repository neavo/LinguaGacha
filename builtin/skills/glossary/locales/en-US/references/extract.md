# Glossary Extraction and Organization

This workflow is used to extract terms, find omissions, or systematically organize Glossary rules. Before executing, read `references/rule.md` and evaluate objects and plans according to its criteria for inclusion, identity, fields, and coverage.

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
        "pattern": "Search for 'ヴァレン' in names and titles; verify family affiliation, title reference, and fixed translation against context.",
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

- **Discover Candidates**: Extract searchable leads from speaker/name fields, first appearances, definitions, and special usages to investigate object identity and inclusion eligibility.
  - Example: After seeing a description like "storing mana inside the `星核` (Star Core)", search for `星核` and verify from definitions and usage whether it is a setting-specific concept.
- **Expand Same-Class Items**: Extract naming or usage features from confirmed objects to investigate other same-class objects that may need inclusion.
  - Example: After confirming `紅蓮の印` is a skill name, search for `の印` and inspect acquisition, activation, and related contexts for other skills and their fixed translations.
- **Verify Discrepancies**: When encountering the same name with different referents, the same term with different translations, or differing treatments of similar names, investigate whether the differences match each object's identity and context.
  - Example: After finding `ルナ` translated variously as "Luna" and "Moon Goddess", inspect matched contexts to verify whether they point to the same entity and whether the rendering requires applicability conditions.
- **Trace Associations**: After confirming a new identity, alias, affiliation, or naming system, investigate other objects and rules affected by the finding.
  - Example: After confirming `エレン` and `ノア・ヴァレン` are siblings, search for `ヴァレン` to verify member affiliation and reference for other names and family titles.
- **Check Boundaries**: Extract leads from newly added root matches, counterexamples, and coverage gaps to investigate applicability conditions and necessary rule branches.
  - Example: After the character name `セラ` also matches the common word `セラミック` (ceramic), investigate whether such matches can be distinguished by local context, and verify condition notes or narrowing plans.

### Evidence Collection and Object Judgment

- **Entry Source Text and Names**: Read `items` and use this package's `matchLiterals` on `src` and `name_src` to obtain contiguous literal matches; select count-only or full-position mode per judgment purpose and verify completeness (see `references/scripts.md` for usage).
- **Entry Context**: Use `queryItemContexts` from `@lg/project` to batch-query necessary contexts; when structural information is missing, read `sources/<file_path>` from the source manuscript to supplement evidence.
- **Source Hyphenation and Image Verification**: When investigating source manuscripts with cross-line hyphenation, multi-column layouts, ligatures, or scanned pages, first extract text per page and repair hyphenation via script, saving to `work/`, then pass into `matchLiterals` to verify matches, page distribution, and local context; when reading order, map labels, or hyphenation is ambiguous, inspect the manuscript image via `ws.emitImage` and record the file, original page number, and necessary region location.

### Relation Graph and Rule Plan

Object records, the Mermaid entity relation graph, and the rule plan share the same factual basis and update together as identities, relations, translated names, and coverage change:

- Nodes represent confirmed entities; labels use the current translated name while retaining the source name or alias needed for identification; confirmed entities without relations use isolated nodes
- Edges represent relations and directions supported by project evidence; both nodes and edges link to object records and evidence; unconfirmed relations are added to the follow-up check record
- Verify relations such as same entity, alias, containment, affiliation, and shared naming system; when character-level relation clues are needed, use this package's `analyzeRelations` (see `references/scripts.md` for usage)
- Formulate a complete plan following `Root Selection and Rule Minimization` in `references/rule.md`, saving object-to-rule coverage mappings, the shortest safe natural roots adopted, necessary branches, and their evidence

### Result Acceptance

- **Complete Investigation**: Actual scope matches evidence; all discovered objects have conclusions; follow-up issues are resolved or documented with concrete Pending explanations. Pending objects still count toward unfinished coverage targets.
- **Credible Relations**: Confirmed entities and relations within scope are all included in the graph; inspect for duplicate nodes, erroneous edges, relation conflicts, translation divergences, and evidence gaps, and check whether isolated objects missed association leads.
- **Valid Rules**: Check object coverage and match safety per `Final Set Acceptance` in `references/rule.md`; identities, fields, translated names, merges/splits, and relation evidence are consistent.
- **Consistent Deliverables**: The relation graph, object records, rule plan, and coverage mappings align; nodes and edges trace back to evidence; diagrams render properly with clear display scope.

If the investigation scope is not yet covered, or if acceptance reveals omissions, inconsistencies, or facts pending verification, add or update Seeds and continue investigating.

## Delivery

First, display the entity relation graph(s) in your reply:

- Display at most 3 relation graphs, with no more than 10 entities per graph, prioritizing key relations.
- Split graphs along actual relations such as family, organization, or naming system; use concise translated names as labels and keep cross-graph entity names identical.

Next, merge the change data from all rounds and commit with `workspace_apply`, then provide links to the Seed Ledger and Work Materials, and state:

- Actual investigation scope and degree of coverage, distinguishing programmatic scanning, actual reading, and entity judgment
- Key findings, grounds for inclusion or exclusion, as well as adopted roots and necessary branches; if no terms were found, state the investigation basis
- Counts for confirmed entities, names, identity-unconfirmed candidates, and rules respectively
- Completion or blockage status and Pending items, distinguishing the proposed plan from the actual written result, keeping relation graphs consistent with the corresponding deliverables
