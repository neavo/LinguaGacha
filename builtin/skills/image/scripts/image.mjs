import path from "node:path";

import * as generic from "@lg/generic";
import * as sdk from "@lg/image";

import { edit_regions, prepare_book, repartition, set_image_bubble_layout } from "./pages.mjs";

export { render } from "./render.mjs";
export {
  planRecognize,
  readRecognizeShard,
  mergeRecognize,
  buildImportUpdates,
} from "./recognize.mjs";
export { planQa, readQaShard, mergeQa, diffQaReports } from "./qa.mjs";
export { missing_models, prepare_models } from "./models.mjs";

// 两个技能共用 uv 环境。升级 ORT 或 OCR 时，同步更新 `media/scripts/media.mjs` 中相同包的版本。
export const PIP_DEPENDENCIES = [
  "numpy==2.5.5",
  "onnxruntime==1.32.0",
  "onnxruntime-ep-webgpu==0.6.0",
  "opencv-python-headless==5.1.0.95",
  "pillow==13.0.0",
  "pyclipper==1.4.0",
];

export {
  scan,
  inspectGroup,
  inspect_page as inspectPage,
  set_image_font_sizes as setFontSizes,
  set_image_text_colors as setTextColors,
  set_image_angles as setAngles,
} from "./pages.mjs";

/** 将指定气泡切换为分格排版。 */
export function splitBubble(directory, target) {
  return set_image_bubble_layout(directory, target, "split");
}

/** 将指定气泡切换为整泡排版。 */
export function mergeBubble(directory, target) {
  return set_image_bubble_layout(directory, target, "whole");
}

/** 旧图片包只安全展开，Agent 在 `package/` 中按实际语义构造当前材料。 */
export async function unpack(source, directory) {
  directory = path.resolve(directory);
  const packageDirectory = path.join(directory, "package");
  const result = await generic.unpack(source, packageDirectory);
  return { directory, package_directory: packageDirectory, members: result.members };
}

/** 读取准备目录的清单和原文。 */
export function read(directory) {
  return sdk.read_image_package_manifest(path.resolve(directory, "package"));
}

/** 带上归档位置与成员数。清单由工作目录的入口核对。 */
async function write_package(directory, output) {
  const { output_path, members } = await generic.pack(path.resolve(directory, "package"), output);
  return { package: output_path, members };
}

/** 根据工作目录清单封包，入库时核对成员集合。 */
export async function pack(directory, output) {
  const { book } = read(directory);
  return {
    ...(await write_package(directory, output)),
    pages: book.pages.length,
    items: sdk.select_image_regions(book).size,
  };
}

/** 准备图像材料并封包。`readingDirection` 与 `spreadPageIds` 仅调整同页条目顺序。 */
export async function prepareAndPack(directory, selected, output, archive, options) {
  const prepared = await prepare_book(directory, selected, output, options);
  return { ...prepared, ...(await write_package(prepared.directory, archive)) };
}

/** 批量执行多边形掩码编辑、按需补消字或漏检区域新建，并原子封装为 `.image` 资产包。 */
export async function editRegions(directory, edits, output, archive, options) {
  const edited = await edit_regions(directory, edits, output, options);
  return { ...edited, ...(await write_package(edited.directory, archive)) };
}

/** 按提交顺序重分格并封包。纯拆分复用原排版掩码与消字补丁。 */
export async function repartitionAndPack(
  directory,
  correction,
  previous,
  output,
  archive,
  options,
) {
  const prepared = await repartition(directory, correction, previous, output, options);
  return { ...prepared, ...(await write_package(prepared.directory, archive)) };
}
