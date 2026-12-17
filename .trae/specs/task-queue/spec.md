# 任务栏 / 任务队列 规格说明

> 依据：`.trae/rules/任务栏.md`（26 条需求）
> 状态：待审批（审批通过后才开始改代码）

## 0. 结论先行

- 前端本地任务队列（`@tanstack/store` + localStorage 持久化），**不新增后端任务队列**。
- 【开始合成】/【开始生成声音并合成】点击即"入队"，由前端串行执行器依次调用现有 `POST /generate`。
- 新增一个后端只读/文件管理路由 `output_files.py`（取输出目录、按用户文件名落盘、打包 zip、删除），`/generate` 不变。
- 新增右下角任务栏 Dock 组件，覆盖 26 条 UI/交互需求。
- 下载复用已有的 Electron 原生"另存为"通道（`@/lib/native-save.ts`），无需改主进程。

## 1. 目标与范围

**做**：任务入队 / 去重 / 串行执行 / 暂停继续取消 / 排序 / 删除 / 清空 / 详情展开 / 进度耗时 / 输出文件命名与路径 / 重启恢复 / 单条+批量下载。

**不做**：后端任务持久化（不使用 SQLite 存任务）、后台离线执行、跨设备同步、修改 `/generate` 的既有语义。

## 2. 已确认决策

| # | 决策 | 说明 |
|---|---|---|
| D1 | 前端本地队列 | 复用 `/generate`，不引入后端队列服务 |
| D2 | 点击合成按钮即入队并执行 | 不再"只排队不跑" |
| D3 | 覆盖 clone + design 两条链路 | 两者都走 `useGenerateClone` |
| D4 | 输出文件副本 | 任务成功后调用 `/outputs/save` 把 `OUTPUTS_DIR/<uuid>.wav` 复制为用户命名文件；原始 take 仍归 history 所有，不被删除 |

## 3. 后端

### 3.1 新增 `backend/api/routers/output_files.py`

```python
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from core.browser_guard import reject_cross_site_get
from core.config import OUTPUTS_DIR
from core.path_security import contained_join, portable_filename
import logging, os, shutil, zipfile, io

logger = logging.getLogger("omnivoice.outputs_api")
router = APIRouter()
```

端点：

1. `GET /outputs/dir` → `{"dir": os.path.abspath(OUTPUTS_DIR)}`
   - 供前端拼接 `output_file_path`（需求 24）。
2. `POST /outputs/save`
   - body: `{"source": "<OUTPUTS_DIR 内裸文件名，如 ab12cd34.wav>", "name": "<用户文件名>"}`
   - 校验：`contained_join(OUTPUTS_DIR, source)` 非 None 且是文件，否则 404 `detail="source not found"`。
   - 名称：`portable_filename(name, default="output")`；去掉已有 `.wav` 后缀后补 `.wav`。
   - 落盘：`target = contained_join(OUTPUTS_DIR, filename)`；重名依次尝试 `name (2).wav`、`(3)…`（最多 999 次）。
   - `shutil.copyfile(source_path, target)`（不移动，保护 history）。
   - 返回 `{"output_file_name": filename, "output_file_path": target}`。
   - 任一 OSError → `logger.exception(...)` + 500 `detail="save failed"`。
3. `GET /outputs/zip?files=<name>&files=<name>...`（`files: list[str] = Query(...)`），`dependencies=[Depends(reject_cross_site_get)]`
   - 逐个 `contained_join` 校验 + `isfile`，非法/缺失条目跳过并记 warning；全部无效 → 404。
   - `zipfile.ZipFile(io.BytesIO(), "w", ZIP_DEFLATED)` 写入（arcname 用 `portable_filename`，重名加序号）。
   - 返回 `StreamingResponse(BytesIO, media_type="application/zip", headers={"Content-Disposition": 'attachment; filename="voicestudio-outputs.zip"'})`。
   - 用 GET（不是 POST）是因为 Electron 原生另存为通道只支持 GET/POST 无 body。
4. `POST /outputs/delete`
   - body: `{"files": ["<name>", ...]}`
   - 只删 `contained_join` 命中的、位于 `OUTPUTS_DIR` 内的普通文件；返回 `{"deleted": n}`；非法条目忽略并记日志。
   - **只删用户副本，不删 `<uuid>.wav` 原始 take。**

### 3.2 注册

`backend/main.py`：
- `from api.routers import (...)` 元组中追加 `output_files`（放在 `media_tools as media_tools_router` 附近）。
- `_router_modules.extend([...])` 中追加 `output_files`。

### 3.3 单文件下载

不新增端点：`/audio` 已 `StaticFiles(directory=OUTPUTS_DIR)` 挂载，前端用 `/api/audio/<output_file_name>` + 原生另存为即可。

## 4. 前端数据层：`electron/src/renderer/src/lib/task-queue.ts`

### 4.1 类型

```ts
export type TaskKind = 'clone' | 'design';
export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';

export interface QueueTask {
  id: string;                       // crypto.randomUUID()
  kind: TaskKind;
  name: string;                     // 需求 1：取文本前 40 字
  status: TaskStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  progress: number | null;          // 0..100
  outputText: string;               // 需求 5
  outputPath: string | null;        // 服务端 OUTPUTS_DIR 内裸文件名
  outputFileName: string;           // 需求 24：用户可编辑，不含扩展名
  outputFilePath: string | null;    // 需求 7：保存成功后由 /outputs/save 返回
  error: string | null;             // 需求 6
  config: CloneGenerateInput;       // 需求 15：完整参数快照（不含 refAudio）
  settingsSnapshot: CloneSettings;  // rememberTake 需要
  dedupeKey: string;
}
```

- `refAudio`（File/Blob）不落盘：模块内 `Map<taskId, File|Blob>` 保存，`persist()` 时剔除。
- `elapsedSeconds(task) = Math.floor(((finishedAt ?? now) - (startedAt ?? createdAt)) / 1000)` —— **永远整数秒**（需求 23）。

### 4.2 持久化

- key：`voicestudio.synthesis.queue.v1`。
- 保存内容：任务数组（剔除 `config.refAudio`），`paused` 标志。
- 启动读取：`running` → `queued`；`config.profileId == null` 且无内存 `refAudio` 的 queued 任务，执行时置 `failed` + `error = t('taskQueue.missingReference')`（需求 25：读回未完成任务，并给出明确原因）。
- 写入节流：每次状态变更后同步写 localStorage（任务数量级很小，无需节流）。
- 跨标签页/窗口：不处理。

### 4.3 串行执行器

模块级单例，不依赖 React 生命周期：

```
drain(): 若 paused → return；若已有 running → return
  task = tasks.find(queued)；无 → return
  task.status = 'running'; startedAt = Date.now()
  release = acquireSynthesis()；为 null → 500ms 后重试（期间 status 保持 queued）
  try:
    result = await generateClone({...task.config, refAudio}, { signal, onProgress })
    onProgress 节流 100ms 写入 task.progress
    announceResultNotices(result)            // 从 use-generate 移入本模块
    setLatestOutput(result, task.outputText)
    if (task.kind === 'clone') rememberTake(result.id, task.settingsSnapshot)
    invalidate history / loaded-models / engines
    if (result.audioPath) await saveOutputCopy(task)   // POST /outputs/save
    task.outputPath = result.audioPath
    task.status = 'done'; finishedAt = Date.now(); progress = 100
    toast.success(t('tts.generationComplete'))
  catch (err):
    if 用户取消 → status 'cancelled'（已有 cancelled 标记则保留）
    else if 暂停中止 → status 'paused'
    else → status 'failed', error = 统一错误文案（abort/timeout、model_not_downloaded、describeError）
  finally:
    release?.(); persist(); queueMicrotask(drain)
```

- 信号：每个运行中任务一个 `AbortController`，保存在模块 `Map`。
- `/outputs/save` 失败：任务仍 `done`，`outputFilePath = null`，`error = t('taskQueue.saveNameFailed')`（不打断已完成结果）。

### 4.4 操作 API（导出函数 + `useTaskQueue()` hook）

| 函数 | 行为 | 需求 |
|---|---|---|
| `enqueueTask(kind, config, settingsSnapshot, refAudio)` | 计算 `dedupeKey`；与**非终态**任务比对，命中 → 返回 `'duplicate'`；否则追加到尾部并 `drain()` | 16, 17 |
| `pauseAll()` | `paused = true`；running 任务 abort 并置 `paused` | 8 |
| `resumeAll()` | `paused = false`；所有 `paused` → `queued`；`drain()` | 9 |
| `cancelAll()` | abort running；所有非终态 → `cancelled` | 10 |
| `clearAll()` | 先 `cancelAll()`，再对每个有 `outputPath` 的任务调 `/outputs/delete`，然后清空数组 | 11 |
| `deleteTasks(ids)` | 同上，仅限选中项 | 12, 18 |
| `moveTask(id, 'up' \| 'down' \| 'top' \| 'bottom')` | 在数组内重排；`top` 放到**第一个非终态任务之前** | 19–22 |
| `renameOutput(taskId, name)` | 更新 `outputFileName`；若已 `outputFilePath` 则仅改显示名（不移动文件），并提示需重新保存 | 24 |
| `downloadTask(taskId)` | `saveBackendFile({ url: '/api/audio/' + encodeURIComponent(name), suggestedName: name })` | 26 |
| `downloadAll()` | 取所有 `done` 且有 `outputPath` 的任务 → `saveBackendFile({ url: `/api/outputs/zip?files=…`, suggestedName: 'voicestudio-outputs.zip' })`（浏览器环境无 bridge 时回退为 `<a download>`） | 26 |
| `useTaskQueue()` | `useStore(queueStore)` 订阅 | — |
| `useOutputsDir()` | 懒加载 `GET /outputs/dir`，失败返回 `null` | 7, 24 |

`dedupeKey = JSON.stringify([kind, 稳定化 config, outputFileName])`（键顺序固定）。

### 4.5 计时钟

`useTaskClock()`：仅当存在非终态任务时每 1000ms 触发一次重渲染，供耗时列刷新。

## 5. `hooks/use-generate.ts` 改造

保留：语言校验、`blocker`/`designBlocker` 计算、`instructVocabulary`、instruct 清洗告警、`modelStage/modelProgress` 轮询、`stage` 本地状态、`clearError`。

改动：

1. `generate(design?)`：
   - 保留语言与 blocker 校验；
   - 构造 `input`（同现有逻辑，含 `effectiveSamplingSteps`、`announceInstructWarnings`）；
   - 生成默认 `outputFileName`（`text.trim().slice(0,40)`，空则 `'output'`）；
   - 调 `enqueueTask(...)`：
     - `'duplicate'` → `toast.warning(tr('taskQueue.duplicate'))`；
     - 成功 → `toast.success(tr('taskQueue.enqueued'))`。
   - 不再 `acquireSynthesis()`、不再直接 `generateClone`。
2. 派生状态来源改为队列：
   - `displayTask = running 任务 ?? 最新非终态任务 ?? 最新任务`
   - `isGenerating = displayTask && ['queued','running','paused'].includes(status)`
   - `progress = displayTask?.progress ?? null`
   - `elapsedSeconds = displayTask ? Math.floor(...) : 0`
   - `error = displayTask?.status === 'failed' ? displayTask.error : null`（本地 `clearError` 仍可隐藏）
3. `cancel()` → `cancelTask(displayTask.id)`。
4. `canGenerate = blocker === null`、`canGenerateDesign = designBlocker === null`（去掉 `!isGenerating`，允许多次入队）。
5. 删除本文件内的 `announceResultNotices`、`lastRoutingStatus`、`isModelNotDownloaded`、计时器/abort 逻辑（移入 task-queue）。
6. `features/clone/action-bar.tsx`、`features/design/design-page.tsx` 的合成按钮 `disabled` 去掉 `isGenerating`（保留 blocker 条件）。

## 6. 任务栏 UI：`electron/src/renderer/src/components/task-queue-dock.tsx`

挂载点：`app.tsx` 内 `RouterProvider` 之后、`Toaster` 之前。

```
固定 bottom-4 right-4 z-50
折叠态：胶囊按钮「任务队列 (n)」+ running 时显示百分比
展开态：w-[min(560px,calc(100vw-24px))] max-h-[min(70vh,640px)] 卡片
  header: 标题 + 计数 + 折叠按钮
  toolbar: 暂停/继续/取消/清空/删除选中/上移/下移/置顶/置底/批量下载
  list: 每任务一行（border-b 分隔）
```

行内容：`checkbox | name(truncate) | 状态徽标 | 百分比 | 耗时(Ns) | chevron`。

点击行 → `expandedId = id`（再点同一行 → `null`；点别的行 → 切换并收起上一个，需求 14）。checkbox 与按钮 `stopPropagation`。

详情（需求 15）：
- 输出文件名输入框（`input`，失焦/回车提交 `renameOutput`）；
- 输出文件路径（`outputFilePath` ?? `${dir}/${outputFileName}.wav` ?? "—"）+ "在文件夹中显示"；
- 输出文本、错误信息（红色）；
- 参数表：kind/text/language/profileId/seed/steps/cfg/speed/tShift/posTemp/classTemp/layerPenalty/denoise/postprocess/duration/wavBits/effectPreset；
- 单条下载、删除按钮。

空态：`t('taskQueue.empty')`。

## 7. i18n

新增命名空间 `taskQueue`，写入全部 21 个 `electron/src/renderer/src/i18n/locales/*.json`：

```
title, empty, collapse, expand, queued, running, paused, done, failed, cancelled,
progress, elapsed, outputText, error, outputPath, outputFileName,
outputFileNamePlaceholder, params, pause, resume, cancelAll, clear, deleteSelected,
moveUp, moveDown, moveTop, moveBottom, download, downloadAll, duplicate, enqueued,
select, missingReference, saveNameFailed, noOutput, showInFolder, downloadFailed,
queuedCount, kind.clone, kind.design
```

- 代码中只用 `t('taskQueue.*')`，禁止硬编码 CJK。
- 全部语种给真实翻译（不是英文占位）。

## 8. 测试

**后端**：新增 `backend/tests/test_output_files_api.py`（FastAPI `TestClient`，用 `tmp_path` monkeypatch `OUTPUTS_DIR`）：
- `save` 路径穿越（`../../etc/passwd`）→ 404；
- `save` 正常复制 + 重名 `(2)`；
- `zip` 只打包合法文件，非法条目跳过；
- `delete` 不删除目录外文件；
- `dir` 返回绝对路径。

**前端**：新增 `electron/src/renderer/src/lib/task-queue.test.ts`：
- 入队 / 重复判定 / 非法重复不追加；
- 排序（上移、下移、置顶、置底）；
- 暂停→继续状态流转；
- 重启恢复（`running` → `queued`，缺 refAudio 报错）；
- 耗时永远整数。

**回归**：`npx vitest run src/hooks/use-generate` 与 `src/features/clone/action-bar` 相关既有测试。

## 9. 需求追溯表

| 需求 | 落点 |
|---|---|
| 1 名称 | 行名称 `task.name` |
| 2 状态 | 状态徽标（queued/running/paused/done/failed/cancelled） |
| 3 进度 | 行内 `%` |
| 4 耗时 | 行内整数秒 |
| 5 输出文本 | 详情 |
| 6 错误 | 详情（红字）+ 行内错误图标 |
| 7 输出路径 | 详情 |
| 8 暂停 | `pauseAll` |
| 9 继续 | `resumeAll` |
| 10 取消 | `cancelAll` |
| 11 清空 | `clearAll`（含删除输出副本） |
| 12 删除 | `deleteTasks` |
| 13 列式+分隔线 | `border-b` 行列表 |
| 14 点击展开/收起/切换 | `expandedId` 单值 |
| 15 详情全参数 | 参数表 |
| 16 入队到底部 | `enqueueTask` push + `drain` |
| 17 重复提醒 | `dedupeKey` + toast |
| 18 删除选中 | `deleteTasks(selected)` |
| 19/20 上移/下移 | `moveTask` |
| 21/22 置顶/置底 | `moveTask` |
| 23 整数秒 | `Math.floor` |
| 24 输出文件名/路径 | `outputFileName` + `/outputs/dir` + `/outputs/save` |
| 25 重启恢复 | localStorage 载入 + `running`→`queued` |
| 26 单条/批量下载 | `downloadTask` / `downloadAll` |

## 10. 约束

- 不升版本号、不新建 md 文档、不新增 npm/pip 依赖。
- 不改 `/generate` 语义；结果仍进 OutputPanel / history。
- 所有后端报错写后端日志（`logger.exception`），前端只显示统一文案。

## 11. 验证命令

```powershell
bun run --cwd electron typecheck
bunx vp test --run src/lib/task-queue.test.ts     # 在 electron/ 下
bun run --cwd electron locale:check
python tests/test_locale_parity.py
python tests/test_no_hardcoded_cjk.py
python -m pytest backend/tests/test_output_files_api.py -q
```

## 12. 审批

请确认以上方案（尤其是 D4 副本落盘、GET 形式 zip、重启后无参考音频任务的处理）。确认后按 `tasks.md` 执行。

## 13. 后续扩展：有声读物入队

`创建有声读物` 按钮不再占用编辑页的渲染会话（`session.active`），而是把
`POST /audiobook` 的请求体（`renderBody('audiobook', draft)` + `mode: 'audiobook'`
+ `text`）作为 `kind: 'audiobook'` 任务入队，按钮保持高亮可继续操作：

- `TaskConfig` 扩展为 `SynthesisTaskConfig | AudiobookTaskConfig`，用 `mode`
  判别；`settingsSnapshot` 对有声读物任务可选。
- 执行器分支调用 `POST /audiobook`，用 `consumeLongformStream` 按章节回填进度
  （`completed / chapters * 100`），完成事件里的 `output` 写入任务输出路径，
  并通过 `/outputs/dir` 拼出完整文件路径。
- 详情页对有声读物展示 `text/format/language/default_voice/loudness/cover_path`
  参数；输出文件名在渲染完成前由标题占位、完成后替换为真实文件名，因此不可
  手工重命名。
- 暂停 = 中断流；继续 = 重新发起同一请求（后端章节缓存让重跑很快）。
- 去重规则不变：同 `kind + config + outputFileName` 的未完成任务视为重复。
