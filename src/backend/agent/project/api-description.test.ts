import { describe, expect, it } from "vitest";

import { check_typescript } from "../../../test/typescript-fixture";
import { format_project_typescript_api } from "./api-description";

describe("@lg/project 模型声明", () => {
  it("从运行时选项与结果 Schema 生成可编译声明", () => {
    const declaration = format_project_typescript_api();
    expect(declaration).toContain(
      "function generateFiles(options?: GenerateFilesOptions): Promise<TranslationFileGenerationResult>;",
    );
    expect(declaration).toContain("renpy_tl_reports?:");
    check_typescript([
      [
        declaration.replace("declare module '@lg/project' {", "declare namespace ProjectApi {"),
        "type CheckedOptions = Parameters<typeof ProjectApi.generateFiles>[0];",
        "const options: CheckedOptions = { renpy: { mode: 'tl', font: 'none' } };",
        "void options;",
      ].join("\n"),
    ]);
  });
});
