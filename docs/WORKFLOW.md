# LinguaGacha 开发工作流

本文提供源码定位入口、无法从配置直接看出的开发与构建约束，以及按改动选择验证与真实环境验收的指南。

- 架构与设计意图从 [ARCHITECTURE](ARCHITECTURE.md) 进入对应专题。
- 开发行动规则见 [AGENTS.md](../AGENTS.md)。

## 🧭 定位实现

按当前问题选择入口，再阅读直接相关的调用者与测试。

|领域|实现入口|
|---|---|
|启动、资源注入与关闭|[产品入口](../src/index.ts)、[后端组合根](../src/backend/bootstrap/)、[GUI 入口](../src/gui/gui-entry.ts)|
|CLI 入口与任务|[无头宿主](../src/cli/cli-runner.ts)、[参数解析](../src/cli/cli-parser.ts)、[状态输出](../src/cli/cli-status-reporter.ts)、[任务执行](../src/cli/job/cli-job-runner.ts)|
|API、SSE 与错误|[API](../src/backend/api/)、[共享协议](../src/shared/)、[错误定义](../src/shared/error/)|
|工程、修订、缓存与互斥|[工程服务](../src/backend/project/)、[缓存](../src/backend/cache/)、[运行互斥](../src/backend/runtime-operation-gate.ts)|
|数据库、迁移与平台 IO|[数据库](../src/backend/database/)、[迁移](../src/backend/migration/)、[平台 IO](../src/native/)|
|翻译、计算、模型与网络|[批量翻译](../src/backend/batch-translation/)、[计算线程](../src/backend/worker/)、[LLM](../src/backend/llm/)、[网络](../src/backend/network/)|
|旧资产迁移与打印宿主|[PDF 封存](../src/backend/migration/project/legacy-pdf-to-generic-migration.ts)、[旧资产转换](../src/backend/migration/project/legacy-item-assets-to-generic-migration.ts)、[打印宿主](../src/native/pdf-host.ts)|
|Agent 会话、工具与契约|[Agent](../src/backend/agent/)、[工具](../src/backend/agent/tools/)、[工作区](../src/backend/agent/workspace/)、[模型可读契约](../src/backend/agent/workspace/contract.ts)、[运行时资源](../builtin/)|
|前端宿主、状态与页面|[GUI](../src/gui/)、[桌面传输](../src/frontend/app/desktop/)、[共享状态](../src/frontend/app/state/)、[会话](../src/frontend/app/session/)、[共享能力](../src/frontend/features/)、[页面](../src/frontend/pages/)|
|文案与样式|[词典](../src/shared/i18n/)、[外观](../src/frontend/app/appearance/)、[全局样式](../src/frontend/index.css)|
|构建、打包与 Windows 工具|[构建脚本](../buildtools/)、[打包配置](../buildtools/builder/electron-builder.config.ts)、[CLI 启动器](../buildtools/builder/cli/)、[更新器](../buildtools/builder/berserker/)|

## 🛠️ 开发、构建与环境约束

|操作|命令|
|---|---|
|启动开发应用|`npm run dev`|
|构建发行包|`npm run build`|
|准备资源（独立入口）|`node buildtools/resources/build.mjs [输出根目录] [--development]`|
|CLI 帮助|Win `.\cli.exe translate --help` / macOS `LinguaGacha --cli translate --help` / Linux `./LinguaGacha.AppImage --cli translate --help`|

无法从脚本配置直接看出的构建与环境约束：

- **工具链版本**：开发 Node 主版本须与 [build.yml](../.github/workflows/build.yml) 的 `node-version` 一致；工作区运行时与 Node 类型跟随 Electron 内置 Node；准备原生工具需 **Go 工具链**。
- **依赖安装**：根安装用 `npm ci` 且**保留 optional dependencies**（`tsrs` 依赖与构建宿主架构匹配的原生包，与 Electron 目标打包架构无关）。
- **开发缓存与发行隔离**：`npm run dev` 产物在 `build/dev/resources/`，`npm run build` 始终重跑 `build/resources/` 不复用开发缓存；强制重准备可删 `build/dev/resources/.development-cache` 或整目录。自定义资源输出须放仓库外。
- **类型检查器 `tsrs`**：声明契约测试与类型检查共用同一编译器；升级 `tsrs` 须对照同版 TypeScript 全量诊断并验证增量与构建；`tsrs` 暂不支持 Windows `--watch` 与本地编辑器 SDK，编辑器沿用既有 TS 服务。
- **依赖升级要点**：
  - 升级 `uv` 时同步更新 [uv.mjs](../buildtools/builder/uv.mjs) 的六平台官方 SHA-256，发行验收核对 `bin/uv[.exe] --version` 与 `bundledTools.uv` 一致。
  - 升级公式依赖时除 `npm run check` 校验 `katex` 无嵌套异版外，须用含行内与块级公式样本验证前端与 PDF 渲染。
  - 升级 Pi Durable 涉及对话 schema 变更时先备份 `.lg`（回退旧版需用升级前备份）；schema 破坏升级须在发布时递增 `version.txt`，让旧版应用先触发版本提示。
- **Windows 更新日志**：位于安装目录 `log/update.log`，每次运行覆盖旧日志，可与应用日志一并收集。

## ✅ 选择验证

按最终改动选择检查并合并执行；已有结果覆盖最终改动即可交付，无需重复扩跑。

### 静态检查

|触发条件|命令|覆盖边界|
|---|---|---|
|TypeScript 源码、类型、测试或 tsconfig 变化|`npm run typecheck`|renderer / node / test 三项目（已跑 `npm run build` 可复用其内置结果）|
|源码、测试、脚本或 lint 规则变化|`npm run lint`|类型感知零警告检查|
|源码、文档、依赖或规则脚本变化|`npm run check`|文档集合与相对链接/锚点、Pi/KaTeX/解析器依赖契约、前后端与 GUI 分层、错误契约、集成测试归属|
|格式支持文件变化|`npm run format -- --check <文件路径...>`|不处理 Markdown / YAML；有其他任务改动时显式传本任务路径，修复后复查|

### 行为测试

```powershell
npm test -- --project node <测试文件路径...>
npm test -- --project integration <测试文件路径...>
npm test -- --project renderer <测试文件路径...>
```

- 按影响范围选最小集合：单域跑对应 `*.test.ts(x)`，共享契约跑受影响生产/消费者，影响难界定跑全量 `npm test`；单文件覆盖多独立边界时用 `-t <用例名>` 精选。
- 文档、开发规则、产品技能与视觉变更：核对契约归属、调用入口或设计输入；产品 Agent 技能按行为目标跑合成样例或有界真实样本记录。
- 仅在低层验证不足且得到用户明确同意时，通过 `npm run dev` 执行端到端 UI 真机测试。

## 🧪 真实环境与发行包验收

### 真实 Electron 宿主与功能边界

下列变化不能仅靠普通 Node 单测证明，须运行对应真实 Electron 集成测试或专用验证：

|变化领域|必跑集成 / 专项测试|补充说明|
|---|---|---|
|CLI 入口与无头宿主|`src/index.integration.test.ts`、`src/cli/cli-runner.test.ts`|前者验证 ASAR 分包和启动，后者用本地模拟模型验证临时工程、交付和清理。|
|应用代理|`src/native/app-proxy.integration.test.ts`|验证 Chromium 与 Undici 真实代理路由|
|启动语言 / 语言包|`src/native/app-locale.integration.test.ts`|验证 Electron 启动语言选取|
|宿主窗口 / 发行资源|`src/gui/shell/desktop-window-host.integration.test.ts`、`src/native/app-resources.integration.test.ts`|验证 Electron 窗口生命周期与只读资源快照|
|文件清理 / ASAR 普通文件语义|`src/native/native-fs.integration.test.ts`|普通 Node 不识别 ASAR；Windows 测只读删除|
|工作区部署 / SDK / uv / 代理|`src/backend/agent/workspace/runtime/bootstrap.integration.test.ts`|仓库外生产构建验证；Python 首次需联网缓存解释器|
|Agent 编解码与绘字|`src/native/agent-image-host.integration.test.ts`、`src/native/image-text-host.integration.test.ts`|`LINGUAGACHA_IMAGE_TEXT_QA_DIR` 输出字层供视觉核对|
|PDF 打印宿主|`src/native/pdf-host.integration.test.ts`|`LINGUAGACHA_PDF_QA_DIR` 输出视觉检查产物；旧工程跑 `legacy-pdf-to-generic-migration.test.ts`|
|共享字体 `public/fonts/`|`app-resources.integration.test.ts`、`pdf-host.integration.test.ts`|另核对中日韩、拉丁文、等宽与 emoji 显示|
|游戏准备线程|`src/backend/file/shared/game/prepare-worker.integration.test.ts`|正式构建入口验证退出与句柄释放|
|renderer 热更新 / 状态刷新|`npm run dev` 手动验证|改文案/组件保交互状态，改共享运行态整页重载|
|Windows CLI 启动器 / 更新器|在 `buildtools/builder/cli/` 或 `berserker/` 跑 `go test ./...`|更新器进程测试须在 Windows 执行|

### 发行包运行验证

构建、Vite、electron-builder、`afterPack` 或部署资源变化时执行 `npm run build`，并用环境变量将真实集成测试指向发行产物：

|环境变量|指向目标|适用测试|
|---|---|---|
|`LINGUAGACHA_TEST_RESOURCES`|发行包 `resources` 目录|全部需要发行资源的集成测试|
|`LINGUAGACHA_TEST_ELECTRON`|发行包可执行文件|`bootstrap`、`javascript`、`ruby`、`prepare-worker` 集成测试|
|`LINGUAGACHA_TEST_GAME_WORKER`|发行 ASAR 内 `build/dist-electron/game-prepare-worker-entry.js`|`prepare-worker.integration.test.ts`|

产物人工核对要点（自动化测试不完全覆盖的部分）：

- 用 `npm exec -- asar list <app.asar 路径>` 确认不含 `userdata/`、`builtin/`、字体、源码与原始应用依赖树。
- `resources/` 顶层不含发行 `workspace/`；`backend-parsers/` 仅含 `oxc-parser` 平台绑定、`@ruby/prism` WASM、`web-tree-sitter` 与 `tree-sitter-python.wasm`（**不部署** Python 语法包原生 addon）。
- 应用入口与合并后 SDK 变化跑 `src/index.integration.test.ts`（仓库外 ASAR）与 `src/backend/agent/npm/index.integration.test.ts`。

### Agent 共享执行环境

- 进程监管器与 Windows Node 启动器：分别在 `buildtools/builder/supervisor/`、`buildtools/builder/node/` 执行 `go test ./...`（Windows 覆盖 Job 接管、Unicode/空参数与退出码）。
- **跨平台实测边界**：macOS / Linux 的共享锁描述符、进程组启动门、正常收尾与监管退出须在对应真机平台验收，跨平台编译不可替代生命周期实测。

### 真实样本验收（自动化测试之外）

真实样本均在独立副本与隔离输出目录执行（WOLF 与媒体样本在仓库外），外部样本不作为自动化测试依赖；交付时注明未验证的布局、流程与平台。

- **原生游戏共性**：对照原稿哈希检提取/解密/重复导入/失败恢复；Windows 启动确认所选入口读外部数据与明文素材。
- **RGSS / WOLF**：RGSS 覆保留与移除散装数据；WOLF 核对解包哈希、原稿字节、独立 LZ4 解码及游戏内中文/选项/保留主标题存档身份。
- **Godot**：核对外置与内嵌 PCK 展开、PE 修正、启动 PCK 移除，拷回译文启动验 `fallback`、控件中文、系统字体回退、补丁副作用与目录枚举；字体工具验与拷回译文的两种先后顺序；禁用 `--path` 样本从副本目录直启。
- **Ren’Py**：用 `input/renpy_01`–`04` 副本经 `prepare_game_source` 验准备与重准备（留 6.x 启动证据，核对 `renpy_03` 场景笔记原字节、`renpy_04` 业务对象）；另查 `lock.txt`、只读目录首次编译及隔离游戏语言切换/断行。
- **TyranoScript**：用自带 `kag.parser.js` 对照扫描，覆散装与 `app.asar` 布局，启动核对正文、选项、姓名框与字体覆盖。
- **图片与媒体技能**：图片在独立目录用代表性漫画验扫描、消字、译图与整页 QA（共享 OCR 变更同时验双技能）；媒体在仓库外用短音视频验设备回退、识别、取消续跑、字幕/成片渲染及失败保留旧输出；涉及容量记录吞吐、峰值内存与临时空间。
