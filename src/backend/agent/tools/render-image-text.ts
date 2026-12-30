import path from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import {
  IMAGE_TEXT_RULES,
  type ImageTextBatchResult,
  type ImageTextPage,
  type ImageTextPaint,
  type ImageTextRenderOperation,
} from "../../../shared/image-text";
import { IMAGE_TEXT_PAGE_SCHEMA } from "../../../shared/image-text-schema";
import type { NativeFs } from "../../../native/native-fs";
import { AGENT_WORKSPACE_WORK_ROOT } from "../workspace/runtime/policy";

const REQUEST = Type.Object(
  {
    kind: Type.Literal("render_image_text"),
    paths: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 100 }),
  },
  { additionalProperties: false },
); // 工作区批绘字 IPC 请求契约。

export type WorkspaceRenderImageTextRequest = Static<typeof REQUEST>; // 工作区发往宿主的批绘字请求类型。
export type WorkspaceRenderImageTextResult = {
  sheets: string[]; // 落盘到 `work/` 的临时图集 PNG 路径，由调用方合成后清理。
  pages: ImageTextPaint[][]; // 与输入页一一对应的各区域绘字定位结果。
};
export type WorkspaceRenderImageTextPort = (
  request: WorkspaceRenderImageTextRequest,
  signal: AbortSignal,
) => Promise<WorkspaceRenderImageTextResult>; // 工作区批绘字宿主桥接端口。

/** 绘字窗口由宿主收尾，图集 PNG 通过工作区临时文件交接，IPC 仅返回轻量坐标清单。 */
export function create_image_text_renderer(options: {
  root: string;
  nativeFs: NativeFs;
  host: (
    operation: ImageTextRenderOperation,
    signal?: AbortSignal,
  ) => Promise<ImageTextBatchResult>;
}): WorkspaceRenderImageTextPort {
  return async (request, signal) => {
    signal.throwIfAborted();
    const fs = options.nativeFs;
    const work = path.resolve(options.root, AGENT_WORKSPACE_WORK_ROOT);
    const root = fs.real_path(work);
    const maximum = IMAGE_TEXT_RULES.maximumMaterialBytes;
    let fileBytes = 0; // 批内输入 JSON 总字节计数
    let distanceBytes = 0; // 批内解码后距离场总字节计数
    const pages: ImageTextPage[] = []; // 按输入顺序收集校验后的各页区域

    for (const inputPath of request.paths) {
      const file = fs.real_path(path.resolve(options.root, inputPath));
      const relative = path.relative(root, file);
      if (
        !relative ||
        path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`)
      )
        throw new Error("Text layout file is outside the workspace");
      const info = fs.stat(file);
      fileBytes += info.size;
      if (!info.isFile() || fileBytes > maximum * 2)
        throw new Error("Image text material budget exceeded");
      const page: unknown = JSON.parse(fs.read_text_file(file));
      if (!Check(IMAGE_TEXT_PAGE_SCHEMA, page))
        throw new Error("Invalid workspace render_image_text request.");
      for (const {
        size: [width, height],
        distance,
      } of page) {
        const size = width * height * 4;
        distanceBytes += size;
        if (distanceBytes > maximum || Buffer.byteLength(distance, "base64") !== size)
          throw new Error("Invalid image text distance field");
      }
      pages.push(page);
    }

    const rendered = await options.host({ kind: "render_image_text", pages }, signal);
    signal.throwIfAborted(); // 停止后不再写入图集文件。

    const sheets: string[] = []; // 本批落盘的临时图集 PNG 路径，由调用方合成后清理
    try {
      for (const bytes of rendered.sheets) {
        const output = path.resolve(options.root, AGENT_WORKSPACE_WORK_ROOT, `${randomUUID()}.png`);
        await fs.write_file(output, bytes);
        sheets.push(output);
      }
    } catch (error) {
      for (const written of sheets) fs.unlink(written, { force: true });
      throw error;
    }
    return { sheets, pages: rendered.pages };
  };
}

/** 在工作区与 Electron 宿主之间校验绘字数据。 */
export async function execute_render_image_text_request(
  request: unknown,
  signal: AbortSignal,
  render: WorkspaceRenderImageTextPort | undefined,
): Promise<WorkspaceRenderImageTextResult> {
  if (!Check(REQUEST, request)) throw new Error("Invalid workspace render_image_text request.");
  if (!render) throw new Error("Image text renderer unavailable.");
  return render(request, signal);
}
