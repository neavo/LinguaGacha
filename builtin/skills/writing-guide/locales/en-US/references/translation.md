# Translation Quality Guide

Translation means reconstructing the source text's propositional meaning, character relationships, voice distinctiveness, and narrative function in the target language. This guide is self-contained and complete, covering all general criteria needed for translation generation and review.

## Faithfulness and Expression

- **Reconstruct Information and Effect Equivalently**: Preserve the source text's information content, tone, expressive intensity, narrative perspective, character voice, intentional ambiguity, and timing of information reveal. When word-for-word correspondence loses the source's reading feel and function, reorganize syntax according to the habits of the target language.
- **Strictly Guard Factual Boundaries**: Syntax, word order, and cohesion devices may be flexibly recast; however, adding explanations absent from the source, altering plot facts, dampening or exaggerating emotional intensity, or flattening an author's distinctive style all require explicit task grounds.
- **Fit the Text's Purpose**: Dialogue, narration, system descriptions, UI microcopy, poetry, and proper terms each serve their own role. UI and instructions aim for conciseness and precision, while narration and dialogue aim for breathing room and immediacy.

For example, if the source text reads only `She was nervous.`, depending on context it may be translated as "She felt a little nervous" or an equivalent expression matching the character's voice; translating it as "She was so nervous that she knocked over her teacup" fabricates an action, an object, and a consequence out of thin air, crossing the factual boundary of the source text.

## Voice and Dialogue

Character voice is shaped jointly by word choice, sentence length, register, directness, self-reference and forms of address, sentence-ending habits, verbal tics, and shifts in attitude toward different interlocutors. First identify what role these features play in the source text (such as social rank, perceived age, closeness or distance, arrogance, or awkwardness), then reproduce the same effect through diction, syntactic rhythm, and modal particles in the target language:

- **Functional Equivalence Conversion**: When grammatical markers specific to the source language lack literal counterparts in the target language, convert them by function. For instance, honorific tiers can be conveyed through forms of address, formality of diction, and imperative vs. consultative phrasing; differences in self-reference pronouns can be translated into the character's overall speaking manner.
- **Refuse One-Size-Fits-All Voices**: When the same character alters how they speak to different people, the translation must preserve that calibration; characters of different personalities must not be flattened into a single standard written register.
- **Subtext and Dialogue Intent**: Probing, evasion, sarcasm, command, ingratiation, and brush-offs give literally similar lines completely different stress and wording. The translation must let the reader hear the unspoken implication or immediate emotional resistance.
- **Onomatopoeia, Tone, and Broken Speech**: Recast onomatopoeia, interjections, groans, stutters, dialects, and intentional grammatical flaws by function. Use natural phrasing breaks, repetition, and consistent word choices in the target language to preserve distinctiveness rather than doing mechanical dictionary transliteration.

For example, a brash youth saying `行くぞ` and a deferential maid saying `参りましょう` can be rendered respectively as "Let's roll!" and "Shall we depart?" Both literally mean "to set off," yet phrasing and tone cleanly establish the gap in status and personality.

## Writing System

Translations must use the target language's writing system. Source-language characters and orthographic marks (such as Japanese hiragana and katakana, the small tsu `っ`, the prolonged sound mark `ー`, dakuten `゛`, and handakuten `゜`), whether standing alone or attached to target-language text, constitute **foreign-script residue**.

When the target language does not use the Latin alphabet, Latin notations familiar to readers do not count as residue (such as common abbreviations like `HP`, `Lv`, `BGM`, as well as brand names, units, codes, and fixed identifiers); all other Latin-script text is translated according to its content.

When encountering special marks and ruby annotations, first confirm their function in the source text, then handle them according to the following rules:

- **Vocalization and Emotion Marks**: When small tsu, prolonged sound marks, dakuten, etc. express pauses, drawn-out sounds, urgency, staccato breaks, stuttering, or intense emotion, reconstruct them using target-language punctuation, word/syllable repetition, phrasing breaks, and interjections. For example, `あ゛あ゛っ` should be rendered naturally in the target language (such as "Aaaah—!"), whereas leaving source marks attached (such as "Ahっ" or "Ah゛") counts as foreign-script residue.
- **Purely Phonetic Ruby**: When ruby text merely indicates the pronunciation of a rare character or proper noun, translate the base text and retain the original ruby. For example, base text `漢` with ruby `かん` translated as base text "Han" while keeping ruby `かん` does not count as residue.
- **Semantic and Double-Meaning Ruby**: When ruby text carries a special reading, pun, loanword gloss, or specific form of address, translate the ruby text, or fold its meaning into the base text and remove the ruby. For example, base text `宇宙` ("universe") with ruby `そら` ("sky") translates to base text "universe" with ruby "sky"; base text `本気` ("serious") with ruby `マジ` ("for real") can be translated directly as "for real."

When retaining ruby, strictly follow the source text's ruby markup syntax. Exceptions are recognized only under the top three tiers of the "Criteria Hierarchy" in `SKILL.md` (such as protected structures, Glossary-enforced fixed renderings, or spellings explicitly specified by the user); similar residue in existing unreviewed translations in the project does not constitute an exception.

## Propositions, Identity, and Context

Before drafting, clarify the underlying proposition of the source text: who is involved, what happened, and what logical relation holds between components. Verify item by item:

- **Participants and Attribution**: Who is the agent, who is the patient/recipient, who is the perceiver, along with predication, possession, existence, and spatial location relations.
- **Modification and Scope**: Which clause or modifier restricts which core element.
- **Logical Operators**: Which layer is scoped over by negation, quantification, time, causality, modality, and conjecture (e.g., `Not everyone agreed.` means some disagreed, whereas translating it as "Everyone disagreed" corrupts the negation scope).

Forms of address, honorifics, self-references, pronouns, and omitted subjects depend heavily on speaker, addressee, referent, and the current stage of their relationship. When encountering single-sentence omissions or ambiguities, consult adjacent context to verify identity, perspective, and continuity; later facts may be used for disambiguation only if doing so does not spoil current narrative suspense or violate perspective access.

When evidence is insufficient, check additional context centered on the specific ambiguity; if decisive identity or propositional meaning still cannot be determined, leave it Pending rather than guessing. When multiple translations accurately fit the source proposition, select the best one according to the "Criteria Hierarchy" in `SKILL.md`.

## Terminology and Translated Names

Before adopting a recorded fixed translation, confirm that the currently matched occurrence genuinely corresponds to that entity's identity and applicability conditions; occurrences that coincide literally but refer to ordinary concepts should be translated normally according to context.

- **Function Before Literalism**: Protect the object's entity identity, core meaning, cultural standing, tonal color, and in-work function first, then decide between transliteration, semantic translation, or a hybrid.
- **Clear Systems and Tiers**: Personal names, place names, organizations, skills, titles, and items should each be named according to their naming function. Series relationships, hierarchies, opposing factions, and derivational morphology must remain clearly distinguishable in the target language.
- **Natural Usability and Consistency**: Translated names should be concise and natural, easy to embed in genuine dialogue and derived expressions. Keep the official rendering, short form, and aliases of the same entity consistent throughout the text; when sound, wordplay, and literal meaning cannot all be preserved at once, prioritize preserving the core in-work function rather than stuffing lengthy notes into the name itself.

## Avoiding Translationese and Recasting Natural Idiom

A translation that gets the meaning right while copying the source language's syntactic shell and lacking the target language's natural cadence still fails quality standards. Taking the target language (such as English) as an example, besides eliminating basic grammatical translationese, you must actively recast narrative texture:

|Issue Type|Stiff Translation Example|Natural Recast Example|Key Recasting Point|
|---|---|---|---|
|Pronoun & Possessive Redundancy|He raised his own hand and touched his own chin with his fingers.|He raised a hand to his chin.|Drop redundant possessives and pronouns when ownership is self-evident in context|
|Left-Branching Modifier Stacking|That wearing-a-red-hat girl whom we met at the station yesterday appeared again.|That girl we met at the station yesterday appeared again, still wearing her red hat.|Break apart nested pre-modifiers into sequential clauses|
|Nominalization & Weak Helper Verbs|We performed a modification of the operation plan and made a decision of withdrawal.|We revised the operation plan and decided to pull back.|Strip out generic helper verbs ("perform / make / conduct") and restore concrete strong verbs|
|Mechanical Passive Voice|The door was violently pushed open by him, and the light in the room was also turned on.|He shoved the door open and flicked on the room light.|Switch to an agent subject or natural active phrasing suited to target-language narrative habits|
|Rigid Paired Conjunctions|Because the rain outside was falling too heavily, therefore we canceled our outing.|The rain outside was coming down too hard, so we canceled the outing.|Let clause order or natural connectors convey causality instead of rigid paired conjunctions|
|Flat Mimetics & Sensory Words|She collapsed onto the ground drippingly and tremblingly-tremblingly.|Soaked to the bone, she crumpled to the floor, shivering uncontrollably.|Convert source-language mimetics into concrete verbs and vivid physical states in the target language|

## Quality Checks

Upon completing a translation or review, verify item by item against the source text and context:

1. **Propositions and Facts**: Any omissions, unprompted additions, or misaligned scope of negation or modification.
2. **Identity and Reference**: Whether omitted subjects, personal pronouns, forms of address, and self-references match the speaker, addressee, and relationship stage.
3. **Terminology and Consistency**: Whether proper nouns and fixed collocations satisfy Glossary conditions, and whether names and forms of address for the same entity stay consistent throughout.
4. **Writing System and Symbols**: Whether source-language residue such as kana, small tsu, or dakuten has been completely eliminated, and whether ruby annotations and protected structures follow the rules.
5. **Voice and Target-Language Readability**: Whether translationese has been eliminated, whether dialogue matches character voice and immediate breathing rhythm, and whether UI or narrative text fulfills its respective function.

Existing unreviewed translations do not constitute "established expression conventions of the work"; when the same defect recurs across large numbers of translations, identify it as a systemic issue and fix it uniformly. After revising, verify both source-text evidence and target-language readability, clearly stating the problem locations, grounds, and impact.
