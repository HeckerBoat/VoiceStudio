# 数据库表设计说明

数据库文件：`backend/core/config.py` 的 `DB_PATH`（项目数据目录下 `omnivoice.db`，SQLite，WAL 模式）。本文件记录本次改动涉及的表；其余历史表结构以 `backend/core/db.py::_BASE_SCHEMA` 为权威。

## jobs（后台任务状态机）

| 字段 | 类型 | 含义 |
|---|---|---|
| id | TEXT PK | 任务 ID（uuid hex），也是 `/tasks/stream/{id}` 的流 ID |
| type | TEXT | 任务类型：`synthesis`（克隆/设计合成）、`audiobook_job`（有声书）、dub/batch 等既有类型 |
| project_id | TEXT | 可选，归属项目 |
| status | TEXT | `pending → running → done/failed/cancelled` 的状态机 |
| created_at | REAL | 创建时间（epoch 秒） |
| started_at | REAL | **本次新增**：worker 实际开始执行的时刻。前端刷新后以它为准显示"任务执行时间"，COALESCE 保证重试不重置 |
| updated_at | REAL | 最近一次状态变更时间 |
| finished_at | REAL | 结束时间（终态才写入） |
| error | TEXT | 失败原因（结构化失败事件的 reason） |
| meta_json | TEXT | 预留元数据 |

为什么这样设计：任务执行与 HTTP 请求解耦后，"任务还在跑吗、跑了多久"的唯一事实来源必须是后端持久层。`started_at` 与 `created_at` 分开是因为排队等待时间不属于执行时间（前端耗时显示只采 `started_at → finished_at`）。旧库通过 `_reconcile_additive_columns` 自动补列，无需手工迁移。

## job_events（SSE 事件尾）

| 字段 | 类型 | 含义 |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | 行号 |
| job_id | TEXT | 所属任务（逻辑外键 → jobs.id） |
| seq | INTEGER | 任务内严格递增序号，支持 `?after_seq=N` 断点续传 |
| created_at | REAL | 事件时间 |
| payload | TEXT | 原始 SSE 帧（`data: {...}`），刻意保持不透明以便事件形态演进 |

设计说明：每任务封顶 500 条（超限裁剪最旧），保证 DB 有界；`seq` 让刷新后的前端从上次看到的位置继续重放，已结束任务直接回放终态。
