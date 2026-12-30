# 视觉 QA 执行指南（仅 QA 子代理）

本指南仅供隔离的视觉 QA 子代理执行分片验收，聚焦核图、判定与输出结构化 JSONL（不改工程、不调用改包或扫描脚本、不对正常译文润色）。

## 1. 逐批看图与增量落盘

1. **首批合并**（单脚本完成）：

```js
import { readFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

const shard = image.readQaShard(qaPlanPath, shardId, await ws.readDataset('items'));
console.log({ shardId: shard.shardId, batches: shard.batches.length, unbound: shard.unboundEntries, glossary: (await ws.readDataset('glossary')).length });
console.log((await readFile('project-knowledge.md', 'utf8').catch(() => '')).slice(0, 800));
console.log(shard.batches[0].compactText);
await Promise.all(shard.batches[0].imageFiles.map((f) => ws.emitImage(f)));
```

2. **逐批推进**（每批同脚本追加 1 行 JSONL 至 `${ws.workDirectory}/qa-result.jsonl` 并输出下一批，末批写完即结束）：

```js
import { appendFile } from 'node:fs/promises';
import * as image from '@lg-skill/image/scripts/image.mjs';

await appendFile(`${ws.workDirectory}/qa-result.jsonl`, JSON.stringify({ reviewedPages: ['book/01.jpg'] }) + '\n');
const next = image.readQaShard(qaPlanPath, shardId, await ws.readDataset('items')).batches[nextIndex];
if (next) {
  console.log(next.compactText);
  await Promise.all(next.imageFiles.map((f) => ws.emitImage(f)));
}
```

- **看图门闩**：每页仅看 1 次，总看图次数 `<= shard.batches.length`（`imageFiles` 为空为续传文字，勿重发图）；禁读包内底层目录、扫描中间文件或脚本源码，禁裁剪缩放或联网查原文。

## 2. JSONL 输出协议

每批 1 行合法 JSON，`reviewedPages` 必填，无记录的可选字段整键省略：

```json
{"reviewedPages":["book/01.jpg"],"itemUpdates":[{"item_id":12,"status":"PROCESSED","reason":"启用旁白"},{"item_id":15,"dst":"修正译文","status":"PROCESSED","reason":"补漏字"}],"packageRepairs":[{"asset_path":"book.image","action":"setStyles","params":[{"pageId":"<完整UUID>","regionId":"r0002","textColor":[255,255,255],"strokeColor":null}]}],"acceptedMinor":["book/01.jpg r0003 轻微碰边"],"unresolved":[{"asset_path":"book.image","pageId":"<完整UUID>","path":"book/01.jpg","regionId":"","issue":"左下角小字漏检"}]}
```

|字段|结构与约束|
|---|---|
|`reviewedPages`|已核页面路径数组，如 `["book/01.jpg"]`|
|`itemUpdates`|`[{ item_id, dst?, status?, reason? }]`；**启用准确预译时仅传 `{ item_id, status: "PROCESSED" }`，严禁复述抄写 `dst`**（防长段截断）；无需改动项省略|
|`packageRepairs`|`[{ asset_path, action, params }]`；`action` 仅限 `editRegions`（仅原区切 `erase: "auto" \| "contour"`，**禁传 `polygons`/`mode`/`create`**）与 `setStyles`；`params` 统一为对象数组，每项须带完整 `pageId` 与真实 `regionId`|
|`acceptedMinor`|放行轻微瑕疵简述数组|
|`unresolved`|`[{ asset_path, pageId, path, regionId, issue }]`；记录跨分片争议、难修视觉问题，以及常规流程不手画框的偶现漏检（`regionId` 填 `""`，写明位置与原文概要）|

`packageRepairs` 各 `action` 的 `params` 项结构（每项均必填 `pageId`、`regionId`）：

|action|`params` 项附加字段|
|---|---|
|`editRegions`|`erase`: `'auto' \| 'contour'`（禁传 `polygons`/`mode`/`create`）|
|`setStyles`|按需组合：`textColor`（RGB `[r, g, b]`，不可为 `null`）、`strokeColor`（RGB 或 `null` 恢复自动反色）、`strokeWidth`（`0..30` 或 `null`）、`angle`（`(-180, 180]`，`0`/`null` 归正）、`fontSize`（整数 `>= 4` 或 `null`，仅对超大字向下封顶且小于当前 `fs` 与短边）、`font`/`fontWeight`（仅按用户明确要求时修改）|

## 3. 内容取舍准则

独立封面、UI 或用户指定范围时以用户要求为准；`bubble`（气泡）与 `block`（无框）统一按文本职能裁决：

|处置|文本职能与典型范围|
|---|---|
|应译（`PROCESSED`）|对白、独白、心声、呐喊、旁白、导语、回忆、后记、低语、手写吐槽与人物/动作箭头注解；纯底或清晰印刷的章节/话数/作品标题、时间地点说明、人物/设定简介、导语署名、剧情梗概、卷间作者专栏；推进剧情或笑点的画面内可读文字（传单、信件、纸条、手机短信、屏幕新闻、关键名牌与告示）|
|保留原图（`EXCLUDED`）|纯拟声/拟态/特效氛围字（无完整语义的音效词），作品 LOGO 与视觉主导的超大招式艺术字（尤其压复杂画稿或拆碎大字）；与剧情无关的背景环境字（店招、包装、服饰、车身字等）；分镜外出版杂项（页边广告长栏、页码、整页制作人员/版权声明、水印、刊名）；画稿误检，以及消字明显损画的非核心字|

- `block`（青细框）默认 `EXCLUDED` 仅是工程安全阀，**不代表默认不译**；连贯成句、多行或成段正文（非出版广告/版权声明）均按应译处理，仅零星孤立且难辨用途的短词留原图。

## 4. 判定与修复梯队

对照左原图、右译图与 `compactText`，**优先条目修改（0 换包），其次一次性确定性改包，严禁开放式试探**：

|检查项 / 画面观察|判定与一步解法|
|---|---|
|青细框（`EXCLUDED` 原图保留）|逐条按方位与 `srcFs` 对照左图判定职能（禁因版面密集跳过或臆断「窄栏装不下」，装不下交排版引擎裁决）：属应译项一律启用（预译准确只改 `status: "PROCESSED"`；误读或乱码但左图清晰时重写 `dst` 并启用）；仅拟声/LOGO/超大艺术字、出版广告、误检或左图模糊难辨时留原图|
|已译 `bubble` 与相邻区域|对照左图修正明显 OCR 误读（专名、词义、引号偏差，经 `itemUpdates` 改 `dst`）；连体气泡分布失衡或串句时经 `itemUpdates` 重分或对调各格 `dst`；单泡误拆或拆碎的相邻 `block` 由主区填完整译文，被吸收邻区设 `PROCESSED` + `dst: ""`（仅消字）；属不译项或消字损画的非核心 `block` 设 `EXCLUDED` 还原原图|
|黄粗框 `translation_incomplete` / `EXTREME_SMALL`|缺译文补译或设 `EXCLUDED`；`EXTREME_SMALL` 删硬换行 `\n`、精简译文、查串框或设 `EXCLUDED`，**禁锁高字号试排**|
|红粗框 `erase_failed` / `layout_no_fit`|`erase_failed` 非核心设 `EXCLUDED`，必译项用 `editRegions` 切 `erase: 'contour' \| 'auto'`；`layout_no_fit` 删硬换行、精简译文或排除误框（**禁锁字号试排**）|
|融色、歪斜与大泡单字巨字|经 `setStyles` 一步修正：彩底融色给 `textColor`（配 `strokeColor: null` 恢复自动反色或指定描边色）；明显误倾传 `angle: 0` 归正；仅明显超大字（远高于同页常规字号）传 `fontSize` **向下封顶**，**严禁对低字号或小框锁高字号**|
|偶现画面漏检|常规流程禁手画多边形；记入 `unresolved`（`regionId: ""`）留待交付说明汇报|

- **必须修复（禁入 `acceptedMinor`）**：漏译青细框应译正文、明显 OCR 误读、连体气泡分布失衡/串序、串页串框、未擦原字、跨框线、LOGO 擦毁叠字、彩底融色、`EXTREME_SMALL`、黄红框及明显残笔/误擦。
- **允许放行（可记入 `acceptedMinor`）**：不影响辨读的轻微碰边、轻微角度/色差偏差及细小网点瑕疵。
