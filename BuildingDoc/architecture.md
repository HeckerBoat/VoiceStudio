# 项目架构与文件作用索引

> 用途：快速定位功能对应的文件。每次新建/删除关键文件后更新本文件。
> 结构：先目录总览，再按功能域列出关键文件。

## 顶层目录

| 路径 | 作用 |
|---|---|
| `run_app.bat` | Windows 一键启动脚本：检查依赖 → 同步虚拟环境 → 构建 Web UI → 启动后端(端口 5023，绑定 0.0.0.0，打印对外 socket 100.93.80.112:5023) → 打开浏览器 |
| `backend/` | FastAPI 后端（业务逻辑、批处理队列、模型管理） |
| `electron/` | Electron 桌面应用 + Web UI（唯一 UI；`vite.web.config.ts` 构建产物输出到 `frontend/dist`） |
| `frontend/dist/` | Web UI 构建产物（由 `electron/` 构建生成，勿手改） |
| `db/` | SQLite 数据库文件 |
| `weights/` | 模型权重 |
| `docs/` | 项目文档（不可修改 document 文件夹的规则不适用于此，此处为上游文档） |
| `BuildingDoc/` | 本项目构建文档（需求完成记录、架构索引等） |
| `DocUsing/interface.md` | 对外接口调用说明（合成、输出文件、Electron 保存、鉴权注意事项） |
| `backend/main.py` | 后端入口（uvicorn 加载 `main:app`） |
| `alembic.ini` / `backend/migrations/` | 数据库迁移 |

## backend/（FastAPI 后端）

| 文件/目录 | 作用 |
|---|---|
| `main.py` | FastAPI 应用入口，装配路由与静态资源 |
| `api/routers/batch.py` | 批处理配音队列：`/batch/enqueue`、`/batch/jobs`、重试/取消/删除/下载；内存队列 + SQLite `jobs` 表持久化历史 |
| `api/routers/output_files.py` | 任务栏输出文件：`/outputs/dir`、`/outputs/save`（按用户命名复制）、`/outputs/zip`（批量打包）、`/outputs/delete`（只删命名副本） |
| `engines/phonon/backend.py` | Phonon (Gradium) TTS 引擎适配器：调用 `ptts` Python 绑定，24 kHz，本地权重 `weights/phonon-31m-en`（不自动下载） |
| `api/routers/`（其余） | 各功能路由：引擎、模型、转写、社区、画廊等 |
| `core/config.py` | 全局配置（DATA_DIR 等） |
| `core/analytics.py` | PostHog 分析（默认关闭，需用户同意） |
| `services/dub_batching.py` | 批处理并发宽度/超时策略 |
| `services/tts_backend.py` | TTS 引擎选择与许可校验；懒加载注册表（含 `phonon`）、安装提示、引擎文档映射 |
| `tests/` | 后端 pytest（含 `test_batch.py`） |

## 根目录 `tests/`

| 文件 | 作用 |
|---|---|
| `test_mid_audio_silence.py` | 回归测试：分块拼接前裁剪每块引擎首尾静音，消除音频中间长静音（>3s 停顿） |
| `test_output_files_api.py` | `/outputs/save|zip|delete` 的输出文件安全与命名测试 |
| `test_phonon_engine.py` | Phonon 引擎注册、权重缺失提示、PCM→tensor 契约 |
| `test_run_app_bat.py` | run_app.bat 必须 CRLF + GBK，并打印对外 socket |

## electron/src/main/（Electron 主进程）

| 文件 | 作用 |
|---|---|
| `ipc.ts` | IPC 注册：原生保存、`files:chooseDirectory`（选择本地输出目录）、`files:saveAudioToDirectory`（把后端成品写入选定目录）、权限、维护、窗口等 |
| `output-directory.ts` | 输出目录落盘辅助：绝对路径校验、目录自动创建、文件名净化与重名编号（`book.m4b` → `book (2).m4b`） |
| `preload/index.ts` + `preload/index.d.ts` | `window.voicestudio` 桥接契约；渲染进程通过 `files.chooseDirectory` / `files.saveAudioToDirectory` 选择并写入本地目录 |

## electron/src/renderer/src/（UI 前端）

### 功能页面 `features/`

| 文件 | 作用 |
|---|---|
| `home/home-page.tsx` | 首页 |
| `clone/clone-page.tsx` | 语音克隆工作台（引用 `SidebarToggle`、命令面板按钮） |
| `design/design-page.tsx` + `design-draft.ts` | 声音设计 + 草稿 localStorage 持久化（`voicestudio.design.v1`） |
| `dub/dub-page.tsx` | 视频配音 |
| `batch/batch-page.tsx` | 批处理配音页：文件选择、目标语言、声音、保留背景音、作业列表（active/done/failed） |
| `batch/batch-settings.ts` | **批处理作业记忆**：表单（langs/voice/preserve/tab）localStorage 持久化与恢复（`voicestudio.batch.settings.v1`） |
| `batch/batch-settings.test.ts` | 记忆功能的单元测试 |
| `batch/enqueue.ts` | 批量上传入队（`/batch/enqueue`） |
| `batch/watch-folder.tsx` | 监视文件夹自动入队（Electron 桥接） |
| `longform/longform-page.tsx` | 故事/有声书 |
| `longform/output-settings.tsx` | 有声书输出设置：输出文件名输入框 + 输出文件夹路径（可手动输入盘符路径或调用原生目录选择器）+ 最终输出路径拼接展示 |
| `transcriptions/` | 转写 |
| `gallery/` | 语音画廊 |
| `projects/` | 项目列表 |
| `workflows/` | 工作流（calls） |
| `tools/` | 工具（含声音对比） |
| `integrations/` | 集成目录 |
| `settings/settings-page.tsx` | 设置页容器（按 `/settings/*` 子路由切换面板） |
| `settings/support-settings.tsx` | 支持/赞助设置页（Pro 推销卡片已按需求移除） |
| `settings/model-licence-acceptance.tsx` | 模型许可自动接受（挂载即调用 `/models/licenses/accept`） |
| `settings/model-license.tsx` | 模型安装许可确认（自动确认，无勾选框） |
| `features/pro/` | **已删除**：原 `/pro` 定价跳转页（基本需求 3） |

### 外壳与路由 `components/`、`routes/`、`lib/`

| 文件 | 作用 |
|---|---|
| `components/app-shell/app-shell.tsx` | 应用外壳（侧栏 + 工作区；`/settings` 布局特判） |
| `components/app-shell/workspace-header.tsx` | 工作区顶栏（搜索按钮；Get Pro 按钮已移除） |
| `components/app-shell/support-shortcut.tsx/.css` | **已删除**：原顶栏「获取 Pro」按钮（基本需求 3） |
| `components/analytics-consent.tsx` | 仅保留 `AnalyticsRuntime`（同步后端同意状态）；同意横幅组件已删除，analytics 默认关闭 |
| `components/setup-gate.tsx` / `setup-recovery.tsx` / `first-sound-handoff.tsx`、`lib/setup-progress.ts`、`lib/first-sound.ts` | **已删除**：原首次运行向导及其配套（基本需求 2"直接打开项目"） |
| `routes/index.ts` | TanStack Router 路由表（`proRoute` 已移除） |
| `lib/report-breadcrumb.ts` | 埋点面包屑（'pro' 项已移除） |
| `lib/settings-route.ts` | 记住上次设置子路由 |
| `lib/store/clone-settings.ts` | 克隆页参数持久化（TanStack Store + localStorage） |
| `lib/task-queue.ts` | 任务队列状态机：入队/去重/串行 runner/暂停继续取消/排序/下载，localStorage 持久化（`voicestudio.synthesis.queue.v1`） |
| `components/task-queue-dock.tsx` | 右下角任务栏浮层：列式任务列表、状态/进度/整秒耗时、展开详情（输出文件名/路径/文本/错误/配置）、全部队列操作按钮（含一键全选/取消全选） |

### 设置页 `features/settings/`

| 文件 | 作用 |
|---|---|
| `model-licence-acceptance.tsx` | 模型许可自动接受（无手动勾选） |
| `model-license.tsx` | 模型安装许可预览；`acknowledged` 自动为真 |
| `engine-license.tsx` | 引擎许可自动接受（挂载时 POST `/api/settings/license`，不再显示阅读同意弹窗） |

### i18n `i18n/locales/`

| 文件 | 作用 |
|---|---|
| `*.json`（21 个） | UI 文案目录，键必须全语言对齐（`locale:check` 校验）；`proPage` 段与 `supportPlans` 未用键已删除，`modelLicense.accepting` 已补齐 |

## 启动方式

- 双击 `run_app.bat`（详见 `BuildingDoc/finish_req.md` 第 1 条）
- 开发调试：`electron/` 下 `vp test --run <file>` 运行测试；`npm run typecheck` 类型检查；`locale:check` 三段脚本校验语言包
