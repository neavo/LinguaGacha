# 已有 `.image` 资产维护、手工精修与旧包迁移

## 1. 准备可编辑目录

重置对话、换机、`work/` 缺少原准备目录，或需要直接维护、手工精修、迁移已有 `.image` 资产时，先加载图片技能的 `image` 模块，将包成员准备到 `work/` 下的**全新**目录 `<dir>/package`：

- **工程内已有资产**：`sources/<asset>` 已按 ZIP 成员展开为只读目录，直接复制到 `<dir>/package`。
- **外部 `.image` 归档文件**：调用 `image.unpack(source, directory)` 安全展开到 `<dir>/package`。

```js
import { cp, mkdir, stat } from 'node:fs/promises';

const source = 'sources/book.image';
const directory = 'work/image/maintain';

if ((await stat(source)).isDirectory()) {
  await mkdir(directory, { recursive: true });
  await cp(source, `${directory}/package`, { recursive: true });
} else {
  await image.unpack(source, directory);
}
```

## 2. 常规维护（当前契约资产）

准备好 `directory` 后，通过 `const { book, records } = image.read(directory)` 读取清单，并按需执行维护：

- **修正原文**：编辑 `${directory}/package/items.json` 中的 `message`，调用 `image.pack(directory, output)` 重新封包，再按 `files.replaces` 提交替换。
- **调整版式、字号、角度或字色**：直接对展开后的 `directory` 调用主技能中的 `splitBubble`、`mergeBubble`、`setFontSizes`、`setAngles` 或 `setTextColors`，封包后按 `files.replaces` 提交。
- **原区重擦、多边形调掩码或补录漏检区域**：按下方第 3 节执行。

## 3. 指定页面手工精修（多边形调掩码与漏检补录）

仅在**用户明确指定页面或问题要求精修**，或维护已有 `.image` 资产时按需使用；常规自动翻译与 QA 流程不调用。本节操作均不依赖原扫描目录（`scanDir`）：

1. **输出刻度定位图**：调用 `image.inspectPage(preparedDirOrSource, { pageId, regionIds? }, previewPath)`（`previewPath` 须为新 PNG 路径），结合 `ws.emitImage(previewPath)` 核对整页 `0~1000` 归一化刻度网格、绿线（排版区）、洋红线（消字区）与返回的 `regions[].boxNorm`。
2. **批量编辑并封包**：用 `0~1000` 归一化顶点（每个多边形至少 `3` 点）汇总同资产操作，调用 `image.editRegions(preparedDir, edits, outDir, archivePath)` 一次性编辑并封包：

|操作|`edits` 元素|
|---|---|
|原区补消字|`{ pageId, regionId, erase }`；常规 `'auto'`，复杂网点失真试 `'contour'`（整泡自动展开至子格）|
|多边形调掩码|`{ pageId, regionId, mode, polygons }`；指定物理子格或独立区，`mode` 优先 `'add'`（另 `'remove'` / `'replace'`），可附 `erase`；`target` 默认 `'both'`（仅补擦 `'erase'`；仅调排版 `'layout'` 时省略 `erase`，传 `erase` 会顺带重擦）|
|手工补录漏检|`{ pageId, create: { kind, direction, message, polygons } }`；`kind` 取 `'bubble'` / `'unframed'`，`direction` 取 `'vertical-rl'` / `'horizontal-tb'`，`message` 非空，可选 `erase` / `textColor` / `strokeColor` / `angle`，新区域编号见返回的 `created`|

3. **提交与核对**：按 `project-operation` 提交 `files.replaces`（`inheritance_mode: 'inherit'`）；若包含新建区域，重读 `items` 后按 `created` 对应新条目提交译文并显式带 `status: 'PROCESSED'`；随后仅重渲受影响页面核对成图。

## 4. 迁移旧版 `.image` 资产（缺少 `patch.mask` 或使用 `backgroundColor`）

- **适用特征**：旧版 `.image` 的 `image.json` 中，非空 `region.patch` 仅有 `{ path, box }` 而缺少 `mask`，或区域使用旧字段 `backgroundColor` 而缺少 `textColor`，按当前契约无法直接读取或导入。
- **无损原理**：
  - 旧版原图均为不透明图，旧补丁 PNG 的二值 alpha 通道即为精确覆盖掩码；将其拆存为 8-bit 灰度图 `patch-masks/<pageId>/<regionId>.png` 并将补丁 alpha 置为 `255`，即可无损保留消字结果、原图字节与条目身份。
  - 含有旧字段 `backgroundColor` 的区域按其 sRGB 相对亮度换算为等效黑白 `textColor`（`[0, 0, 0]` 或 `[255, 255, 255]`）并移除旧字段，沿用原有绘字明暗倾向。

### 在工作区转换

完成第 1 节目录准备后，将下方 Python 脚本保存为 `work/migrate-image-package.py` 并运行：

```js
import { uv } from '@lg/uv';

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
> 不得对跨契约旧包使用 `files.replaces` 继承译文：替换继承会按当前契约解析工程中的旧包，会因缺少 `patch.mask` 直接失败。
