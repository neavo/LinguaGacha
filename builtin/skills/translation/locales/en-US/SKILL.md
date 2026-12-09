---
name: translation
description: Use when translating, filling missing translations, or retranslating text or documents in a project, or when checking, reviewing, and fixing project translations.
---

## Loading Skills

Load the following skills as needed for the task, skipping any already loaded:

1. Writing skill: load `writing-guide` before drafting or revising translations.
2. Format Skill: load the Format Skill corresponding to the target per the system instruction "Format Skills".

The Format Skill provides methods during the "Source Manuscripts & Items", "Visible Text Gap-Filling", "Post-Translation Check", and "Delivery Notes" stages of this workflow; only stage exceptions explicitly declared therein alter this workflow.

## Determining the Workflow

Determine the workflow from the user's instructions and start executing directly without prompting beforehand:

| Workflow | Applicable Scenario | Execution Order |
|---|---|---|
| Translate Only (default) | User asks to translate, fill missing translations, resume, or retranslate without requesting review | Execute directly using the translation resource without extracting glossary terms beforehand |
| Translate and Review | User explicitly requests review, high-polish translation, or organizing glossary terms before translating and reviewing | Fill incomplete glossary terms per `glossary` → Translate → Review (skipping any step explicitly excluded by the user) |
| Review Only | User asks to check, review, or fix existing translations | Execute directly using the review resource |

Exporting translated deliverables is a separate step and is not part of the translation workflow. When reporting completion of Translate Only, remind the user that they can continue reviewing the translations or export deliverables as needed; when the user asks to export, generate, or deliver files, follow "Export & Delivery" in `project-operation`.

## Selecting Resources

Read the corresponding resource for the current task:

| Task | Resource File |
|---|---|
| Translate, fill missing translations, resume, retranslate | `references/translate.md` |
| Check, review, fix | `references/review.md` |

- In Translate Only mode, read the review resource only after the user explicitly requests checking, reviewing, or fixing.

## Glossary

Before drafting or revising a translation, read the glossary entries and applicability conditions that apply to the current source text. Complete and valid application evidence may be reused.

- Literal matches only provide candidates. Whether the current usage adopts the fixed translation depends on the referent's identity and the entry's applicability conditions.
- Translate ordinary senses according to context.
- Verify missing-term warnings against applicability conditions. When the conditions do not apply, a warning does not indicate a translation error.

## Terminology

The resources of this skill consistently use the following terms:

- `Target`: The item to be processed in the current task, identified by `item_id`; body text and character name belong to the same item
- `Pending`: A target lacking decisive facts and left unmodified in this round. Record the missing facts and continuation conditions, and move on to other targets
- `Latest Snapshot`: Project data re-read after a write
- `Work Materials`: Records saved in `work/` for this task. The Seed Ledger is saved separately

`Work Unit` and `Change Manifest` follow the definitions in global "Grouping & Submission".
