# Glossary Rule Criteria

`glossary` rules store proprietary renderings, identities, references, disambiguation notes, and work-specific facts that ordinary translation cannot reliably infer. First judge whether an object warrants inclusion, then verify whether a rule can express it safely.

## Inclusion and Identity

- Personal names, aliases, surnames, place names, families, organizations, and work-specific items, skills, creatures, and concepts should be included when their identity can be reasonably established and consistency must be maintained.
- Ordinary occupations, titles, and descriptive expressions need Glossary rules only when they carry essential identity, disambiguation, or special renderings. Frequency, repetition count, existing fixed translations, and character similarity cannot establish eligibility on their own.
- Draw grounds in priority order from explicit user specification, project context, verified same-class objects, and general linguistic knowledge. Project counterexamples take precedence over general experience.

## Entities, Names, and Relations

An entity is the object a name points to; the same entity may have multiple name forms covered by multiple rules. Conversely, the same name may point to different entities and must be disambiguated from context. Entity identity, name forms, and rule coverage are judged separately—rule count does not equal entity count.

Same-entity, alias, containment, affiliation, and same-naming-system relations express distinct facts. Link every identity and relation judgment to project evidence, using evidence to establish relation direction and meaning, while character overlap and tool grouping serve to surface candidates. Unconfirmed relations retain concrete follow-up verification questions; isolated objects are valid.

Identity merges require evidence of the same object, and rule merges must also pass root and match-safety checks. A character and an organization they founded are recorded as separate entities. When judging whether rules can be shared, also verify affiliation, naming system, and concrete usage. One root rule may cover multiple name forms or related entities, while necessary identity distinctions must still be preserved.

Entity relations, rule fields, and coverage mappings share the same factual basis; the relation graph presents these confirmed entities and relations.

## Fields and Application

Before modifying fields, verify the target rule's object identity, field semantics, and applicability conditions. When matches or coverage change, verify affected evidence per `Final Set Acceptance`.

At runtime, entries activate on contiguous literal matches of `src`, providing `src -> dst #info` to the translation model. The model adopts the rendering based on identity and conditions, while the program checks application by whether the fixed `dst` appears. Accordingly, missing-term warnings triggered when a condition does not apply must be verified against context.

|Field|Basis of Formation|
|---|---|
|`src`|Exact contiguous literal in the source text. Choose the shortest naturally stable boundary; matched literally at runtime|
|`dst`|Non-empty fixed translation consistent with the object's identity, meaning, and applicability conditions|
|`info`|Essential facts affecting rendering, identity, reference, or disambiguation. Conditions must be determinable from local translation input|
|`case_sensitive`|Compare full match sets under case-sensitive vs. case-insensitive matching; use `true` when real collisions exist|

For characters, `info` specifies "male character", "female character", or "character of unknown gender", supplemented as needed with occupation, faction, etc. For unknown identities, gather targeted evidence around decisive gaps; anything that remains undeterminable is kept truthfully as unknown.

When the same literal has other senses or matches substrings inside ordinary words, first check whether local input can reliably distinguish them. When distinguishable, specify in `info` the conditions for adopting this entry and the translation principle for other usages. When conditions are insufficient, adjust the literal boundary or split entities, aliases, and fixed branches. When direct, conditional, narrowed, and split approaches all fail to express it safely, record concrete failure evidence, missing facts, and conditions needed to proceed.

## Root Selection and Rule Minimization

The priority order of trade-offs is eligibility, translation correctness, coverage sufficiency, boundary safety, work style, consistency, and finally set minimality. Choose the shortest naturally stable boundary that satisfies semantic and safety criteria as the root; retain exact branches in the final set where they carry necessary distinctions.

### Establishing Objects and Candidates

First confirm each object's identity, fixed translation, and necessary distinctions to form an exact-rule plan, saving object-to-rule coverage mappings. Judge members separately when same-identity or shared-concept status cannot yet be confirmed, keeping existing safe exact rules as the baseline for comparison and recovery.

For multiple word forms confirmed to belong to the same object or system, use this package's `deriveCommonLiteralRoots` to enumerate common contiguous substrings (see `references/scripts.md` for usage). Valid existing results for the same word-form set may be reused.

Compare candidates from shortest to longest, verifying item by item:

- Members share a common identity or concept.
- The fixed translation applies to every branch.
- The remaining text composes normally according to context.
- The root preserves necessary identity distinctions, fixed renderings, and disambiguation info.

### Verifying Complete Matches

Obtain complete positional evidence for both the candidate and exact branches before adopting a candidate. Scan project source text with this package's `matchLiterals` (see `references/scripts.md` for usage), confirm `matches_complete` for each pattern, and save fields and match ranges; when investigating source manuscript text with cross-line hyphenation, repair hyphenation before scanning and retain page numbers and positions; when layout order, ligatures, or hyphenation are ambiguous, check against source manuscript images. Valid results covering the same factual scope, pattern, and case-sensitivity policy may be reused directly; collect evidence in batches for any missing comparison patterns.

Compare root coverage against exact-branch coverage using full positions, verifying newly added matches one by one—including new fragments adjacent to an original match inside the same `item`. Identical counts do not prove identical coverage, identity, or rendering. Classify matches into target object, other senses or substrings inside ordinary words, and new objects requiring independent judgment:

- For target usages, confirm shared identity and composability of the fixed rendering.
- For other usages, formulate reliable condition notes based on local input; narrow or split when conditions are insufficient.
- Collect additional evidence separately for new objects and boundary counterexamples, and check their impact on the existing plan.

Among candidates meeting the above conditions, select the shortest naturally stable boundary. Necessary exact branches may co-cover an object alongside a root. When no safe merge plan exists, retain the exact rules and record the identity or boundary grounds.

### Final Set Acceptance

Before trimming, confirm that the retained rules can carry the object identities, fixed translations, and applicability conditions of the rules slated for removal, then remove redundant rules within the adjustment scope. After merging, deleting, or adjusting a plan, recompute object-to-final-rule coverage and check the applicability of every rule's matches. If gaps appear, restore safe branches or adjust the plan, then re-verify.

Update evidence as actual changes occur:

|Change|Evidence Requiring Re-Verification|
|---|---|
|Source scope, literal boundary, or case-sensitivity policy|Affected full match positions and match classifications|
|Identity, translated name, or applicability condition|Affected semantic classifications, composability of rendering, and coverage grounds|
|Merge, deletion, or coverage assignment|Final object-to-rule coverage and necessary branches|

The final plan must pass checks in both directions simultaneously:

- **Object Coverage**: Every object eligible for inclusion is covered by safe direct, conditional, or exact-branch rules, with traceable destinations for merged or split members. Objects that cannot be safely expressed retain concrete Pending status, attempted plans, missing facts, and conditions needed to proceed.
- **Match Safety**: Every match of every rule has been classified; target usages adopt the fixed translation, other usages have handling conditions determinable from local input, and indistinguishable matches have been narrowed or split. Unclassified matches require continued verification.

Retained rules outside the scope participate in checks as facts of the final set. Pending objects remain unfinished coverage targets; delivery states the actual scope. The final plan retains the adopted roots, necessary branches, and their grounds.

## Decision Examples

|Fact|Disposition|
|---|---|
|`セラ`, `セラ王女` (Princess Sera), and `セラ殿` (Lady Sera) refer to the same character, and the titles translate normally|Can be covered by `セラ`; verify newly added root matches|
|`セラ教団` (Sera Order) is unrelated to the character `セラ`|Keep identities separate; avoid merging on character overlap alone|
|The distinction between `黒騎士` (Black Knight) and `白騎士` (White Knight) comes from the prefix|Preserve the distinction; the common word `騎士` (knight) cannot carry both fixed concepts|
|`May` is a personal name, while `may` is a common word|Use case-sensitive matching|
|A character's name also means the common word "moon", distinguishable within the sentence|Use condition notes to preserve the character's translated name while translating other senses by context|
|A common root adds large numbers of common-word matches indistinguishable from local input|Keep safe exact branches; the object's inclusion eligibility still holds|
