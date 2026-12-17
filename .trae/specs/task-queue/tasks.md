# 任务栏 / 任务队列 实施任务

> 规格：`.trae/specs/task-queue/spec.md`（需先审批）

## T1 后端输出文件路由
- [x] 新建 `backend/api/routers/output_files.py`：`GET /outputs/dir`、`POST /outputs/save`、`GET /outputs/zip`、`POST /outputs/delete`
- [x] `backend/main.py` import 元组 + `_router_modules.extend` 注册
- 验收：`python -m pytest backend/tests/test_output_files_api.py -q` 全绿

## T2 后端测试
- [x] 新建 `backend/tests/test_output_files_api.py`（tmp_path + monkeypatch OUTPUTS_DIR）
- [x] 覆盖：路径穿越、重名 `(2)`、zip 跳过非法项、delete 不越界、dir 绝对路径

## T3 前端队列数据层
- [x] 新建 `electron/src/renderer/src/lib/task-queue.ts`
  - 类型 / store / localStorage 持久化 / 重启恢复
  - `enqueueTask` + `dedupeKey` + `drain()` 串行执行器 + abort 控制
  - `pauseAll` / `resumeAll` / `cancelAll` / `clearAll` / `deleteTasks` / `moveTask` / `renameOutput` / `downloadTask` / `downloadAll`
  - `useTaskQueue` / `useTaskClock` / `useOutputsDir`
- [x] 从 `hooks/use-generate.ts` 迁入 `announceResultNotices`、错误文案统一函数

## T4 use-generate 改造
- [x] `generate()` 改为入队（保留语言/blocker 校验与 instruct 清洗）
- [x] `isGenerating/progress/elapsedSeconds/error` 从队列派生
- [x] `cancel()` 改为取消展示任务；`canGenerate*` 去掉 `!isGenerating`
- [x] `features/clone/action-bar.tsx`、`features/design/design-page.tsx` 按钮 disabled 去掉 `isGenerating`

## T5 任务栏 Dock
- [x] 新建 `electron/src/renderer/src/components/task-queue-dock.tsx`
  - 折叠/展开、列式行、状态/进度/整数秒耗时
  - 行点击单值展开详情（配置参数、输出文件名编辑、输出路径、输出文本、错误）
  - 工具栏：暂停/继续/取消/清空/删除选中/上移/下移/置顶/置底/批量下载
  - 单条下载、"在文件夹中显示"
- [x] 挂载到 `electron/src/renderer/src/app.tsx`

## T6 i18n
- [x] 21 个 `locales/*.json` 增加 `taskQueue` 命名空间真实翻译
- [x] `bun run --cwd electron locale:check` 通过

## T7 前端测试
- [x] 新建 `electron/src/renderer/src/lib/task-queue.test.ts`（入队/去重/排序/暂停继续/恢复/整数耗时）
- [x] 修复受影响的既有测试（use-generate、action-bar）

## T8 全量验证
- [x] `bun run --cwd electron typecheck`
- [x] `bunx vp test --run src/lib/task-queue.test.ts`
- [x] `python tests/test_locale_parity.py`
- [x] `python tests/test_no_hardcoded_cjk.py`
- [x] `python -m pytest backend/tests/test_output_files_api.py -q`
