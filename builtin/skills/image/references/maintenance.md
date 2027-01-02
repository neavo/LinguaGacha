# `.image` 资产维护、排障、精修与旧包迁移指南

本指南仅供主代理在触发以下情形之一时按需读取，常规自动翻译流程不使用：

1. QA `mergeQa` 返回非空 `repairsByAsset`；
2. 识图连续续跑 2 次后仍存在失败页，或需排查设备故障；
3. 维护已有 `.image` 资产或迁移旧契约图片包；
4. 用户明确指定页面或问题要求手工精修（多边形调掩码、补录漏检区域或逐区样式精修）。

## 1. 执行 QA 确定性改包

一律通过脚本入口修改，**禁止手改包内 JSON 或掩码文件**（缺少 `preparedDir` 时先按第 3 节准备）。同资产按「重擦 → 属性」依次处理，每步使用全新输出目录与归档路径（成功后更新 `preparedDir`）；末尾为 `editRegions` 时直接取其返回的 `package`，其余调 `image.pack(preparedDir, archivePath)`，只提交最终归档：

|动作|调用与约束|
|---|---|
|原区重擦|`image.editRegions(preparedDir, [{ pageId, regionId, erase }], outDir, archivePath, options?)`；`erase` 仅切 `'auto'` / `'contour'`|
|调整样式|`image.setStyles(preparedDir, [{ pageId, regionId, ... }])`；字段省略保持原值，`null`（或 `angle: 0`）清除恢复自动（`textColor` 不可为 `null`）|

`setStyles` 支持的区域样式字段（每次可合写多项）：

|字段|取值与约束|
|---|---|
|`font`|本机已安装字体族名（先经 `await image.listFonts()` 对照 `family`/`fullNames` 核对精确 `family`）；`null` 恢复内置字体|
|`fontWeight`|整数 `100..900`（常规 `400`、加粗 `700`，内置字体自动切换随包常规/粗体）；`null` 恢复常规|
|`fontSize`|整数 `>= 4`（精确锁定字号，QA 仅对大泡单字向下封顶，**禁试排**）；`null` 恢复自动|
|`textColor`|RGB `[r, g, b]`|
|`strokeColor`|RGB `[r, g, b]`；`null` 清除实测值并恢复自动反色|
|`strokeWidth`|数值 `0..30`（像素，`0` 关闭描边）；`null` 恢复自动公式|
|`angle`|顺时针 `(-180, 180]`；`0` 或 `null` 归正|

提交与收口：

1. 按 `project-operation` 单独提交 `files.replaces`（`inheritance_mode: 'inherit'`），核对继承回执。
2. 将本次改包涉及的页面记入 `repairedPages = [{ asset_path, pageId }]`，供 `diffQaReports` 纳入定点复核。

## 2. 排障与失败页兜底

- **指定推理设备**：仅用户指定设备或排查异常时，向 `image.scan`、`image.prepareAndPack`、`image.editRegions` 的末尾选项对象传入 `{ device }`（如 `{ device: 'cpu' }` 或 `{ device: 'gpu:0' }`，取值规则见主技能「环境与模型」）。
- **识图重试 2 次仍失败的个别页**：按 `collected.failedPages[]` 中的 `refFile` 与 `sheetFiles` 局部 `ws.emitImage` 看图补齐该页 `selected`/`translations`，或记录未决原因，不重跑成功页。

## 3. 准备可编辑目录与常规维护

重置对话、换机、`work/` 缺少原准备目录，或需要维护、精修、迁移已有 `.image` 资产时，将包成员准备到 `work/` 下的**全新**目录 `<dir>/package`：

```js
import { cp, mkdir, stat } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const source = 'sources/book.image';
const directory = 'work/image/maintain';

if ((await stat(source)).isDirectory()) {
  await mkdir(directory, { recursive: true });
  await cp(source, `${directory}/package`, { recursive: true });
} else {
  await image.unpack(source, directory);
}
```

准备好 `directory` 后，通过 `const { book, records } = image.read(directory)` 读取清单：

- **修正原文**：编辑 `${directory}/package/items.json` 中的 `message`，调 `image.pack(directory, output)` 重封包后按 `files.replaces` 提交。
- **调整字体、字重、字号、字色、描边或角度**：直接对 `directory` 调用第 1 节 `image.setStyles`，封包后按 `files.replaces` 提交。

## 4. 指定页面手工精修（多边形调掩码与漏检补录）

仅在**用户明确指定页面或问题要求精修**，或维护已有 `.image` 资产时按需使用（不依赖 `scanDir`）：

1. **输出刻度定位图**：调用 `image.inspectPage(preparedDirOrSource, { pageId, regionIds? }, previewPath)`（`previewPath` 须为新 PNG 路径），结合 `ws.emitImage(previewPath)` 核对整页 `0~1000` 归一化刻度网格、绿线（排版区）、洋红线（消字区）与返回的 `regions[].boxNorm`。
2. **批量编辑并封包**：用 `0~1000` 归一化顶点（每个多边形至少 `3` 点）汇总同资产操作，调用 `image.editRegions(preparedDir, edits, outDir, archivePath, options?)` 一次性编辑并封包：

|操作|`edits` 元素|
|---|---|
|原区补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点失真试 `'contour'`|
|多边形调掩码|`{ pageId, regionId, mode, polygons }`；`mode` 优先 `'add'`（另 `'remove'` / `'replace'`），可附 `erase`；`target` 默认 `'both'`（仅补擦 `'erase'`；仅调排版 `'layout'` 时省略 `erase`，传 `erase` 会顺带重擦）|
|手工补录漏检|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'` / `'block'`，`direction` 取 `'vertical-rl'` / `'horizontal-tb'`，`message` 非空，可选 `erase` / `font` / `fontWeight` / `fontSize` / `textColor` / `strokeColor` / `strokeWidth` / `angle`，新区域编号见返回的 `created`|

3. **提交与核对**：按 `project-operation` 提交 `files.replaces`（`inheritance_mode: 'inherit'`）；若包含新建区域，重读 `items` 后按 `created` 对应新条目提交译文并显式带 `status: 'PROCESSED'`；随后仅重渲受影响页面核对成图。

## 5. 迁移旧版 `.image` 资产

- **适用特征**：旧版 `.image` 的 `image.json` 中存在以下任一情形，按当前契约无法直接读取或导入：
  - 区域 `kind` 为旧值 `"unframed"`（无损映射为 `"block"`）；
  - 非空 `region.patch` 仅有 `{ path, box }` 而缺少 `mask`（拆存原补丁二值 alpha 为 `patch-masks/<pageId>/<regionId>.png` 并将补丁 alpha 置 `255`）；
  - 区域使用旧字段 `backgroundColor` 而缺少 `textColor`（按 sRGB 相对亮度换算等效黑白 `textColor`）。

### 在工作区无损转换

完成第 3 节目录准备后，将下方 Python 脚本保存为 `work/migrate-image-package.py` 并运行：

```js
import { uv } from '@lg/uv';
import * as image from '@lg-skill/image/scripts/image.mjs';

const missingPillow = uv.missing(image.PIP_DEPENDENCIES.filter((value) => value.startsWith('pillow==')));
if (missingPillow.length) await uv.run(['add', ...missingPillow]);
await uv.run(['run', 'python', '-I', '-B', '-X', 'utf8', 'work/migrate-image-package.py', `${directory}/package`]);
console.log(await image.pack(directory, 'work/migrated.image'));
```

```python
import json
import re
import sys
from pathlib import Path

from PIL import Image

root = Path(sys.argv[1])
manifest = root / "image.json"
book = json.loads(manifest.read_text(encoding="utf-8"))


def legacy_text_color(bg_rgb):
    linear = [
        (c / 255.0) / 12.92 if c / 255.0 <= 0.04045 else ((c / 255.0 + 0.055) / 1.055) ** 2.4
        for c in bg_rgb
    ]
    luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
    return [0, 0, 0] if (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) else [255, 255, 255]


for page in book["pages"]:
    for region in page["regions"]:
        if region.get("kind") == "unframed":
            region["kind"] = "block"
        if "backgroundColor" in region and "textColor" not in region:
            region["textColor"] = legacy_text_color(region.pop("backgroundColor"))
        patch = region["patch"]
        if patch is None or "mask" in patch:
            continue
        name = f"{page['pageId']}/{region['regionId']}.png"
        if not re.fullmatch(r"[\w-]+/[\w-]+\.png", name, re.ASCII):
            raise ValueError(f"Invalid patch member: {name}")

        patch_file = root / "patches" / name
        with Image.open(patch_file, formats=["PNG"]) as source:
            mask = source.getchannel("A")
            if any(mask.histogram()[1:255]):
                raise ValueError(f"Non-binary legacy alpha: {name}")
            pixels = source.copy()
        pixels.putalpha(255)

        patch["mask"] = f"patch-masks/{name}"
        mask_file = root / patch["mask"]
        mask_file.parent.mkdir(parents=True, exist_ok=True)
        mask.save(mask_file)
        pixels.save(patch_file)

manifest.write_text(json.dumps(book, ensure_ascii=False), encoding="utf-8")
```

### 继承译文并切换资产

1. 按 `project-operation` 的「方式二：新增对照后切换」提交 `files.creates`（目标为 `work/migrated.image`）并设 `inheritance_mode: "inherit"`，自动继承旧资产的全部已译条目。
2. 核对新资产的原文、继承译文及出图结果无误后，删除旧资产并将新资产恢复原 `file_path` 与 `sort`。

> [!WARNING]
> 不得对跨契约旧包使用 `files.replaces` 继承译文：替换继承会按当前契约解析工程中的旧包，会因契约不匹配直接失败。
