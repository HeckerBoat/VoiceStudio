# VoiceStudio 接口调用说明

后端为 FastAPI，默认监听 `0.0.0.0:5023`（`config/app.json` 的 `ports.backend`，可用环境变量 `OMNIVOICE_PORT` 覆盖）。
本机访问：`http://127.0.0.1:5023`；对外 socket：`100.93.80.112:5023`（启动时打印）。
所有接口均为 JSON（除音频/文件下载），无需额外 SDK；在线调试见 `http://127.0.0.1:5023/docs`。

## 1. 语音合成（任务栏入队所调用的接口）

### `POST /generate`

```json
{
  "text": "要合成的文本",
  "engine": "phonon",
  "language": "en",
  "profile_id": "可选，克隆音色 ID",
  "voice": "可选，预设音色名",
  "speed": 1.0
}
```

返回音频流或生成结果（与现有前端 `generate` 调用一致）。TTS 策略为**逐句合成后合并**：文本按句号、问号、感叹号（含全角）切分为句子，每句单独送入引擎，最后把逐句音频交叉淡入合并为一个文件；一句长度超过 `max_chunk_chars`（默认 800）时再按分句/空格切分，`max_chunk_chars=0` 表示整段直送引擎。`/v1/audio/speech` 与有声读物/长篇任务使用同一策略。

指定 `engine` 即可切换引擎，例如：

- `phonon` — phonon-godot-TTS（Gradium Phonon），CPU，24 kHz；需先安装 `uv pip install ptts` 并准备本地权重 `weights/phonon-31m-en`。
- `m5-tts` — ASLP M5-TTS，50M，零样本声音克隆，24 kHz；运行时与权重从项目相对路径 `AbsorbedFunc/M5-TTS` 读取。
- 其他引擎见 `docs/engines/README.md`。M5-TTS 与 phonon-godot-TTS 始终列在 TTS 模型设置中；依赖或权重未就绪时只展示原因，不允许选择。

## 2. 输出文件（任务栏下载）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/outputs/dir` | 返回默认输出目录（绝对路径），前端据此拼接最终路径 |
| POST | `/outputs/save` | 请求体 `{source, name}`；`source` 为 `OUTPUTS_DIR` 内的生成文件名，`name` 为用户输出文件名；按名复制并返回 `{output_file_name, output_file_path}` |
| GET | `/outputs/zip?files=a.wav&files=b.wav` | 把多个用户命名文件打包为 `voicestudio-outputs.zip` 下载（批量下载） |
| POST | `/outputs/delete` | 请求体 `{files: ["a.wav", ...]}`；只删除用户命名副本，不删除生成历史原文件；返回 `{deleted, failed}`，`failed` 为实际删除失败的文件名列表，文件已不存在不计为失败 |

命名与路径安全：文件名经 `portable_filename` 净化（去除路径穿越与非法字符），并通过 `contained_join` 限制在输出目录内；重名自动追加 ` (2)`、` (3)`。

示例：

```bash
curl -X POST http://127.0.0.1:5023/outputs/save \
  -H "Content-Type: application/json" \
  -d "{\"source\":\"8f3c....wav\",\"name\":\"demo.wav\"}"
```

## 3. Electron 原生保存

桌面端通过 preload 暴露的 `files.saveAudio({url, suggestedName})` 打开系统保存对话框；浏览器端回退为 `<a download>`。外部系统调用时直接使用上面的 HTTP 接口即可。

有声读物页面选择本地输出目录使用以下桥接方法（仅 Electron 渲染进程可用）：

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `files.chooseDirectory` | `title?: string` | `{path, bookmark} \| null` | 打开原生目录对话框；可选择任意本地目录（含盘符根目录），取消返回 `null`；`bookmark` 供 macOS 沙盒构建授权写入 |
| `files.saveAudioToDirectory` | `{url, directory, fileName, method?, bookmark?}` | `{canceled, path?}` | 从当前后端下载成品并写入用户所选目录；自动创建目录、净化文件名、重名追加 ` (2)`；写入失败不破坏已有文件 |

示例（渲染进程）：

```js
const picked = await window.voicestudio.files.chooseDirectory('输出文件夹');
if (picked) {
  await window.voicestudio.files.saveAudioToDirectory({
    url: '/api/audio/audiobook_123.m4b',
    directory: picked.path,
    fileName: '我的书.m4b',
    bookmark: picked.bookmark ?? undefined,
  });
}
```

任务队列会把用户在页面上填写的 `outputDir` 保存进任务；完成后优先写入该目录，失败时回退到 `OUTPUTS_DIR`，避免成品丢失。

## 3. 后台合成任务（刷新页面不影响执行）

任务栏的合成任务现在以后台任务方式在后端执行：提交后立即返回 `job_id`，渲染过程与 HTTP 请求生命周期完全解耦——前端窗口刷新/重载不会中断后端渲染；刷新后前端通过 `GET /jobs/{id}` + SSE 重放恢复任务状态与执行时间（以 `jobs.started_at` 为准）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/generate/job` | 请求体与 `POST /generate` 完全相同（multipart，含可选 `ref_audio`）；返回 `{job_id}`，任务状态/事件持久化到 `jobs` / `job_events` |
| POST | `/audiobook/job` | 请求体与 `POST /audiobook` 完全相同（JSON）；返回 `{job_id}` |
| GET | `/tasks/stream/{job_id}` | SSE 事件流（进度/警告/`done`/`error`）；`?after_seq=N` 断线重连回放已持久化事件 |
| GET | `/jobs` | 列出持久化任务；`status=active` 只看 pending/running |
| GET | `/jobs/{job_id}` | 单个任务状态（`status`、`started_at`、`finished_at`、`error`） |
| GET | `/jobs/{job_id}/events` | 已持久化的 SSE 事件尾（`{job, events}`） |
| POST | `/tasks/cancel/{job_id}` | 取消后台任务（任务不存在返回 404） |

示例：

```bash
# 提交后台合成任务
curl -X POST http://127.0.0.1:5023/generate/job -F "text=Hello" -F "ref_audio=@ref.wav"
# → {"job_id":"a1b2c3d4e5f6"}

# 订阅进度（SSE）
curl -N http://127.0.0.1:5023/tasks/stream/a1b2c3d4e5f6
# 事件示例：data: {"type":"running","started_at":1770000000.1}
#           data: {"type":"progress","percent":42}
#           data: {"type":"done","id":"take-1","audio_path":"xxx.wav",...}
```

## 4. 长文本中断恢复

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/audiobook/jobs` | 只返回可恢复的 Stories 任务，不返回已中断的有声读物 |
| POST | `/audiobook/resume/{job_id}` | 只恢复 Stories；传入有声读物任务 ID 返回 `404`，不会启动生成 |

已中断的有声读物需要重新通过 `POST /audiobook` 创建；前端重启时也不会把中断的有声读物自动重新排队。尚未开始执行的排队任务仍会恢复。

## 5. 脚本文案按路径导入（浏览器版目录浏览）

浏览器不会把用户所选文件的本地绝对路径交给页面（只能拿到文件名），而「导入脚本后自动把上级目录\有声书 填到【输出文件夹】」需要绝对路径，所以浏览器版改由后端参与：前端用这三个接口列出目录、按路径读取脚本文案，并提前创建输出文件夹。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/audiobook/browse?path=<绝对目录>` | 列出该目录下的子目录 + 可导入的脚本文案（`.txt/.md/.markdown/.srt/.vtt/.epub/.pdf`），目录在前、按名称排序，单次最多 2000 条；`path` 省略时返回盘符/根目录列表（`entries` 全是目录）。返回 `{path,parent,roots,entries:[{name,path,dir}],truncated}`；相对路径 400、目录不存在 404、无权限 403 |
| POST | `/audiobook/import-path` | 请求体 `{"path":"D:\\scripts\\第一章.md","chapterize":true}`：按绝对路径读取脚本文案，`chapterize=false` 时返回原文（故事页自行解析 srt/vtt）。返回 `{text,chapters,path,name}`；非脚本文案后缀 400、文件不存在 404、超过 64 MB 400 |
| POST | `/audiobook/ensure-folder` | 请求体 `{"path":"D:\\scripts\\有声书"}`：校验并创建该输出文件夹（已存在则直接返回）。返回 `{path}`，路径被拒绝或无法创建时 `path` 为 `null`（渲染阶段仍会再创建） |

示例：

```bash
curl "http://127.0.0.1:5023/audiobook/browse?path=D%3A%5Cscripts"
# → {"path":"D:\\scripts","parent":"D:\\","roots":["C:\\","D:\\"],
#    "entries":[{"name":"有声书","path":"D:\\scripts\\有声书","dir":true},
#               {"name":"第一章.md","path":"D:\\scripts\\第一章.md","dir":false}],"truncated":false}

curl -X POST http://127.0.0.1:5023/audiobook/import-path \
  -H "Content-Type: application/json" \
  -d '{"path":"D:\\scripts\\第一章.md"}'
# → {"text":"# 第一章\n…","chapters":1,"path":"D:\\scripts\\第一章.md","name":"第一章.md"}
```

## 6. 注意事项

- 服务默认允许跨网络访问（`run_app.bat` 绑定 `0.0.0.0`）。当前未强制登录鉴权，请只在可信网络（如 Tailscale/内网）中暴露 5023。
- 大文件走流式响应；批量任务请轮询 `/batch/jobs`，不要重复提交相同参数（前端任务队列会按参数去重）。
