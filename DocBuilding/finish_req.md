# 已完成功能需求记录

## 2026-12-20 新增 `run_app.sh`（Linux 环境一键启动）

- 项目根目录新增 `run_app.sh`，Linux（及 macOS）下执行 `./run_app.sh` 即可启动；首次使用需 `chmod +x run_app.sh`（仓库脚本权限位在不同文件系统上会丢失）。
- 行为与 `run_app.bat` 对齐：每次启动清空启动器日志（`~/.local/state/VoiceStudio/run.log`）和后端运行日志（数据目录默认 `~/.omnivoice`，可用 `OMNIVOICE_DATA_DIR` 覆盖）；已在运行/启动中的后端直接复用并打开浏览器；端口 5023 被别的程序占用时报错退出；检查 `curl`/`uv`/`node`/`bun`；`.venv` 缺失时执行 `uv sync --locked`；`frontend/dist/index.html` 缺失时执行 `bun run --cwd electron build:web`。
- 后端由 `.venv/bin/python -m uvicorn main:app --app-dir backend --host 0.0.0.0 --port 5023` 后台启动，日志通过 `tail -f` 同时输出到终端与 `run.log`（不改后端实现）；就绪探测只打 `/startup/progress`（120 秒预算，`failed` 立即失败），就绪后 `xdg-open`/`open` 打开 `http://127.0.0.1:5023`，无图形会话（无 `DISPLAY`/`WAYLAND_DISPLAY`）时只打印 URL。
- 打印 `对外提供服务 socket: 100.93.80.112:5023`；`Ctrl+C` 由 `trap` 收尾，先正常停止后端，超时再 `SIGKILL`，不留孤儿进程。
- 涉及文件：`run_app.sh`（新增）、`tests/test_run_app_sh.py`（新增）、`README.md`、`README_CN.md`（快速启动补充 Linux/macOS 用法）。

## 2026-12-19 【导入】按钮直接弹出系统文件选择框（移除应用内选择器）

- 【有声读物】/【故事】页点【导入】只弹出系统文件选择框（浏览器版同样是 `input type=file` 的原生选择框），不再弹出应用内「选择脚本文案」目录浏览窗口；【导入文件夹】同理走原生目录选择。
- 删除 `electron/src/renderer/src/features/longform/script-picker.tsx` 与其测试；`longform-page.tsx` 去掉 `picker` 状态与桌面/浏览器分支，统一使用文件选择框返回的 `File`。
- 导入流程回到单一路径：`POST /audiobook/import`（multipart 上传）或故事页前端直读；`lib/preprocess-queue.ts` 的 `ScriptSource` 收敛为 `{name, file}`。
- 浏览器版不再有脚本绝对路径，导入时只自动填充【输出文件名】，【输出文件夹】保持用户当前设置（桌面版仍用 `files.pathForFile` 填充）。
- 涉及文件：`electron/src/renderer/src/features/longform/longform-page.tsx`、`features/longform/preprocess-queue.tsx`、`lib/preprocess-queue.ts`；删除 `script-picker.tsx`、`script-picker.test.tsx`。

## 2026-12-19 导入脚本文案自动填充【输出文件名】和【输出文件夹】

- 【有声读物】页与【故事】页共用同一套输出设置（输出文件名、输出文件夹、拼接预览）与同一个导入流程，两页行为一致。
- 点击【导入】（单文件、多选）或【导入文件夹】批量导入后，自动用脚本文件名（去扩展名）覆盖填充【输出文件名】，并用「脚本文案所在上级目录/有声书」拼装后覆盖填充【输出文件夹】（【故事】页用同语言下的【故事】文件夹名）。该文件夹在导入时就被创建（`POST /audiobook/ensure-folder`），没有则新建。
- 浏览器版（`run_app.bat` 打开的 http://127.0.0.1:5023）拿不到 `<input type=file>` 的本地绝对路径：当时改为应用内目录浏览（`GET /audiobook/browse` + `POST /audiobook/import-path`）。该选择器已于 2026-12-19 按用户要求移除，浏览器版现在直接用系统文件框，只自动填充【输出文件名】。
- 桌面版（Electron）继续用系统文件框：脚本绝对路径由 preload 的 `files.pathForFile`（`webUtils.getPathForFile`）取得。
- 自动填充会清空该目录的 macOS 沙盒书签（不是文件选择器的授权目录）；文件夹名走 i18n 键 `audiobook.outputFolderName`（zh-CN 为「有声书」）与 `stories.outputFolderName`（zh-CN 为「故事」），其余语言各自翻译。
- 待处理队列存放的不再是 `File`，而是 `ScriptSource`（`{name, file?|path?}`），悬浮列表与「点击文件名直接导入」对两种来源都成立。
- 涉及文件：`electron/src/renderer/src/features/longform/import-output.ts`（新增）、`script-picker.tsx`（新增）、`script-picker.test.tsx`（新增）、`longform-page.tsx`、`lib/preprocess-queue.ts`、`features/longform/preprocess-queue.tsx`、`components/preprocess-queue-dock.tsx`、`electron/src/preload/index.ts`/`index.d.ts`、`electron/src/renderer/src/i18n/locales/*.json`（21 个）、`backend/api/routers/audiobook.py`；回归测试：`import-output.test.ts`、`backend/tests/test_audiobook_script_paths.py`。

## 2026-12-15 创建最后一个待处理有声读物后清空输出文件名

- 点击【创建有声读物】并成功入队后，如果【待处理列表】已空，则自动清空【输出设置】-【输出文件名】；如果仍有后续文件，则继续自动导入并填入下一个文件名。
- 【跳过】和手动【清空剧本】保持原有行为，重复任务未入队时也不会清空输出文件名。
- 涉及文件：`electron/src/renderer/src/features/longform/longform-page.tsx`、`story-clear.ts`；回归测试：`story-clear.test.ts`。

## 2026-12-15 移除「计算时长预算」，任务不再受计算资源限制

- 设置页 **性能与设备** 中的「计算时长预算」整块移除（含加速 GPU 预算、CPU 预算两个输入行及其保存/回显逻辑），前端不再展示任何按任务的计算资源上限。
- 后端同步移除：`OMNIVOICE_GENERATE_TIMEOUT_S`、`OMNIVOICE_CPU_GENERATE_TIMEOUT_S` 两个预算环境变量，`/system/info` 的 `generate_timeout_s`/`cpu_generate_timeout_s`/`*_shadowed` 字段，`/system/set-env` 的预算特判与热更新（`_TIMEOUT_KEYS`、`_apply_timeout_budget`），以及 `backend/core/generate_budget.py`（长度换算 / CPU 自动预算 / 客户端预算对齐）。
- `model_manager.generate_timeout_s()` 保留函数签名（所有调用点不变），行为统一为返回 `JOB_WEDGE_CAP_S`：**唯一**的任务执行上限仍是「单任务超过 24 小时判定卡死并跳过」，慢任务不再被中止；队列等待（1800s）与模型冷加载（1200s）时钟不变。
- 连带清理：侧车看门狗不再受长度预算放大；GGUF 引擎内部超时默认值 1200s → 86400s；前端 `generateBudget.ts` 去掉长度/CPU 自动预算换算，`executionBase` 对齐 24 小时；长文本「可能超出时长预算」的前置提示（CPU/MPS）随功能一并移除；`_timeout_guidance`、`public_errors` 文案不再指向已删除的设置项或环境变量。
- 涉及文件：`backend/services/model_manager.py`、`backend/api/routers/system.py`、`backend/api/schemas.py`、`backend/api/routers/generation.py`、`backend/core/public_errors.py`、`backend/engines/omnivoice_gguf/backend.py`、`backend/mcp_server.py`、`electron/src/renderer/src/features/settings/performance-settings.tsx`、`electron/src/shared/utils/generateBudget.ts`、`electron/src/shared/utils/generatePreflight.js`、`electron/src/shared/components/settings/GenerateBudgetPanel.jsx`（删除）、21 个语言包。
- 测试：删除 1787/1804/2609 预算专项测试与 `generate_budget` 单元测试；改写 `test_generate_timeout_730.py`、`test_generate_abort_budget.py`、`test_generate_budget_endpoint.py`、`test_mcp_timeouts_2040.py`、`test_timeout_guidance_1808.py`、`test_recurrence_hardening.py`、`test_load_budget_split_1033.py`、`test_subprocess_recv_timeout.py` 等为「只有 24 小时卡死上限」的语义。
- 文档同步：`docs/performance.md`、`docs/install/troubleshooting.md`、`docs/mcp.md`、`docs/hardware-notes-tesla-t4.md`、`docs/engines/*.md`、`README.md`、`CHANGELOG.md`。

## 2026-12-14 有声读物导入按钮支持多选 Markdown 文件

- 【有声读物】页面【导入】按钮允许一次选择多个 `.md` 文件；单文件导入及其它已有格式的单文件导入保持不变。
- 多选后复用【导入文件夹】的批量流程：按文件名自然排序，第一个文件立即载入文稿，其余文件进入全局悬浮【待处理列表】。
- 每次点击【创建有声读物】或【跳过】后自动载入下一个文件，直到本批次全部处理完成；输出文件名仍自动使用当前导入文件名（不含扩展名）。
- 涉及文件：`electron/src/renderer/src/features/longform/longform-page.tsx`；文档同步：`README.md`、`README_CN.md`、`docs/electron-longform.md`、`CHANGELOG.md`。

## 2026-12-05 执行失败的任务自动重新排队，直到执行完成

- 任务队列中执行失败的任务（提交失败、后端作业报错、渲染流中断）自动重新放入队列排队，沿用任务原有参数快照（config/settingsSnapshot/refAudio）重新提交，直到执行成功为止；避免失败任务闲置、保证队列持续推进。
- 自动重试上限 `MAX_TASK_RETRIES = 3`（`electron/src/renderer/src/lib/task-queue.ts` 导出）：达到上限后任务停在 `failed` 并保留错误信息，防止参数错误等永久性失败造成无限循环占用合成通道；用户点【继续】（`resumeAll`）手动重跑时重试计数清零，可再次自动重试。
- 重启恢复（`loadPersisted`）与刷新接管（`reconcileWithBackend`）对 failed 任务的重排同样计入上限：已达上限的任务重启后保持 `failed`，等待手动【继续】。
- 永久性配置错误（克隆任务缺参考音频）不参与自动重试，保持直接 `failed`。
- 涉及文件：`electron/src/renderer/src/lib/task-queue.ts`（`QueueTask.retryCount` 字段、`requeueFailed()`、`MAX_TASK_RETRIES`）、`electron/src/renderer/src/lib/task-queue.test.ts`（新增 4 个用例：失败自动重试成功、达上限停止、继续清零计数、重启后上限语义）、`electron/src/renderer/src/hooks/use-generate.test.tsx`（补 `retryCount`）。
- 文档同步：`CHANGELOG.md` Unreleased。

## 2026-12-04 单任务卡死判定阈值调整为 24 小时；任务队列 dock 拖动能力确认

- 卡死阈值：单个 GPU 池任务实际执行时间超过 `OMNIVOICE_JOB_WEDGE_CAP_S`（默认由 14400s = 4 小时调整为 86400s = 24 小时）即视为卡死并**跳过该任务**，无论心跳是否新鲜。触发后：发出取消信号（sidecar 引擎被看门狗终止、分块渲染在下一个分块边界停止）→ 卸载未被活跃工作租约持有的常驻模型并终止所有 sidecar 进程（显存随进程释放）→ gc + 释放加速器分配器缓存（内存/显存回收）→ 重建 GPU 池，调用方收到可重试的 skip 提示；已完成分块保留在缓存中，重试从断点续渲。设 0 恢复旧行为（心跳可无限延长）。涉及文件：`backend/services/model_manager.py`（`JOB_WEDGE_CAP_S` 默认值）、`docs/performance.md`、`tests/test_job_wedge_cap.py`（docstring）、`README.md`、`CHANGELOG.md`。底层"跳过+卸载显存/内存"机制复用既有 `_unload_after_wedge()`，未新增第二层看门狗，避免与 cap=0 关闭语义冲突及双重计时。
- 任务队列 dock 拖动：已有实现满足需求——收起态 pill 与展开态面板 header 均支持左键按住拖动（4px 拖拽阈值区分点击与拖动），位置持久化到 localStorage（`voicestudio.task-queue-dock-position.v1`）并始终约束在视口内，可拖到屏幕任意位置避开下方页面。涉及文件：`electron/src/renderer/src/components/task-queue-dock.tsx`、`task-queue-dock.test.tsx`。

## 2026-12-04 刷新前端页面不影响后端任务执行，刷新后状态/耗时按后端实际显示

- 任务栏合成任务（克隆/设计/有声书）改为后台任务执行：前端提交 `POST /generate/job` / `POST /audiobook/job`（请求体与 `/generate`、`/audiobook` 完全相同）后立即拿到 `job_id`，渲染在后端 `task_manager` worker 中独立进行，窗口刷新/重载不再中断后端渲染。
- 刷新恢复：后端就绪后 `reconcileWithBackend()` 按 `GET /jobs/{id}` 采纳后端真实状态（done/failed/cancelled 直接采纳结果与时间，pending/running 重挂 `/tasks/stream/{id}` SSE 流继续跟随）；`jobs` 表新增 `started_at` 列，`running` 事件携带它校准本地计时，任务执行时间以后端实际为准，不再用本地时钟猜。
- 取消/暂停对后台任务额外调用 `POST /tasks/cancel/{id}`；继续 重新提交为新任务并清零计时（与既有 §29/§31 规则一致）。
- 涉及文件：`backend/api/routers/synthesis_jobs.py`（新增）、`backend/core/db.py`、`backend/core/job_store.py`、`backend/main.py`、`electron/src/renderer/src/lib/task-queue.ts`、`electron/src/renderer/src/components/task-queue-dock.tsx`。接口说明见 `DocUsing/interface.md` 第 3 节。

## 2026-12-03 单任务 2 小时硬性卡死上限 + 任务结束自动清理

- 硬性卡死上限：单个 GPU 池任务实际执行时间超过 `OMNIVOICE_JOB_WEDGE_CAP_S`（默认 7200s = 2 小时）即视为卡死并**跳过该任务**，无论心跳是否新鲜。触发后：发出取消信号（sidecar 引擎被看门狗终止、分块渲染在下一个分块边界停止）→ 立即卸载未被活跃工作租约持有的常驻模型并终止所有 sidecar 进程（显存随进程释放）→ gc 三轮 + 释放加速器分配器缓存（内存/显存回收）→ 重建 GPU 池，调用方收到可重试的 skip 提示；已完成分块保留在缓存中，重试从断点续渲。设 0 恢复旧行为（心跳可无限延长）。
- 任务结束自动清理：GPU 池任务结束（成功/失败/跳过）后自动执行 `cleanup_after_job()`——gc 回收（RAM）+ `empty_cache` 释放显存分配器缓存；`OMNIVOICE_POST_JOB_CLEANUP=0` 可关闭。新增任务级临时文件注册表 `register_job_temp(path)`：任务内注册的临时文件/目录在任务结束的 finalizer 中无论成败一律删除；已接入 `backend/services/tts_backend.py` 的长参考窗口 WAV（`_recall_passage`/`_materialize_window`）作为首个使用点。常驻模型不随任务卸载（仍由空闲超时与 Flush caches 管理）。
- 涉及文件：`backend/services/model_manager.py`（`JOB_WEDGE_CAP_S`、`_JobWedgeCapExceeded`、`_unload_after_wedge()`、`cleanup_after_job()`、`_CURRENT_JOB_TEMPS`/`register_job_temp()`/`_cleanup_job_temps()`、`_job()` finalizer、`run_on_gpu_pool_guarded` 主循环）、`backend/services/tts_backend.py`（两处窗口 WAV 注册）。
- 新增测试 `tests/test_job_wedge_cap.py`（7 个用例：心跳无法突破上限、cap=0 恢复旧行为、正常任务触发清理、清理可关闭、注册临时文件/目录任务结束即删、失败任务同样清理、池外注册为 no-op）。
- 文档同步：`CHANGELOG.md`、`docs/performance.md`（新增 knob 两行与 "The hard wedge cap"、"Post-task cleanup" 两节）。

## 2026-12-03 生成预算与僵尸任务处理改进

- 默认加速（GPU）计算预算由 300s 提高到 600s（`OMNIVOICE_GENERATE_TIMEOUT_S`，schema、文档、sidecar recv 上限与 GGUF 内部超时同步调整）。
- 被放弃任务（僵尸线程）的 retry 阻断（drain gate）超过 `OMNIVOICE_ABANDONED_HOLD_CAP_S`（默认 3600s）后自动清除并重建 GPU 池，语义等同手动 Flush caches；设为 0 恢复永久阻断旧行为。
- 涉及文件：`backend/services/model_manager.py`、`backend/api/schemas.py`、`backend/engines/omnivoice_subprocess/__init__.py`、`backend/engines/supertonic3/backend.py`、`backend/engines/omnivoice_gguf/backend.py`、`electron/src/shared/utils/generateBudget.ts`（注释）。
- 新增测试 `tests/test_abandoned_hold_expiry.py`；更新 `tests/test_generate_timeout_730.py`、`tests/test_under_provisioned_gpu_budget_1804.py`、`tests/test_low_vram_advisory.py`、`tests/test_cpu_generate_budget_scaling_2609.py`、`tests/test_recurrence_hardening.py`、`tests/test_gguf_source_build_runtime_1348.py`、`backend/tests/test_omnivoice_subprocess.py`、`tests/test_gpu_pool_queue_accounting_1190.py`（修复宿主依赖）。
- 文档同步：`CHANGELOG.md`、`docs/performance.md`、`docs/engines/omnivoice.md`、`docs/engines/omnivoice-subprocess.md`。

## 2026-12-01 有声读物页面批量导入文件夹（预处理队列）

- 有声读物页面【导入】按钮右侧新增【导入文件夹】按钮。
- 点击后读取文件夹内所有 `.md` 文件（按文件名自然排序），放入【预处理队列】，并自动将第一个文件载入编辑器。
- 用户在编辑器中为每个 md 文件确认参数（配音、语言、格式、输出等）。
- 点击【创建有声读物】后：当前文稿作为独立任务加入任务队列（右下角任务 dock 可见），并自动加载队列中的下一个 md 文件覆盖原文稿，直至所有文件都进入任务队列。
- 队列 UI 支持查看待确认数量、单个移除、一键清空；非 md 文件被忽略，空文件夹给出警告提示。
- 涉及文件：
  - `electron/src/renderer/src/features/longform/preprocess-queue.tsx`（新增组件 + md 过滤/排序工具）
  - `electron/src/renderer/src/features/longform/longform-page.tsx`（导入文件夹按钮、队列状态、创建时逐个入队并自动加载下一个文件）
  - `electron/src/renderer/src/i18n/locales/*.json`（21 个语言文件新增 audiobook.import_folder / queue_* 键）
  - 测试：`electron/src/renderer/src/features/longform/preprocess-queue.test.tsx`

## 2026-12-08 计算时长预算保存后立即生效

- 问题：预算是后端启动时读取的常量，保存后必须重启后端才生效；而 `run_app.bat` 检测到后端已在运行就直接复用、不会重启，因此设置页一直显示旧值（例如 9999），看起来像输入框被限制在 9999。
- 修复：`/system/set-env` 保存 `OMNIVOICE_GENERATE_TIMEOUT_S` / `OMNIVOICE_CPU_GENERATE_TIMEOUT_S` 时同步更新 `services/model_manager.py` 的运行时预算常量，`/system/info` 与 `generate_timeout_s()` 立即返回新值；清空则回落到默认值。
- 设置页保存成功后重新拉取 `/system/info`，行下方提示由「重启应用后生效」改为「立即生效」。
- 涉及文件：
  - `backend/api/routers/system.py`（新增 `_apply_timeout_budget`，设置/清空时调用）
  - `electron/src/renderer/src/features/settings/performance-settings.tsx`（保存后 invalidate `system-info`，提示文案改用 `settings.generate_timeout_applied`）
  - `electron/src/renderer/src/i18n/locales/*.json`（21 个语言文件新增 `generate_timeout_applied`）
  - 测试：`tests/test_generate_timeout_settings_1787.py`（新增「无需重启即生效」用例 + 全局预算还原夹具）

## 2026-12-08 计算时长预算取消上限

- 设置 → 计算设备 → 计算时长预算：加速（GPU）预算与 CPU 预算输入框不再有 6 小时上限，任意正数秒数均可填写并保存。
- 后端 `/system/set-env` 对 `OMNIVOICE_GENERATE_TIMEOUT_S` / `OMNIVOICE_CPU_GENERATE_TIMEOUT_S` 只校验「有限正数」，移除 `_MAX_GENERATE_TIMEOUT_S`（21600s）上限。
- 涉及文件：
  - `electron/src/renderer/src/features/settings/performance-settings.tsx`（去掉 `max="21600"` 与 `<= 21600` 校验）
  - `backend/api/routers/system.py`（正数 + 有限性校验，无上限）
  - 测试：`tests/test_generate_timeout_settings_1787.py`、`electron/src/renderer/src/features/settings/performance-settings.test.tsx`
  - 文档同步：`CHANGELOG.md`、`docs/electron-performance.md`

## 2026-12-09 待处理列表改为全局悬浮层

- 待处理列表（导入文件夹产生的 `.md` 批次）不再挂在有声读物页面右侧，改为与任务队列同层级的悬浮窗（`fixed z-50`），挂在 App 根部，切换页面不会消失。
- 收起态是左下角小胶囊（显示待处理文件数量），点击展开；展开后可拖动到屏幕任意位置，位置记忆在 localStorage。
- 悬浮窗内点击文件名即导入该文件（自动导航到有声读物页执行），右侧叉号从列表移除该文件，另有【跳过】【清空】按钮；有声读物页正在导入/合成时按钮禁用。
- 有声读物页的批量流程（创建/跳过自动载入下一个 md）保持不变，只是队列状态改由共用 Store 承载。
- 涉及文件：
  - `electron/src/renderer/src/lib/preprocess-queue.ts`（新增模块级 Store）
  - `electron/src/renderer/src/components/preprocess-queue-dock.tsx`（新增悬浮窗）
  - `electron/src/renderer/src/app.tsx`（挂载悬浮窗）
  - `electron/src/renderer/src/features/longform/preprocess-queue.tsx`、`longform-page.tsx`（改为读写 Store，删除页面内面板）
  - 测试：`electron/src/renderer/src/components/preprocess-queue-dock.test.tsx`、`electron/src/renderer/src/features/longform/preprocess-queue.test.tsx`

## 2026-12-14 任务详情页可修改排队中任务的配置参数

- 任务队列展开某一行（任务详情页）时，`排队中` 任务的所有配置参数可直接编辑：输出文件名、输出文件夹（输出文件路径）、输出文本、以及全部超参数（config 键值）。
- 输出文件名去掉 `.wav/.mp3/.m4b` 后缀后保存，并与输出文件夹拼接实时预览最终输出文件路径；输出文件夹支持手输绝对路径（含盘符）或调用原生文件夹选择器。
- 输出文本编辑后同步写回 `config.text`，runner 提交的是修改后的文本；编辑超参数时保持类型（数字仍是数字、布尔为勾选框、对象按 JSON 解析并校验），全部编辑都会重算去重键，使"参数完全一致"的重复判定始终准确。
- 非 `排队中` 状态（运行中/已暂停/已完成/失败/已取消）的参数只读，详情页显示"仅【排队中】任务可修改参数"提示，`updateQueuedTask` 也会拒绝非排队任务的写入，避免行内数据与后端作业/磁盘文件不一致。
- 修改输出文件夹时会清掉旧的 macOS 沙盒书签（旧书签只授权旧目录）。
- 涉及文件：
  - `electron/src/renderer/src/lib/task-queue.ts`（新增 `updateQueuedTask`、`QueuedTaskPatch`、`dedupeKeyFor`；`renameOutput` 改为委托，仅排队任务可改名）
  - `electron/src/renderer/src/components/task-queue-dock.tsx`（详情页新增 `OutputFolderInput`、`OutputTextInput`、`ConfigEditRow`）
  - `electron/src/renderer/src/i18n/locales/*.json`（21 个语言文件新增 `taskQueue.outputDir`、`taskQueue.outputDirPlaceholder`、`taskQueue.editHint`）
  - 测试：`electron/src/renderer/src/lib/task-queue.test.ts`、`electron/src/renderer/src/components/task-queue-dock.test.tsx`

## 2026-12-15 待处理列表与任务列表联动停靠

- 【待处理列表】固定在左、【任务列表】固定在右，两个悬浮窗共享一个 `fixed z-50` 停靠容器，展开和收起状态均保持左右粘连，页面切换不会消失。
- 拖动任意一侧的标题栏或收起胶囊都会移动整组；统一记忆整组位置，并在窗口缩放、展开/收起导致尺寸变化时自动收回到可视区域。
- 停靠容器增加渐变描边、彩色投影与高光，两个列表分别使用紫色/主题色图标和计数徽章，提升辨识度。
- 涉及文件：`electron/src/renderer/src/components/preprocess-queue-dock.tsx`（共享容器与联动拖动）、`task-queue-dock.tsx`（接入共享拖动与粘连样式）、`app.tsx`（挂载停靠组）。
- 验证：两个悬浮窗组件测试共 16 项通过，相关文件 lint 通过，`bun run build:web` 通过。
