---
name: anim
description: 翻译、审校、分析、修改 ANIM / CROWD 引擎游戏（*_sce.dat、*_define.dat、*.gax、*.eog）前必须加载
---

内置解析器不识别 ANIM / CROWD 引擎（含 `ANIM.teamMM`、`ANIM Mother&Wife` 等同源子品牌）游戏，本体脚本与主窗标题须经 `generic-package` 封装为 `.generic` 通用包进入工程。本技能覆盖全部代际，仅按**外置脚本版**与**单文件虚拟封装版**分流，统一采用「**SJIS 安全隧道 + 32 位 `winmm.dll` 代理（0 字节改主程序，默认汉化主窗标题）+ 私有校准 `LGBaseFont-AN.ttf`**」路线。

- 跨代码页通则、32 位代理构建与隔离排障红线按需读取 `generic-package` 的 `references/win32-compat.md`；
- ANIM 专属故障面、`buildAnimHooksC()` 挂钩规格、单文件虚拟封装隔离导出协议与实机排障要点按需读取 [runtime-compat.md](references/runtime-compat.md)。

# 来源调查

## 双分支识别与防误判

用 `inspectAnimExe(exePath)` 核查目录中的 `.exe`（自动排除 `DirectX/dxwebsetup.exe` 等非引擎程序），结合根目录是否存在外置 `*_sce.dat` / `*_define.dat` 判定分支：

- **外置脚本版**：根目录存在加密 `*_sce.dat`（及可选 `*_define.dat`）。无论音频与立绘是纯 `.pck`、全散装 `.eog`/`.psb` 还是混装，处理流程完全一致；**不可凭缺少 `.pck` 或 `psbpack.dat` 漏判初代 E-mote 版**。
- **单文件虚拟封装版**：根目录缺失外置 `*_sce.dat`/`*_define.dat` 且主程序为高熵虚拟封装（如 Enigma）并静态导入 `winmm.dll`。按 [runtime-compat.md](references/runtime-compat.md) 的隔离导出协议原样导出 `*_sce.dat`、`*_define.dat`（及可选主窗标题）后再进入常规封包。
- **内置扫描误报说明**：`@lg/project` 的 `inspectSources` 会把 `voice/*_wave.pck` 误判为 Godot PCK 并报解析错误，属已知误报，用 `readAnimPck(filePath)` 核验归属后忽略即可。

## 材料归属与可译边界

|材料形态|常见位置与特征|归属与处理原则|
|---|---|---|
|主剧情脚本|根目录外置或隔离导出的 `*_sce.dat`|本体主入口；经 `readSce()` 解析，提取全部 `hasNonAscii === true` 条目（含剧情、去重说话人、选项；正文可能以 `@[` 或 `@c...` 开头，**不可凭首字节过滤**），纯 ASCII 资源/指令标识全部排除|
|系统与回想定义档|根目录外置或隔离导出的 `*_define.dat`|经 `scanDefineStrings()` 排查：早期作可为 0 条；中后期常含角色档案、词典（含与正文成对的纯 ASCII 词条标题）、回想说明、流程图与默认称呼/样句，**不可遗漏**；已自动排除系统字体名与配置标识|
|主程序窗口标题|外置版由 `inspectAnimExe()` 自动从 `.rdata` 提取；虚拟封装版优先取隔离导出的 `window_title.txt`，否则回退 `inspectAnimExe().productName`|作为普通待译条目合入同一 `.generic` 包**默认汉化**，写回时交由 `winmm.dll` 代理层替换（0 字节改 EXE）|
|外置说明文档|根目录 `readme.txt`|核验原编码（早期 `CP932`、后期常为 `UTF-16LE BOM`）后按内置 `TXT` 独立导入；保留原编码记录供交付还原|
|媒体与运行库|`cg/*.gax`、`cg/psbpack.dat`、`cg/*.psb`、`voice/*_wave.pck`、`bgm/*.eog`、`voice/*.eog`、主 `.exe`、`emotedriver.dll`|默认 0 字节原样保留；用 `readAnimPck(path)` / `isAnimEog(path)` 抽样取证。仅用户明确要求汉化贴图文字时才经 `unpackGax()` / `packGax()` 处理 `cg/*.gax`|

# 导入准备

## 自包含原语与接口速查

`anim.mjs` 完全独立、零外部依赖，来源调查可直接通过 `@lg-skill/anim/scripts/anim.mjs` 导入；封包时将 4 个共享/引擎模块拷入 `work/pkg/`，包内脚本仅使用同目录相对导入：

```js
import { copyFile, mkdir } from "node:fs/promises";
await mkdir("work/pkg", { recursive: true });
await copyFile(ws.skillPath("generic-package", "scripts/encoding.mjs"), "work/pkg/encoding.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/font.mjs"), "work/pkg/font.mjs");
await copyFile(ws.skillPath("generic-package", "scripts/proxy-dll.mjs"), "work/pkg/proxy-dll.mjs");
await copyFile(ws.skillPath("anim", "scripts/anim.mjs"), "work/pkg/anim.mjs");
```

本引擎常用导出与契约（`generic-package` 公共原语返回形状见 `win32-compat.md`）：

|模块|常用导出与输入输出契约|ANIM 专属要点|
|---|---|---|
|`./anim.mjs`<br>调查与脚本|`inspectAnimExe(pathOrBuf)` → `{ classification, isVirtualBundle, importsWinmm, importsEmote, windowTitle, scriptPrefix, productName, importDlls, maxEntropy, animRefs, sections }`<br>`readSce(pathOrBuf)` → `{ strings: [{ index, bytes, text, hasNonAscii }], ... }`<br>`writeSce(orig, replacements)` / `verifySce(out, orig, { expectedChangedIndices })`<br>`scanDefineStrings(pathOrBuf)` → `{ strings: [{ start, end, bytes, text, kind, recordId? }], ... }`<br>`patchDefine(orig, edits)` / `verifyDefine(out, orig, { expectedEdits })`|`writeSce` 严禁空串、`\0` 与超 `960 B`；`readSce` 与 `scanDefineStrings` 均已解码 `text` 字段|
|`./anim.mjs`<br>代理与外围|`buildAnimHooksC({ fontFile?, fontFamily?, windowTitle?, enablePatchRedirect?, enablePathBridge? })` → `hooks.c` 源码<br>`buildVirtualExportHooksC(dumpDir, { prefixes? })` → 隔离导出 `hooks.c` 源码<br>`readAnimPck(pathOrBuf)` → `{ count, entries }`；`isAnimEog(pathOrBuf)` → `boolean`<br>`unpackGax(pathOrBuf)` → `{ header20, pngBytes }`；`packGax(pngBuf, header20?)`|正式代理一律由 `buildAnimHooksC()` 生成，无需手写 C 钩子；`readAnimPck`/`isAnimEog` 传文件路径即可，不将百兆载荷读入内存|
|`./encoding.mjs` / `./font.mjs` / `./proxy-dll.mjs`|`createSjisTunnel`；`calibrateTtfFont`、`verifyCalibratedTtf`；`buildProxyScaffold`、`parsePeExports`、`ZIG_CC_X86_BASE_ARGS`|字体族名固定 `LGBaseFontAN`、文件名 `LGBaseFont-AN.ttf`；代理目标固定 `winmm.dll`|

## 单包冻结与 `text_preserve` 衔接

- **共享隧道单包**：同一游戏共用 SJIS 隧道的 `*_sce.dat`、（如有）含文本 `*_define.dat`（虚拟封装版冻结隔离导出的原字节）与主窗标题条目（`kind: "window_title"`）封装进**单个扁平 `.generic` 包**（如 `script.generic`）；写回脚本直接在构建阶段调用 `buildAnimHooksC()` 生成 `hooks.c`。
- **发起批量翻译前的文本保护**：核查已提取条目中实际出现的 ANIM 非语义控制符（`@n`、`@k`、`@r`、`@gn\d+`、`@c[0-9a-fA-F]{8}`、`@[wh]\d+`），按 `text-preserve` 技能纳入文本保护规则，防止翻译截断颜色码或触发 `@gnNN` 外文残留误报。**严禁将含待译正文的 `@[正文:注音]` 整段纳入保护**。

# 原稿与条目

- **结构化私有定位**（保留在 `items.json` 中，不依赖行号或正则自举）：
  - 主脚本条目：`{ file: "<name>_sce.dat", index }`（0-based 字符串池下标）；
  - 定义档条目：`{ file: "<name>_define.dat", start, end, kind, recordId? }`（解密体精确字节区间）；
  - 主窗标题条目：`{ kind: "window_title", origTitle }`（仅 1 条，写回时传入 `buildAnimHooksC({ windowTitle })`）。
- **说话人天然去重**：`*_sce.dat` 字符串池对说话人名去重存储，翻好说话人条目即全局同步，无需靠语音文件名猜测拼接。
- **控制符与注音处理**：
  - 成对保留 `@cAARRGGBB`/`@r` 与 `@n`、`@k`、`@gnNN`、`@wNN`/`@hNN`，写回不得丢失或改写参数长度；
  - `@[正文:注音]` 按语义分流：普通读音假名（如 `@[千夏:ちなつ]`）剥离假名保留中文正文，旁点或双关（如 `@[女:・]`）保留结构并同步处理。

# 翻译后检查

译文写入后，对**全部待写回条目（含 `RULE_SKIPPED` 透传项）**批量执行以下 5 项检查：

|检查项|判定标准|修正动作|
|---|---|---|
|隧道编码与字体覆盖|全量待写回脚本与定义文本（`window_title` 走 UTF-16 不经隧道）通过 `tunnel.encode()` 且无非 BMP 字符；含主窗标题在内的全字符通过 `verifyCalibratedTtf(..., { familyName: "LGBaseFontAN", requiredChars })`|清除非 BMP 字符或孤立变体选择符，确保 `cmap` 0 缺字|
|非空与字节上限|`*_sce.dat` 每条编码字节 `1 <= len <= 960` 且不含 `0x00`；`*_define.dat` 与 `window_title` 非空且不含 `0x00`|收短超长译文；绝不将原非空条目改为空串（会截断后续全剧）|
|控制符与注音清理|原文与译文的 `@n`/`@k`/`@r`/`@gnNN`/`@cAARRGGBB`/`@wNN`/`@hNN` 数量与参数一致；无残留普通读音 `@[...:...]` 或残破括号（扫描假名残留时排除中点 `・` `U+30FB`）|补齐丢失或截断的控制符，剥离残留假名注音与多余繁异体|
|跨源译名一致|交叉核对 `*_sce.dat` 去重说话人、`*_define.dat` 档案/词典/回想/流程图、主窗标题与 `readme.txt` 作品名|统一分歧译名|
|外置说明编码与专名|核对 `readme.txt` 中的程序名、文件名、DLL 名与路径未被误译；记录原件编码（`CP932` 或 `UTF-16LE BOM`）|还原被误译的文件/程序名|

# 写回与验证

## 1. 独立重建与只读门禁

写回前先读取 `generic-package` 的 `references/win32-compat.md` 与本技能 [runtime-compat.md](references/runtime-compat.md)。正式交付脱离 `work/`，仅凭工程 `.generic` 冻结底稿与 `ws.fontsDirectory` 源字体独立重建全部产物：

- **脚本与定义**：`writeSce()` 生成 `*_sce.dat`、（如有）`patchDefine()` 生成 `*_define.dat`（单文件虚拟封装版将 `.dat` 落盘到 `lg_patch/` 子目录）；
- **校准字体**：`calibrateTtfFont()` 生成 `LGBaseFont-AN.ttf`（族名 `LGBaseFontAN`，默认 `ascentRatio: 0.86`、`descentRatio: 0.14`、`lineGap: 0`）；
- **32 位代理 DLL**：调用 `buildAnimHooksC({ windowTitle, enablePatchRedirect })`（外置版 `enablePatchRedirect: false`，虚拟封装版 `true`）+ `buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: true })` + `tunnel.exportTunnelCHeader()`，通过 `import { uv } from "@lg/uv"` 调用 `uv.run([...ZIG_CC_X86_BASE_ARGS, ...])` 编译 `winmm.dll`；
- **外置说明**：若 `readme.txt` 原件为 `UTF-16LE BOM`，将 `generateFiles()` 产出的单语译文转回 `UTF-16LE BOM + CRLF`。

直接读取落盘产物执行 4 项只读门禁：

1. `verifySce(outSce, origSce, { expectedChangedIndices })`；
2. （如有）`verifyDefine(outDef, origDef, { expectedEdits })`；
3. `verifyCalibratedTtf(outFont, { familyName: "LGBaseFontAN", requiredChars })`；
4. `parsePeExports(outDll).entries.length === scaffold.exportCount`（且输出目录无多余 `.lib` 副产物）。

## 2. 隔离副本实机验收

按 `win32-compat.md` 搭建独立隔离副本（若用目录联接挂接媒体目录，清场前须先逐个解除联接），在简体中文 Windows（`ACP = 936`，免转区、免装字体）直启原主程序，核验全部 4 项完成标准：

1. **主窗标题汉化生效**：顶层窗口标题正常显示译后中文，无乱码；虚拟封装版同步确认 `lg_patch/` 重定向生效；
2. **字形比例正常**：剧情对白、去重说话人、选项、着色与注音命中 `LGBaseFontAN`，**无横向压扁**、无剃头/切底、无缺字；
3. **Config 界面不崩溃**：打开游戏 Config / 设置界面正常显示，无 VC++ Runtime Error 闪退；
4. **定义档生效**：存在 `*_define.dat` 文本时，核验角色档案、词典、回想、流程图或默认称呼显示正常。

# 交付说明

每次交付明确说明安装方式、配套关系与验证环境：

- 产物平铺在单语译文根目录；安装前先备份原游戏目录，按相对路径复制覆盖：
  - **外置脚本版**：覆盖 `*_sce.dat`、（如有）`*_define.dat`、`readme.txt`，并将 `winmm.dll` 与 `LGBaseFont-AN.ttf` 放到主程序 `.exe` 同级目录；
  - **单文件虚拟封装版**：将 `winmm.dll`、`LGBaseFont-AN.ttf`、`lg_patch/` 目录与 `readme.txt` 放到主程序 `.exe` 同级目录，原主程序 `.exe` 保持原样无需替换。
- 强调 **脚本文件（或 `lg_patch/`）、`winmm.dll` 与 `LGBaseFont-AN.ttf` 共用同一套 SJIS 隧道映射，必须成套覆盖**，**无需安装系统字体、无需挂载日语转区（LE/LR）**，直接双击原主程序运行。

按本游戏实际命中情况补充说明：

|条件|向用户说明|
|---|---|
|存在未处理的 `cg/*.gax` 贴图文字、音视频或 `.psb` 动画|说明保持原文的范围及译后说明文档位置|
|主程序 `.rdata` 少量硬编码报错提示保留原文|说明不影响正文、主窗标题、Config 与回想/流程图中文显示|
|单文件虚拟封装版因未导入可用代理 DLL 或环境受限未导出内部脚本|说明当前仅处理已外置文件，补齐剧情正文需提供未封装版本或外置 `*_sce.dat`/`*_define.dat`|
|因用户明确拒用代理 DLL 而止损降级|明示无 DLL 方案无法解决中文系统 GDI 绘字、Config 字体崩溃、标题汉化及虚拟封装重定向，且不建议硬改主程序字节码|
|受环境限制（如系统存在 MacType 冲突）未完成全部界面实机核验|如实区分已实机确认与仅静态门禁通过的范围，并提示排查方法|
