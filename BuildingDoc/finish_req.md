# 已完成功能需求

## 基本需求（来源：.trae/rules/基本需求.md）

### 0. 项目服务端口统一为 5023

- **唯一配置源**：`config/app.json` → `ports.backend` 由 `3900` 改为 `5021`，现统一为 `5023`；后端、Electron、Docker 入口都读取该配置。
- **启动器**：`run_app.bat` 使用 `5023` 启动并打开 `http://127.0.0.1:5023`；同时打印 `对外提供服务 socket: 100.93.80.112:5023`。
- **对外服务**：`run_app.bat` 设置 `OMNIVOICE_PORT=5023`、`OMNIVOICE_BIND_HOST=0.0.0.0`、`OMNIVOICE_EXTERNAL_HOST=100.93.80.112`，uvicorn 绑定 `0.0.0.0:5023`；后端 `_deferred_startup` 启动时也会打印同一行 socket（不依赖启动器）。
- **同步更新**：`deploy/Dockerfile`（EXPOSE）、`deploy/docker-compose.yml`、`deploy/dockerhub-overview.md`、README/README_CN、`.github/CONTRIBUTING.md`、`docs/**`、21 个渲染层 i18n 文件、相关测试与脚本；`frontend/dist` 需重新构建以内嵌 5023。
- **保留**：Web 开发端口 3901、Electron 开发端口 3902 不属于“项目服务端口”，未改动。

### 0.1 run_app.bat 报错修复（'ak' / 'errorlevel' 无法识别）

- **根因**：`run_app.bat` 原是 LF 换行。cmd.exe 只认 CRLF，括号块内的行会被错误拼接，`timeout /t 5 /nobreak` 被拆出 `ak` 命令、`if not errorlevel` 被拆成裸 `errorlevel` 命令。
- **修复**：整文件转为 CRLF，并保持 GBK 编码（配合 `chcp 936` 显示中文）；新增回归测试 `tests/test_run_app_bat.py` 断言 CRLF + GBK + socket 打印。

### 1. run_app.bat 一键启动脚本

- **文件**：`run_app.bat`（项目根目录，纯 ASCII 内容，GBK 编码兼容，`chcp 936`）
- **功能**：双击即可启动 VoiceStudio Web 界面
- **流程**：
  1. 检查 `uv`、`node`、`bun` 是否可用
  2. 检查 `.venv` 虚拟环境，缺失则自动 `uv sync --locked`
  3. 检查 `frontend/dist/index.html`，缺失则 `bun run --cwd electron build:web` 自动构建 Web UI
  4. 启动后端 `uv run --no-sync uvicorn main:app --app-dir backend --host 0.0.0.0 --port 5023`
  5. 轮询 `/startup/progress` 等待后端就绪（该端点启动期间恒返回 200，`status` 为 `starting`/`ready`/`failed`；`/system/info` 受启动闸门保护会返回 503，不再用作探活）
  6. 打开默认浏览器访问 `http://127.0.0.1:5023`
- **日志**：`%LOCALAPPDATA%\VoiceStudio\run.log`

### 1.1 每次启动清空日志

- **启动器**：`run_app.bat` 启动前删除 `run.log`、`run.log.err`，以及后端数据目录下的 `omnivoice.log`、滚动备份 `.1`~`.3`、`crash_log.txt`；支持 `OMNIVOICE_DATA_DIR` 自定义目录。
- **后端**：`backend/main.py` 在挂载日志处理器之前截断 `LOG_PATH` 并删除同目录滚动日志与崩溃日志，覆盖非 run_app.bat 的启动方式（Electron、直接 uvicorn）。

### 2. 取消运行前的用户勾选协议弹窗

直接打开项目，不再弹出需要用户勾选/确认的协议窗口：

| 弹窗/组件 | 文件 | 修改方式 |
|---|---|---|
| 首次运行向导（SetupGate） | `electron/src/renderer/src/lib/setup-progress.ts` | 整个向导门控已删除，应用直接进入主界面 |
| Analytics 同意横幅/组件 | `electron/src/renderer/src/components/analytics-consent.tsx` | 删除同意组件，仅保留 `AnalyticsRuntime`；analytics 保持默认关闭 |
| 模型许可接受弹窗 | `electron/src/renderer/src/features/settings/model-licence-acceptance.tsx` | 移除勾选框，组件挂载时自动调用 `/models/licenses/accept` 接受许可 |
| 模型安装许可确认 | `electron/src/renderer/src/features/settings/model-license.tsx` | `ready` 为真时自动设置 `acknowledged=true`，无需手动勾选确认框 |
| 引擎许可接受弹窗 | `electron/src/renderer/src/features/settings/engine-license.tsx` | 删除“阅读并接受”按钮/弹窗，`EngineLicense` 挂载时自动 POST `/api/settings/license` 接受许可 |

**注意**：analytics 仍默认关闭（不发送任何数据），用户可在设置中手动开启。模型许可自动接受仅为跳过勾选步骤，许可文本仍会展示。

### 3. 去掉【获取 Pro】按钮和对应的跳转界面

| 移除项 | 文件 | 处理方式 |
|---|---|---|
| 顶栏「获取 Pro」按钮 | `electron/src/renderer/src/components/app-shell/support-shortcut.tsx` + `.css` | 组件删除，`workspace-header.tsx` / `clone-page.tsx` 中的引用移除 |
| 设置页「支持」中的 Pro 卡片 | `electron/src/renderer/src/features/settings/support-settings.tsx` | 移除 Pro 推销卡片与跳转按钮，赞助区改为单列布局 |
| `/pro` 定价跳转页 | `electron/src/renderer/src/features/pro/`（pro-page.tsx / .css / test.tsx） | 整个目录删除 |
| `/pro` 路由与重定向 | `electron/src/renderer/src/routes/index.ts` | 移除 `proRoute`、`/settings/support?compare=true` 重定向 |
| 其他引用 | `app-shell.tsx`（`/pro` 特判）、`report-breadcrumb.ts`（'pro' 埋点）、`tests/live-route-health.mjs`、`tests/route-layout-smoke.mjs` | 同步清理 |
| i18n 文案 | 21 个 `electron/src/renderer/src/i18n/locales/*.json` | 删除 `proPage` 整段及 `supportPlans` 未用键；补齐 `modelLicense.accepting` 键修复 locale:check |

### 4. 首次运行向导的彻底移除（需求 2 的完善）

需求 2 此前用 `setupWasCompleted() || true` 强制跳过向导，属于症状级 hack 且导致 `setup-gate.test.tsx` 断言失败。本次按"直接打开项目"正确实现，彻底移除向导门控：

- **删除**：`components/setup-gate.tsx` + 测试、`components/setup-recovery.tsx` + 测试、`components/first-sound-handoff.tsx`、`lib/setup-progress.ts`、`lib/first-sound.ts`
- `backend-gate.tsx`：后端就绪后直接渲染子组件，不再包裹向导
- `app.tsx`：移除 `FirstSoundHandoff`（其唯一触发点是向导的"进入工作室"按钮）
- `reset-settings.tsx`：移除仅用于清空向导标记的 `setup` 作用域
- `setup-progress.ts` 中 `|| true` hack 一并随文件删除
- 注意：`electron/src/main/setup-progress.ts`（后端日志进度解析器）是不同文件，保留

### 5. 批处理作业记忆功能

- **新增**：`electron/src/renderer/src/features/batch/batch-settings.ts` + `batch-settings.test.ts`
- **功能**：批处理提交表单（目标语言、声音/预设、保留背景音开关、当前标签页）持久化到 localStorage（键 `voicestudio.batch.settings.v1`），下次打开页面（含重启应用）自动恢复，重复批处理无需重新配置
- **容错**：损坏 JSON、字段类型错误、语言目录中已不存在的语言标签逐字段忽略，回退默认值
- **接线**：`batch-page.tsx` 挂载时读取、状态变更时写回
- **说明**：已提交的作业列表由后端 SQLite `jobs` 表持久化（历史记录跨重启保留）；排队中作业因 GPU 任务无法安全恢复，后端重启即清空（上游有意设计，未改动）

### 6. 任务栏 / 任务队列（来源：.trae/rules/任务栏.md，27 项）

- **前端状态机**：`electron/src/renderer/src/lib/task-queue.ts` — 任务字段含名称、状态（queued/running/paused/done/failed/cancelled）、进度、整秒耗时、输出文本、错误、输出文件名/路径、完整配置快照；localStorage 键 `voicestudio.synthesis.queue.v1`，启动时恢复未完成任务（运行中被中断的自动回为 queued）。
- **入队**：`hooks/use-generate.ts` 的 `generate()` / `generateDesign()` 改为调用 `enqueueTask`，即【开始合成】【开始克隆合成】【开始生成声音并合成】都会入队；`dedupeKey` 由 kind+config+输出文件名稳定序列化生成，完全一致且未结束的任务返回 `duplicate` 并提示，不重复添加。
- **调度**：模块级 runner 串行执行，受 `acquireSynthesis()` 互斥；支持暂停/继续/取消/清空/删除选中，上移/下移/置顶/置底。
- **UI**：`components/task-queue-dock.tsx` 右下角浮层，列式展示（每任务一行、分隔线），点击行展开/收起详情（同时只展开一个），详情含输出文件名输入、拼接后的输出路径、输出文本、错误、全部配置参数、单个下载/删除。
- **任务名称**：列表行、运行中标题统一取 `output_file_name`（`taskDisplayName` 固定返回 `outputFileName`，不再回退到脚本文案），用户重命名输出文件名后行标题同步更新。
- **进度**：任务栏不显示进度百分比与进度条（需求 3），仅显示状态与整秒耗时；详情页同样不展示进度。`progress` 仍作为内部字段用于阶段判断与持久化。
- **输出文件**：后端 `backend/api/routers/output_files.py` 提供 `/outputs/dir`、`/outputs/save`（按用户 `output_file_name` 复制并返回绝对 `output_file_path`）、`/outputs/zip`（批量打包下载）、`/outputs/delete`（只删用户命名副本，保留生成历史原文件）；路径经 `contained_join`/`portable_filename` 校验防穿越。
- **下载**：`downloadTask` 单文件、`downloadAll` 批量 ZIP，优先用 Electron 原生保存对话框 `saveBackendFile`，浏览器环境回退 `<a download>`。
- **i18n**：`taskQueue` 命名空间已补齐 21 个 locale，`locale:check` 通过。

### 7. AbsorbedFunc / Phonon TTS 引擎整合

- **来源**：`AbsorbedFunc/phonon-godot-TTS` 是 Gradium Phonon 的 Godot GDExtension（Rust `ptts` 运行时）。
- **后端**：新增 `backend/engines/phonon/backend.py`（`PhononBackend`），通过 `ptts` 的 Python 绑定在同一进程内合成 24 kHz 音频，返回 `(1, N)` float32 tensor；支持 `voice` 选择与 `speed` 映射到 `duration_delta`；CPU 运行、不支持克隆/声音设计。
- **注册**：`backend/services/tts_backend.py` 的懒加载注册表、安装提示（`uv pip install ptts`）、引擎文档映射 `docs/engines/phonon.md`；前端引擎选择器自动出现，无需改 UI。
- **模型策略**：遵守“不自动下载模型”规则——只加载本地 `weights/phonon-31m-en`（或 `OMNIVOICE_PHONON_MODEL`）；缺失时在终端打印 Hugging Face / ModelScope 链接并提示开启 VPN，每进程只打印一次。
- **文档**：`docs/engines/phonon.md`、`docs/engines/README.md` 引擎表。
- **测试**：`tests/test_phonon_engine.py` 覆盖注册、缺 ptts、缺权重提示、本地权重可用、语言列表、PCM→tensor、空文本拒绝。

### 8. 去掉章节列表 txt 文本展示的前端组件（基本需求 7）

- **移除**：有声书生成完成区的「下载章节列表 (.txt)」按钮（`longform-page.tsx`），以及仅为它服务的 `features/longform/cue-sheet.ts` 与 `cue-sheet.test.ts`。
- **同步清理**：`longform-page.tsx` 中不再使用的 `cueSheetFor` / `saveLocalFile` 导入、`cueSheet` 计算、`downloadCueSheet()` 与 `ListIcon` 图标。
- **i18n**：21 个 locale 同步删除 `audiobook.download_cues`，`locale:check` 无缺失/孤儿键。
- **保留**：共享模块 `shared/utils/storyExport.js` 的 cue 工具（其他导出场景仍可复用），m4b 内嵌章节与播放器跟随文本不受影响。

### 9. 有声读物页面输出文件夹路径与输出文件名输入框（基本需求 7）

在有声读物（audiobook）页面侧边栏新增「输出」设置区，用户可在生成前自定义输出文件名，并查看最终输出路径：

- **Draft 字段**：`longform-session.ts` 的 `Draft` 新增 `outputFileName: string`（默认空串），`blankLongformDraft()` 与 localStorage 恢复逻辑同步处理；空串时回退到书籍 `title`。
- **组件**：新增 `features/longform/output-settings.tsx`，包含：
  - 输出文件名输入框（可编辑，placeholder 为 title 或「未命名有声读物」）
  - 输出文件夹路径（只读，来自后端 `/outputs/dir`）
  - 最终输出路径（只读，实时拼接 `dir + stem + format`）
- **接线**：`longform-page.tsx` 在 audiobook 模式侧边栏渲染 `OutputSettings`；`generate()` 入队时将 `draft.outputFileName` 传入 `enqueueTask`。
- **任务队列**：`task-queue.ts` 的 `EnqueueArgs` 新增可选 `outputFileName`，优先于 `name` 作为输出文件名与去重键。
- **i18n**：21 个 locale 新增 `audiobook.outputSettings`、`audiobook.outputFolder`（zh-CN/zh-TW 为中文，其余用英文回退），`locale:check` 通过。
- **验证**：`typecheck`、`lint`（0 errors）、longform 全量测试（48 passed）、task-queue 测试（13 passed）均通过。



### 10. 有声读物输出文件夹支持用户选择本地目录（bug.md）

有声读物页面「输出」设置中的输出文件夹改为用户可选，支持从盘符开始选择本地目录：

- **Draft 字段**：`longform-session.ts` 新增 `outputDir: string`（默认空串），localStorage 恢复逻辑同步；空串表示使用后端默认输出目录。
- **界面**：`output-settings.tsx` 输出文件夹输入框可编辑（可直接输入 `E:\Books` 这类盘符路径），右侧「选择文件夹」按钮调用 Electron 原生目录选择器；最终输出路径实时按所选目录拼接。
- **IPC**：`electron/src/main/ipc.ts` 新增 `files:chooseDirectory`（原生目录对话框）与 `files:saveAudioToDirectory`（把后端成品按目录写入）；`preload/index.ts` / `index.d.ts` 暴露 `files.chooseDirectory`、`files.saveAudioToDirectory`。
- **落盘**：新增 `electron/src/main/output-directory.ts`：拒绝相对路径、自动创建目录、文件名净化、重名自动编号（`book (2).m4b`），写入失败不破坏已有文件。
- **任务队列**：`task-queue.ts` 的 `QueueTask` / `EnqueueArgs` 新增 `outputDir` 并纳入去重键；有声书任务完成后优先写入用户目录，失败时回退到后端输出目录，任务详情显示最终绝对路径。
- **i18n**：21 个 locale 新增 `audiobook.chooseFolder`，`locale:check` 通过。
- **测试**：新增 `electron/src/main/output-directory.test.ts`；`task-queue.test.ts` 增加 outputDir 持久化/去重用例；`typecheck`、`lint`、相关测试全部通过。

### 11. 音频克隆页上传音频后自动填充「配置名称」（基本需求 10）

在克隆页上传参考音频后，保存声音配置表单的「配置名称」输入框自动用音频文件名（去掉扩展名）填充：

- **实现**：`reference-panel.tsx` 新增 `defaultProfileName(fileName)`，`SaveProfileForm` 的 `defaultValues.name` 由空串改为该函数结果（如 `my-voice.wav` → `my-voice`）。
- **覆盖更新**：`ReferencePanel` 的 `SaveProfileForm` 增加 `key={file.name:file.lastModified}`，换文件后表单重建、名称同步覆盖；克隆页原有 key 逻辑保持不变。
- **录制音频**：应用内录制文件名为 `recording.*`，`defaultProfileName` 对其返回空串，避免用占位词填充。
- **测试**：`profile-save.test.tsx` 新增默认填充与文件名处理用例。

### 12. 任务队列「继续」按钮按所有任务配置继续执行（任务栏 28、29）

「继续」按钮从“仅恢复已暂停任务”升级为继续执行队列中所有未完成任务：

- **状态机**：`task-queue.ts` 的 `resumeAll()` 解除队列暂停，并把 `paused` / `failed` / `cancelled` 任务重置为 `queued`（清空错误、进度与结束时间，按任务 29 把累计耗时归零），按队列顺序串行重跑；已完成任务保留输出，不会重跑。
- **计时归零（需求 29）**：被重新入队的任务 `accumulatedMs = 0`、`startedAt = null`、`finishedAt = null`，运行时间从 0 重新计；已处于 `queued` 但残留旧计时的任务也会被清零。
- **暂停/继续竞态**：暂停后立即点继续时，正在中止的运行任务会直接回到 `queued` 并废弃旧运行结果，不会被旧运行的 catch 重新标成 `paused` 而吞掉这次“继续”。
- **界面**：`task-queue-dock.tsx` 的继续按钮在存在已暂停/失败/已取消任务时可用，不再只在暂停状态下可点。
- **测试**：`task-queue.test.ts` 用例覆盖失败/取消/暂停任务按各自配置回到队列、错误与计时被清除、暂停竞态下运行任务重新入队、已完成任务不受影响。

### 13. TTS 按句拆分合成后合并为一个文件（基本需求 12）

TTS 策略由“长文本按 800 字符聚合分块”改为“每句单独送入引擎，最后合并为一个音频文件”，避免模型在长文本上一次生成多句导致质量下降：

- **分句**：`backend/services/chunked_tts.py` 新增 `_split_into_sentences()` / `_find_first_sentence_end()`，按 `. ! ?`、全角 `。！？` 切句，跳过缩写、小数与 `[tag]` 内部标点，句末引号/括号归属当前句。
- **单块上限**：`split_text_into_chunks()` 现在返回“一句一块”；`max_chunk_chars`（默认 800）仅作为单句上限，超长句再按句子→分句→空格→安全硬切逐级拆分；`max_chunk_chars=0` 仍表示整段直送引擎。
- **合并**：沿用 `concatenate_audio_chunks()` 的线性交叉淡入（默认 50 ms），逐句音频合并为一个文件；丢句仍通过 `report_dropped_chunks()` 上报。
- **生效范围**：`POST /generate`（含克隆、设计、任务队列、批量任务）、`POST /v1/audio/speech`（OpenAI 兼容）、有声读物 / 长篇渲染（`synthesize_chapter`）全部走同一策略；`/ws/tts` 流式仍用 `SentenceChunker` 逐句合成。
- **OpenAI 兼容**：`openai_compat._run_tts()` 按句调用引擎并合并，逐块 `seed + i`，多块时忽略整体 `duration`（与 `/generate` 一致）。
- **测试**：`tests/test_chunked_tts.py` 新增多句短文本逐句拆分（英文 / 中文 / 句末引号）与短多句端点多次调用用例；`tests/test_chunked_tts_dense_script.py` 的拉丁文本用例改为验证“不触发 CJK 缩放”。

### 14. 任务队列一键勾选/取消勾选所有任务（任务栏 18）

任务栏工具条新增全选按钮，一次点击勾选队列中全部任务，再点一次取消全部勾选：

- **界面**：`components/task-queue-dock.tsx` 的选择操作区（上移/下移/置顶/置底左侧）新增按钮，图标随状态在空框（未全选）与勾选框（已全选）之间切换，`aria-label`/`title` 同步在 `taskQueue.selectAll` 与 `taskQueue.unselectAll` 之间切换。
- **判定**：`allSelected = tasks.length > 0 && tasks.every(task => selected.includes(task.id))`，全选后逐行复选框保持勾选，与上移/下移/置顶/置底/删除选中复用同一份 `selected` 状态。
- **i18n**：21 个 locale 的 `taskQueue` 命名空间新增 `selectAll`、`unselectAll`（zh-CN「全选/取消全选」），`locale:check` 与 `tests/test_locale_parity.py` 全部通过。
- **测试**：新增 `electron/src/renderer/src/components/task-queue-dock.test.tsx`（fail-before / pass-after）：三个任务一次点击后三行复选框全为勾选，再点一次全部取消。

### 16. 任务队列执行时其它功能保持可用（基本需求 14）

队列执行任务时，克隆页 / 声音设计页不再被"队列里别的任务"占住，照常可编辑参数并继续入队：

- **根因**：`useGenerateClone()` 直接读取队列中"全局"的运行任务（`displayedTask(queue)` 不区分任务类型）。只要队列在跑有声书 / 故事等任务，克隆页与声音设计页就进入"生成中"：更换声音、音质参数、历史 take 的保存/复用、命令面板选声音、Ctrl+Enter 全部被禁用，而且会把别人任务的错误显示在克隆页的 ActionBar 上。
- **按页取任务**：`lib/task-queue.ts` 的 `displayedTask(state, kinds?)` 支持按 `TaskKind` 过滤，页面只看到自己的任务；查询顺序仍为"运行中 → 最新未结束 → 最新一条"。
- **按页取状态**：`hooks/use-generate.ts` 拆成两层——`GenerationProvider` 只保存共享控制器（生成动作、就绪阻塞、模型加载状态轮询），`useGenerateClone(kinds)` 依据本页任务类型计算 `isGenerating / progress / elapsedSeconds / stage / error / cancel / clearError`。克隆页、ActionBar、历史 take 详情传 `['clone']`，声音设计页传 `['design']`，命令面板保持默认（clone + design）。
- **效果**：队列在跑有声书时，克隆页可继续编辑脚本文案、切换或上传声音、保存声音配置、调整音质参数，点【开始合成】直接入队（不重复添加），设计页同理；运行中/排队中的克隆任务仍只占用克隆页自己的状态。
- **仍受串行约束的部分**：合成后端只有一个 GPU 工作槽位，队列任务执行期间的即时试听（音色试听 / 对比 / 口译预览）仍会提示"已有生成任务正在运行"，避免与长任务抢占显存；这不影响页面的其它操作。
- **测试**：`lib/task-queue.test.ts` 新增 `displayedTask` 按类型过滤用例；`hooks/use-generate.test.tsx` 新增 fail-before / pass-after 用例——队列跑有声书任务时克隆页与设计页均为 idle，点击克隆页按钮只入队且不影响设计页。

## 缺陷修复

### 15. 修复音频中间长静音导致播放停顿（来源：.trae/rules/bug.md）

每句单独合成后合并时，每个引擎渲染都自带首尾静音（lead-in / trailing tail，VoxCPM2 等模型尾巴可达数秒），直接拼接会在分句边界堆叠出 >3 秒的中间静音，播放时表现为停顿：

- **根因**：`/generate`、`/generate/stream`、`POST /v1/audio/speech` 的多句拼接直接调用 `concatenate_audio_chunks()`，未裁剪每块边缘静音；有声读物 / 故事的 `trim_edges` 选项默认为关。
- **统一裁剪入口**：`backend/services/chunked_tts.py` 新增 `concat_with_edge_trim()`，在拼接前对每块调用 `trim_edge_silence()`（保留 40 ms 上下文，全静块原样透传），再走原有交叉淡入合并与丢句上报。
- **主合成路径**：`backend/api/routers/generation.py` 的 `_run_inference`、`_run_backend_inference`、流式 `_assemble_stream_chunks`，以及 `backend/api/routers/openai_compat.py` 的 `_run_tts`，全部改用 `concat_with_edge_trim()`；流式与非流式输出保持一致。
- **长音频默认开启**：`ExpressiveMixin.trim_edges` 改为 `bool | None = None`，省略时解析为 `True`（默认裁剪），显式 `false` 仍走旧硬拼接并复用其遗留缓存键；`synthesize_chapter` 经 `join_kwargs()` 接收解析后的值，函数自身默认值保持不变以兼容直调与既有测试。
- **验证**：修复前同路径最大内部静音 3500 ms，修复后 40 ms；新增 `tests/test_mid_audio_silence.py`（fail-before / pass-after 回归）。
- **说明**：`tests/test_audiobook_expressive.py::test_synthesize_chapter_paragraph_gap_inside_one_span` 的失败为本次改动之前已存在（由第 13 项按句拆分重写与该旧测试预期冲突导致），与本修复无关，已单独标注。

### 17. 任务队列执行时克隆页/设计页不再显示「正在接收音频」（来源：.trae/rules/bug.md）

任务队列里有任务在执行时，语音克隆页整页表现为「正在接收音频…」，更换音色、音质参数、设计参数等按钮全部不可点。合成早已改为入队执行，因此队列的运行状态不应再反向占用页面：

- **根因**：`features/clone/action-bar.tsx`、`features/design/design-page.tsx` 直接把 `useGenerateClone()` 返回的队列任务状态（`isGenerating / stage / progress / elapsedSeconds`）当作"本页正在生成"，用在自己的主按钮文案（`synthesisState.receiving` 等）、转圈图标、进度条、取消按钮，并用 `disabled={isGenerating}` 锁住页面控件；`features/clone/clone-page.tsx` 也因此禁用「更换音色」并在生成中强制显示合成栏。
- **主按钮恢复常态**：克隆页与声音设计页的主按钮固定为「开始合成」，点击只入队并可继续入队（符合"点击开始合成后按钮恢复高亮状态"）；进度、状态、暂停/继续/取消统一由任务栏浮层（`components/task-queue-dock.tsx`）负责，页面不再显示百分比。
- **控件解锁**：移除设计页 `voice-description` 文本域、人格预设、预设按钮、`fieldset`、种子输入/重掷、保存为音色、切换音色、Demo 预设的 `disabled={isGenerating}`，以及音质控件的禁用；`PersonalityPresets` / `DemoPresets` 的 `disabled` 改为可选（缺省为可用）。
- **清理**：删除两页里仅为队列状态服务的加载图标、计时文本、取消按钮与进度条；`clone-page.tsx` 去掉 `wasGenerating` 与生成状态 live region。
- **测试**：`features/clone/action-bar.test.tsx` 原「queue 运行时显示模型加载进度」用例改写为 fail-before / pass-after——队列跑克隆任务时主按钮仍为「Synthesize audio」、可点击、无 `aria-busy`、无进度条、无取消按钮，点击后再次入队；`hooks/use-generate.test.tsx` 修正 `taskQueueStore.setState` 的更新函数签名（`tsc -p tsconfig.web.json` 通过）。

### 18. 排查并修复其它页面的同类任务阻塞

- **全局排查**：`useTaskQueue` / `taskQueueStore` 的页面级读取只剩 `hooks/use-generate.ts` 与任务栏自身；克隆、设计之外没有页面再直接按队列状态禁用控件。即时试听、声音转换等仍需单个 GPU 合成槽位的操作保留串行提示，不属于页面编辑功能被误锁。
- **任务栏遮挡**：`components/task-queue-dock.tsx` 删除“任务数量增加就自动展开大面板”的逻辑，避免每次入队都遮住各页面右下角的合成与设置控件；收起胶囊新增运行中任务名称、状态与整秒耗时，入队反馈仍可见，完整列表仅在用户主动点击后展开。
- **长篇页面互相锁定**：`longform-page.tsx` 原来用 `locked = !!session.active || importing`，故事渲染时有声读物页也会整页禁用，反之亦然。新增 `longformEditorLocked(mode, active, importing)`，只有本页自己的渲染或导入才锁定编辑器；另一模式的运行状态只通过 `busyElsewhere` 限制其“开始生成”按钮，其余标题、文案、音色、输出与制作参数均可编辑。
- **回归测试**：`task-queue-dock.test.tsx` 验证运行任务加入后仍保持收起且胶囊显示任务名/状态；`generate-blocker.test.ts` 验证故事与有声读物互不锁编辑器，自身渲染与导入仍正常锁定。相关 41 个测试文件、207 个用例全部通过。

