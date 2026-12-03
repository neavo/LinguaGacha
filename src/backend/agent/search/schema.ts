import type { SearchResponse } from "../../../domain/search";
import { Type, type Static } from "typebox";

export type { SearchResponse } from "../../../domain/search";

/** 公开参数同时用于生成模型声明和宿主校验。 */
export const SEARCH_INPUT_SCHEMA = Type.Object(
  {
    query: Type.String({ minLength: 1, pattern: "\\S" }),
  },
  { additionalProperties: false },
);
export type SearchInput = Readonly<Static<typeof SEARCH_INPUT_SCHEMA>>;
export const WORKSPACE_SEARCH_REQUEST_SCHEMA = Type.Object(
  {
    kind: Type.Literal("search"),
    ...SEARCH_INPUT_SCHEMA.properties,
  },
  { additionalProperties: false },
);
export type WorkspaceSearchRequest = Static<typeof WORKSPACE_SEARCH_REQUEST_SCHEMA>;
export type SearchPort = (input: SearchInput, signal: AbortSignal) => Promise<SearchResponse>;
