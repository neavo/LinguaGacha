import { create_schema_renderer } from "../workspace/schema-description";
import { SEARCH_INPUT_SCHEMA } from "./schema";

const renderer = create_schema_renderer(new Map()); // 用于将 TypeBox Schema 渲染为 TypeScript 参数类型

/** 已配置有效搜索模型时注入的顶层系统提示，声明 `@lg/search` 调用契约。 */
const AVAILABLE_SEARCH_PROMPT = [
  "# 网页搜索",
  "",
  '- 需要联网检索资料时，在 `workspace_run` 脚本中通过 `import { search } from "@lg/search"` 调用，传入非空 `query`。',
  "- HTTP 错误（含鉴权或配额失败）会返回原始响应，请结合 `status` 与 `body` 判断结果。",
  "- 访问已知网址请直接使用 `fetch`，无需调用 `@lg/search`。",
  "",
  "```ts",
  "declare module '@lg/search' {",
  `  export function search(input: ${renderer.render(SEARCH_INPUT_SCHEMA)}): Promise<Readonly<{`,
  "    status: number;",
  "    contentType: string;",
  "    body: string;",
  "  }>>;",
  "}",
  "```",
].join("\n");

/** 未设置搜索模型时注入的顶层系统提示，阻止无效搜索尝试并明确保留 `fetch` 访问已知网址的能力。 */
const UNAVAILABLE_SEARCH_PROMPT = [
  "# 网页搜索",
  "",
  "- 当前未设置搜索模型，无法进行联网搜索。",
  "- 需要联网检索时向用户说明需先在「模型管理」中配置搜索模型，然后基于现有材料和能力继续。",
  "- 访问已知网址仍可直接在 `workspace_run` 中使用 `fetch`。",
].join("\n");

/** 按当前搜索配置生成动态系统提示段，避免未设置搜索模型时诱导无效调用。 */
export function format_search_prompt(available: boolean): string {
  return available ? AVAILABLE_SEARCH_PROMPT : UNAVAILABLE_SEARCH_PROMPT;
}
