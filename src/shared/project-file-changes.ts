import type { GodotPackOrder } from "./godot";
import { ITEM_FILE_TYPES } from "../domain/item";
import type { ImportInheritanceMode } from "./translation-inheritance";
import { Type, type Static } from "typebox";

/** 按输入顺序返回内置能力识别的来源资产，未匹配格式不计为失败。 */
export const SOURCE_INSPECTION_SCHEMA = Type.Object(
  {
    source_path: Type.String({ description: "传入的原始来源路径。" }),
    files: Type.Array(
      Type.Object(
        {
          path: Type.String({
            description: "候选资产的物理来源路径，可单条传入 `files.creates`。",
          }),
          file_path: Type.String({
            description: "直接导入外层 `source_path` 时，此项对应的工程资产路径。",
          }),
          kind: Type.Union([Type.Literal("file"), Type.Literal("game")], {
            description: "`file` 表示单文件，`game` 表示作为整体导入的游戏资产。",
          }),
          file_type: Type.Union([Type.Enum(ITEM_FILE_TYPES), Type.Null()], {
            description: "按来源已确定的资产格式；为 `null` 时表示须在解析内容后确定具体格式。",
          }),
        },
        { additionalProperties: false },
      ),
    ),
    godot_packs: Type.Array(
      Type.Object(
        {
          game_root: Type.String({ description: "Godot 游戏根目录路径。" }),
          game_name: Type.String({ description: "Godot 游戏名称。" }),
          external_pcks: Type.Array(Type.String(), {
            description: "发现的外部 `.pck` 包名列表；至少 2 个时须由用户确认覆盖顺序。",
          }),
        },
        { additionalProperties: false },
      ),
      { description: "识别到的 Godot 外部资源包信息。" },
    ),
    failures: Type.Array(
      Type.Object({ path: Type.String(), message: Type.String() }, { additionalProperties: false }),
      { description: "读取或识别失败的来源路径与原因。" },
    ),
  },
  { additionalProperties: false },
);
export type SourceInspection = Static<typeof SOURCE_INSPECTION_SCHEMA>;

/** 单资产来源可显式指定工程路径。 */
export type ProjectFileCreate = {
  source_path: string;
  file_path?: string;
  godot_pack_orders?: readonly GodotPackOrder[];
  inheritance_mode?: ImportInheritanceMode; // 缺省不继承。
};

/** 以单个同格式新来源整包替换已有工程资产。 */
export type ProjectFileReplace = {
  file_path: string;
  source_path: string;
  inheritance_mode: ImportInheritanceMode;
};

/** 按来源汇总已提交资产。 */
export type AppliedFiles = {
  created: {
    source_path: string;
    files: number;
    items: number;
    inherited: number; // 继承前未完成、继承后已完成的条目数。
    contested: number[][]; // 实际票选且有多种译文结果的已提交条目 ID，按 `src` 与 `name_src` 分组。
    parse_failed: string[]; // 原稿已保存，文本解析失败。
  }[];
  replaced: {
    file_path: string;
    source_path: string;
    preserved: number; // 替换时按稳定身份精确保留的已完成条目数。
    inherited: number; // 其余未命中项按原文继承填充的条目数。
    contested: number[][];
  }[];
  updated: number;
  deleted: number;
};
