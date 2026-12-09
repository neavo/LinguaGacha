# Translation

This workflow writes translations for items and applies to translating, filling missing translations, resuming, and retranslating. The workflow ends with reporting the current status and does not review translations.

- See `SKILL.md` for terminology.
- Draft translations per `references/translation.md` of `writing-guide`.
- Execute source manuscript locating and format requirements per the stage entrypoints of the loaded Format Skill.

## 1. Determine Targets

Use a single `workspace_run` script to read `project_meta` and item counts by status, and determine targets based on the user's request:

| Request | Default Targets |
|---|---|
| Translate, resume | Items with status `NONE` |
| Fill missing translations, retranslate | Items specified by the user |

- When the user restricts the scope by file, status, text condition, or exclusions, resolve them into an `item_id` list within the same script.
- Items other than `NONE` are included in translation only when specified by the user or confirmed via "Visible Text Gap-Filling".
- When the Format Skill declares item selection rules in "Source Manuscripts & Items", filter according to those rules.
- After checking the status write receipt, use the Latest Snapshot to determine items remaining to be translated.
- For read-only tasks, record proposed statuses.

## 2. Select Executor

Select the first matching condition from top to bottom:

| Condition | Executor |
|---|---|
| User requests not writing to the project | Current conversation |
| User imposes requirements on translations beyond project prompts | Current conversation |
| Targets do not exceed one Work Unit | Current conversation |
| Loaded Format Skill states in "Source Manuscripts & Items" that translation must be done visually alongside original images | Current conversation |
| All other cases | `batch_item_translation` |

## 3. Translate

### Batch Translation

Call `batch_item_translation` according to its tool description:

- When the user has not restricted the scope and the Format Skill has not filtered candidates, use `item_statuses: ["NONE"]`
- When the user restricted the scope or the Format Skill filtered candidates, pass the final targets via `item_ids`; skip batch translation if there are no targets to translate

After the tool returns, record the counts of succeeded, retries-exhausted, and unfinished items in this round per the receipt. Do not automatically retry failed items, and do not call the tool again due to remaining `NONE` items. If it failed to start due to `runtime.busy` (another batch translation or write is in progress for this project), do not count it as item translation failures; initiate again once idle or inform the user.

### In-Conversation Translation

Execute group by group in Work Unit order within the current conversation, completing submission and receipt verification for each Work Unit before moving to the next:

1. Read the source text, existing translation, character name, and applicable glossary terms for the current unit.
2. When individual items lack facts needed to determine how to translate, use `queryItemContexts` from `@lg/project` to query neighboring context, and consult the source manuscript per the Format Skill's "Source Manuscripts & Items" when needed. If still indeterminate, mark the item as Pending without writing.
3. Draft the translations, check structure with a script against "Item Constraints", and fix non-conforming items.
4. Submit per "Grouping & Submission" and verify the receipt.

### Item Constraints

| Constraint | Requirement |
|---|---|
| Boundaries | Each source item corresponds to one complete translation. Preserve item boundaries and order. Line count and line breaks follow the conventions in the Format Skill's "Source Manuscripts & Items", preserved as-is by default |
| Cross-item context | Cross-item context may be used to understand content. Change structure only upon explicit user request |
| Protected structures | Preserve positions and boundaries of control codes, placeholders, tags, escapes, and other protected structures |
| Punctuation | Quotation marks and brackets may be converted to the equivalent forms of the target language. Keep half-paired structures and structures spanning across items as-is |
| Character names | `name_dst` contains only the translated name, reusing existing translations for the same `name_src`. Keep titles, ranks, honorifics, and explanations in their corresponding positions in the body text |
| Submission fields | Submit field modifications or explicit status intent to `ws.contract.changes.items.updates.path` per `<workspace_contract>` |

## 4. Visible Text Gap-Filling

Execute when all of the following conditions are met; skip if the loaded Format Skill has no "Visible Text Gap-Filling" section:

- Targets cover the entire text, without user-imposed scope restrictions.
- There are no `NONE` items left in the Latest Snapshot.

The Format Skill's "Visible Text Gap-Filling" section specifies the candidate scope and source determination rules; execute as follows:

1. Collect candidates: use a script to list candidate items and group them by source; this batch of candidates forms the acceptance scope. When checking whether text contains source-language characters, match both kana and kanji for Japanese.
2. Classify candidates: classify each candidate into one of the following per the source determination rules and record the rationale. Candidates with the same read pattern may be classified together.
   - `Display`: the reader displays it to the player.
   - `Preserve`: confirmed not to be displayed or must remain as-is, including places where no reader is found.
   - `Pending`: a reader exists, but usage cannot be confirmed (e.g., read via a dynamic key).
3. Translate `Display` items: translate items containing only display text using `item_ids` in `batch_item_translation`, and handle the rest via "In-Conversation Translation".
4. Verify coverage: gap-filling is complete only after every candidate has a classification. Do not modify `Preserve` or `Pending` items.

On delivery, report by source the counts of candidates, `Display`, `Preserve`, and `Pending` items, as well as any uninspected scope.

## 5. Post-Translation Check

1. Ruby/furigana check: use a script to filter candidates from `item.src` of the current targets.
   - Common notations include `\r[base,ruby]`, `\rb[base,ruby]`, `[r_ruby][ch_base]`, `[ch_base]`, `(base/ruby)`, `[base/ruby]`, `|base[ruby]`, `<ruby = ruby>base</ruby>`, `<ruby>base<rt>ruby</rt></ruby>`, and `[ruby text=ruby]`.
   - Confirm candidates in context, then evaluate the translation per "Writing System" in `writing-guide`. When fixes are needed, submit via "In-Conversation Translation".

2. Name consistency: use a script to group all `PROCESSED` items in the project by `name_src`, and find groups that include current targets and have multiple distinct non-empty `name_dst` values.
   - Standardize on the translation used by the largest number of items in the group, update `name_dst` across the group's items, and submit per "Grouping & Submission".
   - Search `dst` for the replaced old name(s), and fix occurrences referring to the same entity.

3. Execute the "Post-Translation Check" section of the loaded Format Skill; skip if the Format Skill has no such section.

On delivery, report check conclusions and the number of fixes.

## 6. Delivery

Combining tool receipts and the Latest Snapshot, deduplicate by `item_id` and report this round's results:

- Total number of targets, and counts of translated, preserved-as-original, failed, Pending, and remaining items
- Executor for each part
- Deliverables required by "Visible Text Gap-Filling" and "Post-Translation Check"
- Pending targets and the missing facts for Pending items
- Content required by the Format Skill's "Delivery Notes"

When the workflow is Translate Only, remind the user at the end of the report that they can continue reviewing the translations or export translated deliverables as needed; when the workflow is Translate and Review, proceed directly to review.
