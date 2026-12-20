# 架构文件索引（本次新增）

| 文件 | 作用 |
| --- | --- |
| `electron/src/renderer/src/lib/preprocess-queue.ts`（新增） | 待处理队列的模块级 Store（`@tanstack/store`）：`files`（还没确认参数的 .md，index 0 是下一个）、`locked`（有声读物页导入/合成中则禁用按钮）、`request`（悬浮列表的点击意图）；动作 `setPendingFiles`/`takePendingFile`/`shiftPendingFile`/`clearPendingFiles`/`setPendingLocked`/`requestPendingQueue`/`consumePendingRequest` |
| `electron/src/renderer/src/components/preprocess-queue-dock.tsx`（新增） | 待处理列表悬浮窗：与任务队列同层级（`fixed z-50`）挂在 App 根部，切页面不消失；收起态为左下角胶囊（显示待处理数量），展开后列出文件名、【跳过】【清空】，可拖动且位置记忆在 `localStorage`；点击文件名会把 import 意图写入 Store 并导航到 `/audiobook` |
| `electron/src/renderer/src/components/preprocess-queue-dock.test.tsx`（新增） | 悬浮窗回归测试：空队列不渲染、胶囊计数与展开、点击文件名入 Store 并导航、单个移除、跳过与清空 |
| `electron/src/renderer/src/app.tsx`（修改） | 在 `TaskQueueDock` 同级挂载 `PreprocessQueueDock`，保证切换路由后待处理列表仍悬浮显示 |
| `electron/src/renderer/src/features/longform/preprocess-queue.tsx`（修改） | 组件改为只渲染文件名行（标题/跳过/清空移到悬浮窗头部），`filterMarkdownFiles` 过滤并自然排序 .md 文件 |
| `electron/src/renderer/src/features/longform/longform-page.tsx`（修改） | `pendingFiles`/`batchActive` 本地状态改为读写共用 Store；页面发布 `locked` 状态、消费悬浮列表的 `import`/`skip` 意图（其它页面点击时导航回来后才执行）；删除页面右侧原来的待处理列表面板 |
| `electron/src/renderer/src/features/longform/preprocess-queue.tsx` | 有声读物页"导入文件夹"功能的预处理队列：`filterMarkdownFiles` 过滤并自然排序 .md 文件；`PreprocessQueue` 组件渲染待确认文件列表（计数/单个移除/清空） |
| `electron/src/renderer/src/features/longform/preprocess-queue.test.tsx` | 上述组件与过滤逻辑的回归测试 |
| `electron/src/renderer/src/features/longform/longform-page.tsx`（修改） | 有声读物页主页面：新增【导入文件夹】按钮、`pendingFiles` 队列状态、【创建有声读物】时逐个入队并自动加载下一个 md 文件 |
| `electron/src/renderer/src/i18n/locales/*.json`（修改） | 21 个语言文件新增 `audiobook.import_folder`、`audiobook.queue_title/pending/next/remove/clear/no_md` 键 |
| `electron/src/renderer/src/features/longform/import-output.ts`（新增） | 导入脚本文案时生成输出设置的补丁：`importedOutputPatch(fileName, filePath, folderName)` 用文件名（去扩展名）填【输出文件名】，用脚本所在上级目录 + 文件夹名（如 `有声书`）填【输出文件夹】，并清空 macOS 沙盒书签；路径未知（Web 构建）时只填文件名 |
| `electron/src/renderer/src/features/longform/import-output.test.ts`（新增） | 上述补丁函数的回归测试（Windows/POSIX 分隔符、无绝对路径时不改输出文件夹、文件夹名为空时取上级目录） |
| `electron/src/renderer/src/features/longform/longform-page.tsx`（修改） | 导入脚本文案（单文件/多选/导入文件夹）后调用 `importedOutputPatch`，通过 `bridge.files.pathForFile` 取脚本绝对路径，自动覆盖【输出文件名】与【输出文件夹】；有声读物页与故事页共用同一逻辑 |
| `electron/src/renderer/src/lib/preprocess-queue.ts`（修改） | 待处理队列的条目类型为 `ScriptSource`（`{name, file}`），保存系统文件选择框给出的 `File` 句柄；`PendingQueueRequest.import` 携带 `source` |
| `backend/api/routers/audiobook.py`（修改） | 新增浏览器版导入链路：`GET /audiobook/browse`（列目录+脚本文案，相对路径 400/不存在 404/无权限 403，单次上限 2000 条）、`POST /audiobook/import-path`（按绝对路径读取文案并返回 `text/path/name`，`chapterize=false` 返回原文）、`POST /audiobook/ensure-folder`（导入时提前创建「上级目录\\有声书」）；导入解码逻辑抽成 `_script_text` 供上传与按路径两条链路共用 |
| `backend/tests/test_audiobook_script_paths.py`（新增） | 上述三个接口的回归测试：目录在前排序、根目录列表、相对路径/不存在目录拒绝、按路径导入（章节化与原文）、非脚本文案与超限拒绝、输出文件夹创建 |
| `tests/test_spa_asset_cache.py` | SPA 资源缓存回归测试：/assets 下哈希资源必须返回 `immutable` 缓存头，`/` 与 `/index.html` 必须返回 `no-cache`，API 路径不受影响 |
| `backend/main.py`（修改） | 新增 `SpaAssetCacheMiddleware`：为 Vite 哈希资源注入不可变缓存头，消除每次页面加载的 ~60 次 304 重验证往返；`run_app.bat`（修改）：就绪轮询改为单 PowerShell 进程 300ms 快速轮询，后端改用 `.venv` python 直接启动以跳过 `uv run` 开销 |
| `tests/test_abandoned_hold_expiry.py` | 被放弃任务（僵尸线程）retry 阻断（drain gate）自动到期回归测试：超过 `ABANDONED_HOLD_CAP_S` 后 gate 自动清除并重建 GPU 池（Flush 语义）；近期僵尸仍拒绝并提示自动解除；cap=0 恢复永久阻断；已完成的僵尸不会被计为过期 |
| `tests/test_job_wedge_cap.py` | 单任务 24 小时硬性卡死上限与任务结束自动清理回归测试：心跳喂养的任务在 `JOB_WEDGE_CAP_S` 处被跳过（卸载模型+sidecar+注册 drain）、cap=0 恢复旧行为、正常任务触发 `cleanup_after_job()`（gc+free_vram）、`OMNIVOICE_POST_JOB_CLEANUP=0` 关闭、任务内 `register_job_temp` 注册的临时文件/目录任务结束（含失败）即删、池外注册为 no-op |
| `backend/services/model_manager.py`（修改，wedge cap / post-task cleanup） | 新增 `JOB_WEDGE_CAP_S`（env `OMNIVOICE_JOB_WEDGE_CAP_S`，默认 86400s = 24 小时）硬性执行上限：`run_on_gpu_pool_guarded` 主循环超过即抛 `_JobWedgeCapExceeded` → `_unload_after_wedge()`（unload_all + unload_all_sidecars + gc + free_vram）+ 记录卡死栈 + 重建池 + 抛出带 skip 说明的 `GpuJobTimeoutError`；新增 `cleanup_after_job()`（`OMNIVOICE_POST_JOB_CLEANUP`，默认开）在任务正常结束时回收 gc/显存缓存；新增 `register_job_temp()` 任务级临时文件注册表（ContextVar，`_job()` finalizer 中 `_cleanup_job_temps()` 统一删除） |
| `backend/services/tts_backend.py`（修改） | 长参考窗口 WAV（`_recall_passage` 存活窗口、`_materialize_window` 返回路径）注册进任务级临时注册表，作为"调用者负责删除"的兜底，任务结束自动清理 |
| `backend/services/model_manager.py`（修改） | GPU 默认计算预算 300s→600s；`_ABANDONED_DRAINS` 改为 fut→放弃时间映射，新增 `ABANDONED_HOLD_CAP_S` 与 `_expire_stale_abandoned_drains()`，接入 `_await_abandoned_drain()`，busy 提示补充自动解除说明 |
| `backend/api/routers/synthesis_jobs.py`（新增） | 后台合成任务端点 `POST /generate/job`、`POST /audiobook/job`：接收与 `/generate`、`/audiobook` 完全相同的请求体，注册进 `core.tasks.task_manager`（状态/事件持久化到 `jobs`/`job_events`）后立即返回 `{job_id}`；渲染在后端 worker 中独立执行，前端窗口刷新不会中断它。generate 流事件被转写为 SSE 持久化（预览 PCM 不落盘，`chunk` 转为 `progress` 百分比），并首发 `running` 事件携带后端 `started_at` |
| `backend/core/db.py`（修改） | `jobs` 表新增 `started_at REAL` 列（`_BASE_SCHEMA` 声明，旧库由 additive reconcile 自动补列）：记录 worker 实际开始执行的时刻 |
| `backend/core/job_store.py`（修改） | `mark_running` 以 `COALESCE(started_at, ?)` 记录首次开始时间，重连客户端的耗时显示不会回退 |
| `backend/main.py`（修改） | 注册 `synthesis_jobs` 路由模块 |
| `electron/src/renderer/src/lib/task-queue.ts`（修改，刷新无感知任务队列） | 任务队列改为提交后台任务：`submitJob` → `POST /generate/job` / `/audiobook/job`；`consumeJobEvents` 订阅 `/tasks/stream/{id}` 更新进度/状态，`running` 事件用后端 `started_at` 校准本地计时；取消/暂停额外调用 `POST /tasks/cancel/{id}`；`reconcileWithBackend` 在后端就绪后按 `GET /jobs/{id}` + `GET /jobs/{id}/events` 恢复刷新前已提交任务的真实状态与耗时（done/failed/cancelled 采纳后端结果，pending/running 重挂 SSE 流），不再盲目重新排队 |
| `electron/src/renderer/src/components/task-queue-dock.tsx`（修改） | 后端就绪时先调用 `reconcileWithBackend()` 再 `drain()`；收起态按钮 ref 改为回调 ref 修复 React 19 类型错误 |
| `electron/src/renderer/src/hooks/use-generate.test.tsx`、`electron/src/renderer/src/lib/task-queue.test.ts`、`electron/src/renderer/src/components/task-queue-dock.test.tsx`（修改） | 测试 mock 从 `generateClone`/`consumeLongformStream` 直连流改为 `/generate/job` 提交 + `consumeTaskStream` 事件驱动；`toGenerateForm` 断言替代原 `generateClone` 参数断言 |
| `run_app.sh`（新增） | Linux/macOS 一键启动脚本（与 `run_app.bat` 行为对齐）：清空 `~/.local/state/VoiceStudio/run.log` 与后端数据目录（默认 `~/.omnivoice`）下的 `omnivoice.log`/滚动备份/`crash_log.txt` → 复用已在运行的后端（探测 `/startup/progress`）→ 端口占用检查（`ss`/`lsof`/`netstat`）→ 检查 `curl`/`uv`/`node`/`bun` → `.venv/bin/python` 缺失时 `uv sync --locked` → `frontend/dist/index.html` 缺失时 `bun run --cwd electron build:web` → 后台启动 `.venv/bin/python -m uvicorn main:app --app-dir backend --host 0.0.0.0 --port 5023` 并通过 `tail -f` 把日志同时打到终端和 `run.log` → 轮询 `/startup/progress` 等待就绪（120s，`ready`/`failed` 分别处理）→ `xdg-open`/`open` 打开浏览器（无图形会话时只打印 URL）→ 打印 `对外提供服务 socket: 100.93.80.112:5023`；`Ctrl+C` 由 `trap` 收尾停掉后端 |
| `tests/test_run_app_sh.py`（新增） | `run_app.sh` 回归测试：必须是 LF 且以 bash shebang 开头、打印对外 socket 与默认端口 5023、所有 curl 探测都走 `/startup/progress`、启动时清理 `omnivoice.log`、用 `.venv` 直跑 `uvicorn main:app` |
