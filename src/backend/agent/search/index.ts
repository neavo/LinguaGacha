import { workspace_requests } from "../workspace/runtime/request-channel";
import type { SearchInput, SearchResponse } from "./schema";

export type { SearchInput, SearchResponse } from "./schema";

/** 通过宿主执行搜索，工作区只提交查询词。 */
export async function search(input: SearchInput): Promise<SearchResponse> {
  return workspace_requests().call({ ...input, kind: "search" });
}
