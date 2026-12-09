# Text Preserve Scanning

Read this reference when verifying patterns or finding identical regular expressions. For `base_url`, use the return value of `read_skill` for this skill or the explicitly injected value.

```js
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
const { scanPatterns } = await import(new URL('scripts/scan-patterns.mjs', base_url).href);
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
const evidence = await scanPatterns(items(), {
  patterns: [{ key: 'player', source: String.raw`\{player_name\}` }],
});
await writeFile('work/preserve-evidence.json', JSON.stringify(evidence));
console.log(evidence.patterns.map(({ key, error, match_count, zero_length_match_count }) => ({
  key, error, match_count, zero_length_match_count,
})));
```

Replace the sample pattern with the current plan. Standard file streams split lines on LF, preserve Unicode separators inside fields, and release the stream even on early exit. When investigation scope needs restriction, pass an item stream filtered to the task scope into the script and save the actual scan scope. Data records and project modification protocols follow `<workspace_contract>`.

- `patterns` is an array of `{ key, source }`, where `key` is unique and `source` is JavaScript regular expression source text. Each pattern is compiled independently with `giu`, scanning each line of raw `item.src` split on `\n`.
- When `max_matches_per_pattern` is omitted, all match evidence is saved; `0` collects counts only; a positive integer limits the number of matches saved per pattern. Counts and distributions always cover the entire input.
- Returns `scanned_item_count` and `patterns` ordered as in the input. Each result contains `key`, `source`, `error`, `match_count`, `matched_item_count`, `zero_length_match_count`, `matches_complete`, `matches`, and `file_counts`.
- `error` is the compilation error string or `null`. For invalid patterns, `matches_complete` is `false`. For valid patterns, it is `true` only when all matches have been collected.
- Each evidence record contains `item_id`, `file_path`, 1-based `line`, intra-line UTF-16 half-open range `start`/`end`, and `text`. File distribution counts match occurrences, while `matched_item_count` counts by item. Zero-length matches are included in both total match count and zero-length count.

Scanning verifies each rule independently and preserves evidence of overlaps and zero-length matches. Actual protection execution handles overlaps and ignores empty segments, so independent scan results should be used when investigating individual patterns.

After obtaining positions and counts, still judge protection eligibility, natural-language counterexamples, and boundary safety. Safety conclusions cover only the materials that have been checked. On execution timeout, narrow the problem scope using already-saved materials and revise the pattern.

## Finding Identical Expressions

Group by `src` of current rules, preserving object IDs for members. Identical source text indicates duplicate pattern writing; specific behavioral relations must be judged from scan results.

```js
const entries = (await readFile(ws.contract.datasets.text_preserve.path, 'utf8'))
  .split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
const duplicates = [...Map.groupBy(entries, entry => entry.src)]
  .filter(([, members]) => members.length > 1)
  .map(([source, members]) => ({ source, entry_ids: members.map(entry => entry.id) }));
```
