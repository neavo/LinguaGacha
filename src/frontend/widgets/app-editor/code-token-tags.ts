import { tags, type Tag } from "@lezer/highlight";
export type AppCodeTokenKind =
  | "property"
  | "string"
  | "number"
  | "keyword"
  | "definition"
  | "type"
  | "comment";

/** 由文本生产者按 `start` 升序提供；正文块范围内可包含词法范围，与编辑校验标记独立。 */
export type AppViewerRange = {
  start: number;
  end: number;
  kind: AppCodeTokenKind | "text";
};

export const CODE_TOKEN_TAGS: readonly { tag: Tag | readonly Tag[]; kind: AppCodeTokenKind }[] = [
  {
    tag: [tags.definition(tags.variableName), tags.function(tags.variableName)],
    kind: "definition",
  },
  { tag: tags.propertyName, kind: "property" },
  { tag: tags.typeName, kind: "type" },
  { tag: tags.string, kind: "string" },
  { tag: tags.number, kind: "number" },
  { tag: [tags.bool, tags.null, tags.keyword], kind: "keyword" },
  { tag: tags.comment, kind: "comment" },
];
