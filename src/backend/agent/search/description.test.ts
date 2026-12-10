import { expect, it } from "vitest";
import { check_typescript } from "../../../test/typescript-fixture";
import { format_search_prompt } from "./description";

it("已配置搜索时声明可独立编译；未设置时不暴露 @lg/search 且保留 fetch 说明", () => {
  const available = format_search_prompt(true);
  const declaration = /```ts\n([\s\S]*?)\n```/u.exec(available)![1]!;
  check_typescript([
    `${declaration.replace("declare module '@lg/search'", "declare namespace Search")}
      const response = await Search.search({query: '查询'});
      const http: Readonly<{status:number; contentType:string; body:string}> = response;
      // @ts-expect-error 供应商只能由用户选择。
      Search.search({query: '查询', provider: 'deepseek'});
      // @ts-expect-error 供应商身份由宿主管理。
      response.provider;
      // @ts-expect-error URL 由宿主拥有。
      Search.search({query: '查询', url: 'https://example.com'});
      `,
  ]);

  const unavailable = format_search_prompt(false);
  expect(unavailable).not.toContain("@lg/search");
  expect(unavailable).toContain("fetch");
});
