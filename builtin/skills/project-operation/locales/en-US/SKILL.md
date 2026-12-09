---
name: project-operation
description: Use when adding, importing, or updating project files, inspecting source materials for translatable content, renaming, moving, reordering, or deleting project files, or exporting translated deliverables.
---

# Project File Operations

The project file manifest and order are stored in `files` within `project_meta.json`, and source manuscripts are stored at `sources/<file_path>`. File changes are written to `ws.contract.changes.files` according to `<workspace_contract>`.

## Stages & Completion Criteria

Imports proceed through "Identification (Source Inspection) → Material Selection (Organizing Materials) → Import Preparation → Submission → Import Wrap-Up", followed by terminology, translation, review, or "Export & Delivery".

| Stage | Completion Criteria |
|---|---|
| Source Inspection | Every candidate material has a clear assignment (built-in asset, `.generic`, `.media`, `.image`, or a documented reason for skipping), and any Pending scope is explained |
| Import | Receipts confirm asset status, and parse failures or coverage gaps are resolved or explained |
| Write-Back | Deliverables have been generated and have passed the Format Skill's "Write-Back & Verification" |
| Delivery | Deliverable set, delivery location, and remaining limitations have been verified |

- When entering any stage, follow the same-named section of the loaded Format Skill(s) as directed by the system instruction "Format Skills".
- Whether local paths are up to date does not affect the completion criteria above; verify them under the system instruction "Local Sources" only when relying on sources outside the project.
- Source Inspection is read-only and does not require write authorization.

## Source Inspection

1. Use a script to get an overview of the source contents, such as directory structure and file counts by extension.
2. Call `inspectSources` from `@lg/project` on candidate entry points (see the `@lg/project` declaration in `workspace_run` for the return structure). Use `uploads/` relative paths for uploaded files, and absolute paths for local files and folders.

```js
import { inspectSources } from '@lg/project';
const result = await inspectSources(['uploads/novel.txt', 'D:/Games/Demo']);
console.log(JSON.stringify(result, null, 2));
```

3. Determine assignment based on inspection results and format boundaries:
   - Each entry in `files[]` provides the physical path `path`, the asset path on direct import `file_path`, `kind`, and `file_type`.
   - `kind: "game"` means engine recognition succeeded; rely directly on the inspection result.
   - `kind: "file"` matches parsers by extension only without inspecting file contents; when `file_type` is known, no single-file trial import probe is needed.
   - `file_type` being `null` means the specific format must be determined from contents (for example, `.json` only supports key-value objects or message arrays containing `message`); sample and verify contents before deciding whether to import.
   - When `failures` is non-empty, explain the reason based on `message`; an inspection failure does not mean the format is unsupported—resolve the cause first or choose a source without failing items.
4. Load the corresponding Format Skill(s) based on source characteristics and inspection results, and run their "Source Inspection" section. Route materials not covered by built-in capabilities or with mismatched contents by type:
   - Standalone images and scanned comics go to `image` (images inside a game directory are assigned by the engine skill first; do not split them out on your own).
   - Audio and video go to `media`.
   - Other documents, games, or custom data go to `generic-package` and are inspected together with the corresponding Format Skill.

## Organizing Materials

Decide how materials enter `changes/files/creates.jsonl` based on inspection results and user goals:

| Scenario | Submission Method |
|---|---|
| All recognizable files in an entire directory imported with original structure | Add that directory directly as a single create entry and omit `file_path`, preserving the directory structure returned by `inspectSources` |
| Selecting a directory subset, or organizing files from `work/` or `uploads/` into a target hierarchy | Pair each candidate physical `path` (written as `source_path`) with a target `file_path` in `creates`, preserving the original extension |
| Whole-directory game import (`inspectSources` returns `kind: "game"`) | Add the game root directory as a single create entry; if it needs to be placed under a specific directory, explicitly set `file_path` (preserving the engine suffix) |
| Comic or image sources | Package the user-specified batch of images together as a single `.image` package; package a single image the same way |
| Game accompanied by data not covered by built-in capabilities | Add the game as one create entry; package the supplemental data as `.generic` in a separate create entry |
| Reference-only materials | Do not add to the project; read them as reference materials |

- Do not set `file_path` when a regular folder is used as `source_path`; explicit `file_path` is only supported for single files or `kind: "game"` games.
- When game members require supplemental handling, package them as `.generic` rather than adding them separately as regular assets, to avoid duplicate processing or conflicts with game assets.
- Inspect supplemental data against the prepared game directory after the game asset has been submitted (game preparation may unpack archives or strip media encryption, and translations overwrite the prepared directory).

## Import Preparation

Materials that require extraction, packaging, recognition, or normalization are processed according to the "Import Preparation" section of the corresponding Format Skill, and the resulting formal package is re-checked with `inspectSources`.

## Pre-Submission Confirmation

- When pending additions include an asset with `kind` equal to `"game"`, the host will prepare and may modify the game directory after submission; confirm first that the user has backed it up per the system instruction "Local Sources" (do not ask again if already confirmed for the same directory in this conversation).
- When a Godot game has two or more `external_pcks`, list the pack names and current order, explain that later packs overwrite same-named resources in earlier packs, and write the complete order into `godot_pack_orders` after user confirmation.

Automatic approval does not mean the user has confirmed the items above.

## Preparation & Submission

1. Read `project_meta.json` to confirm the `file_path` and order of existing assets.
2. Write `creates`, `replaces`, `updates`, or `deletes`.
3. Output the submission brief as instructed by the system instructions; when deleting assets, list each target and its translated item count (snapshot statistics where `status` is `PROCESSED`).
4. Call `workspace_apply`.

Common structural operation rules:

- **Conflict handling**: The host does not auto-rename; on conflict, use `replaces`, remove the conflicting item, delete/move the old asset first in the same batch, or use a different `file_path` depending on the goal.
- **Changing the engine suffix of a legacy `.zip` game**: Because renaming cannot change extensions and game output directories are exclusive, first create the new asset in an isolated directory via `creates.file_path`, then in the same batch delete the old `.zip` and move the new asset back to the target path.
- **Swapping two names**: Rename sequentially across three batches using a free temporary name.
- **Adjusting the position of a new asset**: Set `sort` via `updates` in a subsequent batch.

## Receipts & Recovery

| Receipt or Error | Meaning & Handling |
|---|---|
| `parse_failed` | The source manuscript entered the project, but text parsing failed. Report the failing file(s) accurately rather than reporting the creation itself as failed; empty-item assets (such as textless `.image` files or unconverted legacy archived `.generic` packages) do not count as parse failures—check structure per the Format Skill |
| `invalid_change` (path conflict) | Locate the conflicting group using `rejected[].line` and `conflicts`, fix according to "Conflict handling" above, and resubmit the entire batch |
| `invalid_change` (Godot packs changed) | The set of external packs changed. Re-run `inspectSources`, confirm the new complete override order with the user, and then submit |
| `merge_conflict` | Records in the same batch duplicate or conflict on the same target, same `source_path`, or same explicit `file_path`. Deduplicate and fix using `line` and `conflicts`, then resubmit |
| `fp_mismatch` | The project file manifest changed after the snapshot was taken. Re-read the latest `project_meta.json`, verify whether a prior operation or user edit already completed a similar change, and rebuild the manifest from the Latest Snapshot |
| `runtime.busy` | Another write or batch translation is currently running in the project. Report the busy status or wait until idle before submitting instead of blindly retrying repeatedly |

> `inspectSources` only recognizes sources and does not guarantee successful content parsing; the final asset status is determined by the submission receipt.

## Import Wrap-Up

After checking the submission receipt, execute in order:

1. Confirm the actual `file_path` and parsing result of each asset from the Latest Snapshot.
2. Verify under the completion criteria of "Source Inspection" that all materials to be processed have been assigned.
3. For Generic Packages built from local materials, record the original paths that may be needed later under "Local paths" in Project Knowledge; update Project Knowledge with any other import conclusions that must persist across conversations per the system instruction "Project Knowledge", referencing the `file_path` confirmed in step 1.
4. Report processed, intentionally unprocessed, and not-yet-processed materials grouped by type and reason (e.g., "Inspected images: no translatable text, left unprocessed").

If unprocessed materials remain and you are about to proceed to terminology, translation, or later stages, explain the gaps in the main text first, then ask with `ask_user`: option 1 as "Continue adding missing materials" and option 2 as "Process imported items first". Do not proceed to later stages until the user decides.

## Updating Files

When updating existing project assets with new-version sources, match old and new assets by name, format, and content first; if indeterminate, list candidates for user confirmation. Unmatched new sources are handled as normal additions, and unmatched old assets remain unchanged.

### Method 1: In-Place Package Replacement (`files.replaces`)

Suitable when a single new source of the same format directly replaces the target asset (such as re-adjusting `.image` regions, repackaging `.generic` or `.media`, or upgrading a single file without needing side-by-side comparison against the old asset):

1. Write `file_path`, `source_path`, and `inheritance_mode: "inherit"` to `changes/files/replaces.jsonl` (only use `"none"` when discarding old translations to retranslate from scratch), and submit per "Preparation & Submission".
2. Check `preserved`, `inherited`, and `contested` in `applied.files.replaced` from the receipt, and read the latest items:
   - If most original translations were lost without a reasonable structural change, stop fixing, report the inheritance statistics and samples, and ask the user for confirmation.
   - Otherwise, handle `contested` items and change-affected diff items using the review-and-fix workflow in `translation`, count remaining new items to translate with status `NONE`, and continue translating or deliver as needed by the user.

### Method 2: Add-and-Compare Before Switching (`creates` + `deletes`)

Suitable for organizing across multiple sources, upgrading an entire game directory, splitting into multiple assets, or scenarios requiring retaining the old asset for item-by-item comparison before switching:

1. Write the new source(s) to `creates` with `inheritance_mode: "inherit"`. If there is a path or game output directory conflict with the old asset, place the new asset in a separate version directory first (for a single asset, directly specify a `file_path` such as `v2/<original_path>`), and submit per "Preparation & Submission".
2. Use a script to align the `src` sequences of the old and new assets by `row_number`, and classify unfinished items in the new asset along with `contested` items from the receipt:

| Category | Basis for Judgment | Handling |
|---|---|---|
| Diff item | Can be matched to an old item, or belongs to `contested` | Refer to the old translation, revise and submit using the review-and-fix workflow in `translation` |
| New content | Has no corresponding old item | Do not translate yet; only count the number of items |
| Anomaly | Most old translations have no match, or large contiguous blocks fail to align | Stop fixing; report the actual counts, samples, and possible causes (changes in version, language, format, or extraction method), and keep both old and new assets |

3. Once there are no anomalies and diff items have been fixed, ask once with `ask_user`, with options in order: "Delete old assets and translate new content", "Delete old assets only", and "Keep old assets" (omit the translation option if there is no new content). If the old asset has no translated items, do not ask—delete it directly.
4. When deleting the old asset, in the same batch use `updates` to set the new asset's `sort` to the old asset's `sort` and move it back to the original target `file_path` (the original extension must be preserved).
5. Do not export translated deliverables before the user decides whether to keep or remove the old asset; if the user chooses to keep it, leave both old and new assets untouched.

## Export & Delivery

First check `files` in `project_meta.json`. When the project has no files, explain that there are currently no exportable deliverables and guide the user to add files; if the user has already provided materials and authorized import, complete the import first before exporting.

Monolingual deliverables are generated for all assets. Bilingual deliverables fall into three categories by capability; strictly prohibit placing monolingual files into the bilingual directory as substitutes:

| Category | Covered Formats | Output Method |
|---|---|---|
| Host exports bilingual directly | `TXT`, `EPUB`, `ASS`, `SRT`, `VTT`, `LRC` | Automatically generated by calling `generateFiles()` |
| Agent exports bilingual per skill | Assets whose Format Skill explicitly provides bilingual deliverables | Generated during the write-back stage via `writeback.input_path` by the corresponding Format Skill |
| No bilingual export | All other assets (game assets, `MD`, `JSON`, and `.generic` assets that do not declare bilingual capability) | Deliver monolingual only |

1. Load the Format Skills corresponding to all assets per the system instruction "Format Skills".
2. Submit any project changes required for this delivery.
3. Determine export parameters per the "Write-Back & Verification" section of the loaded Format Skills and call `generateFiles(options?)` from `@lg/project` (call with no arguments when there are no special requirements).
4. Check the staging scope against `files` (`excluded_files` have not been processed), and execute each Format Skill's "Write-Back & Verification": complete the monolingual deliverables and declared bilingual deliverables for `writeback.files`, as well as any gap checks or supplemental processing required for native deliverables.
5. Check all deliverable outputs against `files`: check for duplicate names and file-vs-directory conflicts (case-insensitive), merge conflicting outputs according to how they are actually loaded, and verify that `.reference` files and workspace gap reports are not accidentally placed into the delivery directory; when the user requests packaging, package the verified deliverables.
6. Determine the delivery directory:
   - When the user has already specified a location, call `getOutputPaths(targetDir)` (passing that directory).
   - Otherwise call `getOutputPaths()`. When `manual` is `true`, list `translated_path` in the main text first, then ask with `ask_user`: option 1 as "Keep in workspace" and option 2 as "Write to suggested export directory"; if the user enters a custom path, call `getOutputPaths(targetDir)` again using that path as the parent directory.
   - When choosing to keep in workspace or cancelling, deliver in the workspace.
7. When writing outside the workspace, write monolingual deliverables to `translated_path`. Create `bilingual_path` and write bilingual deliverables only when actual bilingual files were genuinely generated; when there are no actual bilingual deliverables, do not create or copy the bilingual directory. If the target already exists, call `getOutputPaths` again with the selected parent directory to obtain a new path. Write only verified deliverables, and state the actual coverage of monolingual and bilingual deliverables.
8. Delivery wrap-up: report the delivery location, the items required by the Format Skill's "Delivery Notes", verification results, and unfinished scope; if `counts.items_with_warnings` is greater than zero, accurately report the warning count and remind the user they may review, fix, and re-export as needed. If generation or writing fails, inspect completed files and fill the gaps, marking failed remnants and write-back inputs as work materials.
