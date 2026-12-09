# Review

This workflow is used to check, review, and fix existing or proposed translations of items, and to adjust whether an item should be translated when scope discrepancies are found.

- See `SKILL.md` for terminology.
- Evaluate translation quality per `references/translation.md` of `writing-guide`.
- Execute source manuscript locating, content inclusion, and stage exceptions per the loaded Format Skill.

## Task Scope

- **Coverage**: Covers the entire current project when unspecified by the user; when the user specifies an issue, investigate around that issue and its necessary associations.
- **Analysis method**: Use `workspace_run` scripts to perform full-text searches, statistics, and pattern filtering, and perform semantic judgment in the current conversation by reading dispersed samples and script hits; read item by item only when explicitly requested by the user.
- **Conclusion reuse & re-reading**: When "Visible Text Gap-Filling" or "Post-Translation Check" has already been completed in this conversation, verify against the Latest Snapshot first:
  - No relevant project writes occurred afterward (including user edits, batch translations, and prior tool submissions) → original conclusions can be reused directly.
  - Relevant writes occurred or lack of changes cannot be confirmed → re-read the Latest Snapshot and re-check the affected scope.

## Self-Heuristic Loop

- A characteristic pattern or concrete clue distilled from task goals, existing materials, investigation results, and coverage gaps for subsequent probing is called a `Seed`
- Discover the next batch of targets to investigate based on Seeds, then distill new Seeds from investigation and handling results
- Repeating the process above until task goals are completed and all Seeds are consumed is called the `Self-Heuristic Loop`

## Seed Ledger

The Seed Ledger is saved in `work/TASKNAME-seeds.json` and read/written via `workspace_run`:

- The ledger tracks live investigation state and must be updated every round; backfilling across rounds is prohibited
- Rounds start at `1`; newly added Seeds or Seeds needing re-investigation are set to `consumed = false`
- After completing evidence gathering, result handling, and subsequent Seed distillation, set the target Seed to `consumed = true`; keep Seeds that still need follow-up checks or are blocked at `consumed = false`
- Handling multiple Seeds, searches, or samples in the same round counts as one round; `completedRounds` increments by `1` upon completion of the round

Ledger example:

```jsonc
{
  "completedRounds": 1,   // Completed rounds, including the entry round
  "seeds": {
    "1": [                // Round in which the seed was discovered
      {
        "pattern": "Filter items whose source text contains both '毎日' and '最大', and verify whether the translation preserves the daily quantity limit and its applicable target.",
        "consumed": false
      }
    ]
  }
}
```

## Loop Execution

### Loop Entry

For the entry round, first determine whether to execute "Visible Text Gap-Filling" from `references/translate.md` (trigger conditions follow that section). Items written in this step also undergo review afterward.

Then start from the following loop entry, using `warnings` from the Latest Snapshot:

- When `warnings` exist, use the warned items as this round's dataset
- When no `warnings` exist, sample at least one Work Unit dispersed across at least 3 non-contiguous content regions as this round's dataset

### Loop Rounds

Completing all of the following steps in order each time constitutes one `Loop Round`, and every Loop Round must end by writing the `Seed Ledger` file:

1. At the start of the round, start from the Loop Entry or read unconsumed `Seeds` from the `Seed Ledger`
2. Investigate according to the characteristic patterns in the `Seeds`, form review conclusions, prepare change data, and submit with `workspace_apply` (if any)
3. Review the investigation and handling process, distill new `Seeds`, and update the `completedRounds` count and the status of consumed `Seeds`
4. Write the `Seed Ledger` file

Repeat Loop Rounds until all of the following are satisfied:

1. All task goals are completed
2. No new `Seeds` were generated in this round, and all `Seeds` in the ledger are consumed
3. At least 2 rounds of loop probing have been conducted including the entry round, i.e., `completedRounds >= 2`

When the round count is insufficient and there are no unconsumed Seeds, sample at least one Work Unit dispersed across at least 3 non-contiguous content regions as this round's dataset.

## Domain Reference

Both the Loop Entry and subsequent Seed investigations gather evidence, evaluate, and verify acceptance as follows. Related patterns may be investigated together in batches.

### Seed Investigation

Seed investigation can start from the following directions, without being limited to them; errors, correct cases, and different handling approaches can all provide clues:

- **Expand similar cases**: Extract searchable features from error or correct cases and investigate other similar items.
  - For example: after finding an omitted "daily" translation, search for `毎日` to verify time limits; after finding mistranslated commercial ads or publishing notices, search for similar miscellaneous entries to exclude them uniformly.
- **Verify differences**: When discovering different translations for the same term or different handling of similar structures, investigate whether the differences fit their respective contexts.
  - For example: search for `先輩` and verify against the referent whether the chosen translation (such as "senpai", "senior", or "upperclassman") fits the context.
- **Trace associations**: After confirming a new identity, glossary condition, or structural relationship, investigate other items affected by that finding.
  - For example: after confirming the character corresponding to an alias, search for that alias and re-check related translated names and references.

### Evidence Gathering & Judgment

- **Participants & context**: When participants, identities, references, or contextual transitions are unclear, use `queryItemContexts` from `@lg/project` to query neighboring context.
- **Judgment criteria**: Evaluate character names, forms of address, fixed translations, and source ambiguities per `references/translation.md` of `writing-guide`. See "Propositions, Identity, and Context" and "Terminology and Translated Names" therein. Verify glossary hits and missing-term warnings per "Glossary" in `SKILL.md`.
- **Content inclusion**: Proactively verify whether items should be translated per the Format Skill's "Source Manuscripts & Items". When confirmed not to be translated, set directly to `EXCLUDED` without further polishing; only include untranslated content for supplementary translation when the Format Skill permits doing so at the current stage and evidence is sufficient.
- **Insufficient evidence**: When a fix cannot be determined with certainty, mark the item as Pending.

### Warning Quick Reference

Warnings are divided into two categories by evidentiary nature:

- **Factual**: Programmatically detected definitive writing or structural issues. Fix by default; record specific rationale if keeping as-is.
- **Heuristic**: Programmatically flagged candidate clues where valid false positives exist. Judge whether to fix based on source text, translation, and necessary context.

| Warning | Type | Judgment Focus |
|---|---|---|
| `FOREIGN_CHAR_RESIDUE` | Factual / Heuristic | Segments in `fragments` containing only Latin letters are Heuristic; all other segments are Factual. Evaluate both types per "Writing System" in `references/translation.md` of `writing-guide` |
| `TEXT_PRESERVE` | Factual | Whether structural text that should not be translated was mistranslated |
| `LINE_COUNT_MISMATCH` | Factual | Whether line counts between source and translation align, and whether line breaks and multi-line structures are intact |
| `SIMILARITY` | Heuristic | Whether translation was omitted, and whether source information and function have been conveyed |
| `GLOSSARY` | Heuristic | Whether glossary terms are properly applied, and whether the current context matches the term's applicability conditions |
| `PUNCTUATION_MISMATCH` | Heuristic | Whether punctuation structure, placement, and function match the source text, and whether half-paired punctuation or cross-item structures are involved |

### Result Acceptance

- **Complete investigation**: Actual investigated scope matches the evidence. Every target has a conclusion of fixed, excluded (`EXCLUDED`), kept, or Pending.
- **Complete records**: Work Materials record findings, conclusions, evidence, and Change Manifests by `item_id`, labeled with the round number.
- **Valid translations**: Translations satisfy "Quality Checks" in `references/translation.md` of `writing-guide`. Protected structures, punctuation, line breaks, and `name_dst` satisfy "Item Constraints" in `references/translate.md`.
- **Evidence-based fixes**: Every modification and exclusion has a corresponding issue and evidence. Conclusions to keep as-is have judgment rationale. Warning handling fits the specific context.
- **Consistent results**: After reading the receipt, verify actual results against the Latest Snapshot.
- **Associated re-checks**: When modifications or new evidence affect other items, check associated items and distill subsequent Seeds.

If the investigation scope is not yet covered, or if acceptance reveals omissions, inconsistencies, or facts awaiting verification, add or update Seeds and continue investigating.

## Delivery

After the loop ends, check the items written in this round per "Post-Translation Check" in `references/translate.md`. When the task scope is the entire project, instead check all items with existing translations, including translations written outside the project.

Provide links to the Seed Ledger and Work Materials, and report:

- Actual investigation scope and coverage, distinguishing programmatic scans from item-by-item semantic judgment
- Main findings, rationale for fixes, exclusions, or keeping as-is, and Pending items; if no issues were found, explain the basis of the checks
- Task completion or blockers, distinguishing proposed plans from actual written results
- Deliverables required by "Visible Text Gap-Filling" and "Post-Translation Check"
- Content required by the Format Skill's "Delivery Notes"
