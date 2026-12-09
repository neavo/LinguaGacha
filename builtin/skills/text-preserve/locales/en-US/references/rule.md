# Text Preserve Rule Criteria

`text_preserve` rules protect non-semantic control tokens, placeholders, and format structures that must be preserved verbatim during translation. First judge protection eligibility based on structural identity and verbatim-preservation requirements, then verify whether a pattern can cover them safely.

## Eligibility and Fields

Before modifying fields, verify the target rule's protected structure and field semantics. When a pattern changes, verify affected matches and boundaries per `Single-Pattern Safety`.

- Confirmed control structures that ordinary translation cannot reliably keep intact should be protected. Natural language and ordinary word meanings are handled as translation.
- Frequency, current corruption, age of existing rules, active mode, and zero matches provide supporting evidence, and cannot establish protection eligibility on their own.
- `src` is a JavaScript regular expression determining actual match behavior. `info` is a short description helping users recognize the rule; update it in sync when meaning changes, and leave it empty if it cannot be named reliably.
- Use `file_path` to join project file metadata for understanding format distributions, and determine runtime matching conditions according to the pattern.

## Structure and Rule Coverage

Protected structures and rules are recorded separately: one structure may be covered by multiple safe branches, and one rule may cover multiple verified forms. Collect evidence separately for structural containment and duplication relations as well as rule coverage relations. When judging whether patterns are equivalent or can be merged, inspect actual match behavior. Merges, splits, and deletions must preserve coverage for necessary structures and member destinations.

## Single-Pattern Safety

Collect evidence using this package's `scanPatterns` (see `references/scripts.md` for usage); each pattern is compiled independently with `new RegExp(source, "giu")` and verified on raw `item.src` split on `\n`. Actual runtime boundaries follow the current project contract.

Valid patterns must match non-empty structures that must be preserved, avoiding unbounded wildcards, catastrophic backtracking, and swallowing natural-language body text. Once compiled, scan the declared scope completely and verify match forms, positions, boundaries, and counterexamples. Re-acquire affected evidence after a pattern changes.

When a broad candidate matches both structures and body text, narrow or split it based on actual tag names, prefixes, parameter character sets, delimiters, length, and position. Safe substructures may form rules independently while remaining objects continue to be evaluated. When a protection need exists yet no safe pattern can isolate it, state the missing format facts or required manual boundary.

Invalid existing rules or rules producing zero-length matches must be fixed or deleted, and the destination of objects they originally protected must still be confirmed. The final set consists of verified rules, with necessary structures covered or explicitly marked Pending.

## Decision Examples

|Candidate and Evidence|Disposition|
|---|---|
|All matches of `\{player_name\}` are character-name placeholders|Protect directly|
|`\{\d+\}` covers numbered placeholders without swallowing body text|Protect directly|
|`\{.*\}` covers both placeholders and body text|Narrow or split according to actual parameter shapes|
|`^` or `.*?` produces zero-length matches|Choose an alternative pattern that safely covers the necessary structure|
|`<[^>]+>` matches HTML tags and comparison expressions|Form safe branches around confirmed tags|
|Structure is identical in form to natural language and cannot be separated by regex|Keep explicitly Pending and state the format facts needed|
