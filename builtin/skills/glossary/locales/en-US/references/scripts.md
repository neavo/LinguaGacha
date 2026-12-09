# Glossary Evidence Scripts

Read this reference when literal scanning, root enumeration, or character-relation clues are needed. For `base_url`, use the return value of `read_skill` for this skill or the explicitly injected value pointing to the root directory of the original skill package.

Data paths come from `ws.contract`; see `<workspace_contract>` for record schemas and modification protocols. Scripts return plain objects; save full results to `work/` as needed, and select only evidence awaiting judgment for current output. Re-acquire affected results after snapshots or patterns change.

## Literal Matches and Adjacent Context

```js
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { queryItemContexts } from '@lg/project';
const { matchLiterals } = await import(new URL('scripts/match-literals.mjs', base_url).href);
async function* items() {
  const input = createReadStream(ws.contract.datasets.items.path, { encoding: 'utf8' });
  let pending = '';
  try {
    for await (const chunk of input) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
    }
    if (pending.trim()) yield JSON.parse(pending);
  } finally { input.destroy(); }
}
const evidence = await matchLiterals(items(), {
  patterns: [{ key: 'candidate', text: 'セラ', case_sensitive: false }],
});
await writeFile('work/literal-evidence.json', JSON.stringify(evidence));
const ids = [...new Set(evidence.patterns.flatMap(pattern => pattern.matches.map(match => match.item_id)))];
const contexts = await queryItemContexts(items(), ids);
await writeFile('work/literal-contexts.json', JSON.stringify(contexts));
console.log({ scanned: evidence.scanned_item_count, matched: evidence.matched_item_count });
```

Replace the sample pattern with currently determined candidates, and query necessary contexts for items awaiting judgment. Standard file streams split lines on LF, preserve Unicode separators inside fields, and release the stream even on early exit. In `patterns`, `key` is unique, `text` is a non-empty contiguous literal preserving original whitespace, and `case_sensitive` is required.

When investigating source manuscripts with cross-line hyphenation or text organized by page, first save the hyphenation-repaired text of each page into an array, then map to `{ item_id: page, src: text }` and pass into `matchLiterals` to obtain per-page match counts and ranges.

`matchLiterals` scans `src` and `name_src` completely in a single pass and always returns complete counts. Use `max_matches_per_pattern` to control the amount of saved evidence:

|Value|Saved Evidence|
|---|---|
|Omitted|All field evidence|
|`0`|Counts only|
|Positive integer|Save up to the specified number of field evidence records per pattern|

Return structure:

- The result contains `scanned_item_count`, deduplicated `matched_item_count`, and `patterns` ordered as in the input. Each pattern contains `key`, `matched_item_count`, `field_item_counts`, `matches_complete`, and `matches`.
- Each field evidence record is `{ item_id, field, ranges: [{ start, end }] }`, ordered by item, body text, and speaker name. Ranges are UTF-16 half-open intervals in the original field; recover the original text with `slice(start, end)` on the original field. Complete coverage comparisons must verify `matches_complete` for each pattern.

## Common Roots

```js
const { deriveCommonLiteralRoots } = await import(new URL('scripts/literal-roots.mjs', base_url).href);
const { candidates } = deriveCommonLiteralRoots(['ドトール家', 'ドトール領']);
```

Pass short word forms confirmed to be semantically related. After normalizing per the applied Unicode rules, there should be at least two distinct spellings. Returns `candidates: [{ root, grapheme_length }]`, preserving the original spelling of the first word form, sorted ascending by grapheme length and by discovery order on ties. Use character overlap to find candidates, then verify identity, rendering, and the safety of all matches.

## Character Relations

```js
const { analyzeRelations } = await import(new URL('scripts/relations.mjs', base_url).href);
const entries = (await readFile(ws.contract.datasets.glossary.path, 'utf8'))
  .split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
const relations = analyzeRelations(entries);
await writeFile('work/glossary-relations.json', JSON.stringify(relations));
```

Input is the complete analysis set; each item must contain at least unique `id`, non-empty `src`, and `case_sensitive`, and may use existing rules or candidates from Work Materials. Analyze the complete relevant set first, then select evidence by target ID.

Returns `entry_ids` and `relations`; isolated objects remain in `entry_ids`. Relations include:

|`reason`|Fields and Meaning|
|---|---|
|`equivalent`|`entry_ids` are two objects with spellings equal after normalization; case is compared according to rule policy|
|`contains`|`entry_ids` is `[container, contained]`, judged according to the contained entry's case-sensitivity policy|
|`shared_root`|`root` is the normalized common substring and `entry_ids` is the member set. The substring contains at least two graphemes and covers at least half of each member's word form. For identical member sets, the longest substring is kept|

Common-substring relations are not transitive, and all character relations require semantic confirmation. Results reference object IDs directly; plan reading scope and save progress per the current issue. After verifying character relations, add confirmed entities and semantic relations to the relation graph.
