# VoiceStudio Docker 部署指南（服务器 / Kaggle）

镜像：`palashdeb/omnivoice-studio`（Docker Hub）/ `ghcr.io/debpalash/voicestudio`（GHCR，等价）
镜像仅提供 **linux/amd64** 架构。仓库内文件：`deploy/Dockerfile`、`deploy/docker-compose.yml`。
容器内部端口 **5023**，数据卷挂载点 **/app/omnivoice_data**（sqlite 数据库、用户音色、HF 模型缓存）。

---

## 一、服务器部署（Linux amd64）

### 1. 前置要求

| 项目 | 要求 |
|------|------|
| 架构 | linux/amd64 |
| 内存 | 8 GB（推荐 16 GB+） |
| 磁盘 | ~10 GB（模型权重 + 缓存，建议 20 GB+） |
| GPU | 可选：CUDA 4 GB 显存可用（TTS 自动回退 CPU），8 GB+ 舒适；AMD 需 amdgpu 内核驱动 |

### 2. 直接 docker run（最简）

CPU 模式：

```bash
# 生成管理 API Key（服务端管理员操作需要它）
export OMNIVOICE_API_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

docker run -d --name omnivoice \
  -p 127.0.0.1:5023:5023 \
  -e OMNIVOICE_API_KEY="$OMNIVOICE_API_KEY" \
  -v omnivoice-data:/app/omnivoice_data \
  palashdeb/omnivoice-studio:stable
```

NVIDIA GPU 模式（宿主机需先装 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)）：

```bash
export OMNIVOICE_API_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

docker run -d --name omnivoice --gpus all \
  -p 127.0.0.1:5023:5023 \
  -e OMNIVOICE_API_KEY="$OMNIVOICE_API_KEY" \
  -v omnivoice-data:/app/omnivoice_data \
  palashdeb/omnivoice-studio:stable
```

AMD GPU（ROCm）模式：使用专用 `:stable-rocm` 镜像，无需工具包，透传设备节点即可：

```bash
export OMNIVOICE_API_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

docker run -d --name omnivoice \
  --device /dev/kfd --device /dev/dri \
  -p 127.0.0.1:5023:5023 \
  -e OMNIVOICE_API_KEY="$OMNIVOICE_API_KEY" \
  -v omnivoice-data:/app/omnivoice_data \
  palashdeb/omnivoice-studio:stable-rocm
```

> RDNA3 消费级卡（RX 7900 XTX/XT）检测不到 GPU 时追加 `-e HSA_OVERRIDE_GFX_VERSION=11.0.0`。

### 3. docker compose（推荐，仓库自带三套 profile）

```bash
cd VoiceStudio
export OMNIVOICE_API_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

docker compose -f deploy/docker-compose.yml --profile cpu up -d    # CPU
docker compose -f deploy/docker-compose.yml --profile gpu up -d    # NVIDIA GPU
docker compose -f deploy/docker-compose.yml --profile rocm up -d   # AMD GPU
```

从源码构建而非拉镜像：注释掉 compose 中 `image:` 行，取消注释 `build:` 三行；ROCm 构建需额外传 `BASE_IMAGE` / `GPU_FLAVOR` 参数（见 compose 注释）。

### 4. 查看状态与日志

```bash
docker logs -f omnivoice        # 首次启动下载 ~4 GB 模型，进度在日志里
docker ps                       # 健康检查通过后再访问
curl http://localhost:5023/health
```

浏览器打开 `http://服务器IP:5023`，UI 提示输入 API Key 时粘贴上面生成的值（Docker NAT 掩盖了浏览器真实回环来源，设置/诊断等管理员操作需要该 Key）。

### 5. 对外暴露与安全

- 默认端口映射为 `127.0.0.1:5023:5023`（仅本机可访问）。如需局域网/外网访问，改为 `-p 0.0.0.0:5023:5023` 或 `-p 5023:5023`。
- 公网/不可信网络部署**必须**设置长随机 `OMNIVOICE_API_KEY`，且不要直接暴露 HTTP 到公网——建议放在加密私有覆盖网络（Tailscale/ZeroTier）或 HTTPS 反向代理之后。
- 用域名（如 `http://nas.lan:5023`）而非 localhost/IP 访问时：`-e OMNIVOICE_ALLOWED_HOSTS=nas.lan`。
- 反向代理分离域名部署时：`-e OMNIVOICE_PUBLIC_API_BASE=https://api.your-host.example` 和 `-e OMNIVOICE_ALLOWED_ORIGINS=https://ui.your-host.example`。
- 镜像自带 `OMNIVOICE_SERVER_MODE=1`（放宽桌面版回环来源限制，issue #261）；若自建回环鉴权代理可设回 `0`。

### 6. 更新与数据持久化

```bash
docker pull palashdeb/omnivoice-studio:stable
docker rm -f omnivoice
# 重新执行第 2 步的 docker run —— 数据在 omnivoice-data 卷中，升级不丢失
```

| 镜像 tag | 含义 |
|---------|------|
| `:stable` / `:stable-rocm` | 最新正式发布版（生产推荐） |
| `:latest` / `:rocm` | main 分支滚动预览版 |
| `:0.5.6`、`:0.5`、`:sha-xxxxxxx` | 精确版本/提交 |

复用宿主机已有 HF 缓存：`-v ~/.cache/huggingface:/app/omnivoice_data/huggingface`（容器写入的文件归 root 所有）。

---

## 二、Kaggle 部署

> **限制说明**：Kaggle Notebook 环境不提供 Docker daemon，无法直接 `docker run`。
> 等效方案是在 Notebook 中按镜像的构建逻辑直接装依赖并启动后端，再用隧道暴露端口。
> 环境为 amd64 Linux，T4/P100 GPU 可被 CUDA 后端自动检测。

### 1. 单元格 1 —— 克隆仓库并安装依赖

```python
!git clone https://github.com/debpalash/VoiceStudio.git /kaggle/working/VoiceStudio
%cd /kaggle/working/VoiceStudio

# 镜像基座是 pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime，Kaggle 自带 GPU 版 torch；
# 用 uv 装项目依赖时保留基座 torch（与 Dockerfile 的 --constraint 策略一致）
!pip install -q uv
!uv pip install --system --no-cache --constraint deploy/torch-constraints.txt .

# 系统依赖（ffmpeg 对 torchaudio/场景切分是必需的）
!apt-get update -qq && apt-get install -y -qq ffmpeg libsndfile1
```

### 2. 单元格 2 —— 校验 torch 未被替换（等价于 Dockerfile 构建守卫）

```python
import torch, torchaudio, torchvision
print(f"torch={torch.__version__} cuda={torch.version.cuda} available={torch.cuda.is_available()}")
assert torch.version.cuda, "基座 GPU torch 被替换，ASR/TTS 会退化为 CPU"
```

### 3. 单元格 3 —— 启动后端并暴露隧道

```python
import os, threading, subprocess, secrets

os.environ["OMNIVOICE_SERVER_MODE"] = "1"            # 无头服务器模式（等价镜像 ENV）
os.environ["OMNIVOICE_BIND_HOST"] = "0.0.0.0"
os.environ["OMNIVOICE_PORT"] = "5023"
os.environ["HF_HOME"] = "/kaggle/working/omnivoice_data/huggingface"  # 模型缓存持久化到 working 目录
os.environ["OMNIVOICE_API_KEY"] = secrets.token_urlsafe(32)           # 管理员 Key，打印后保存
print("OMNIVOICE_API_KEY =", os.environ["OMNIVOICE_API_KEY"])

# 后台启动（入口与镜像 ENTRYPOINT 一致）
def run():
    subprocess.run(["python3", "backend/docker_entrypoint.py"], cwd="/kaggle/working/VoiceStudio")
threading.Thread(target=run, daemon=True).start()

# 用 pyngrok 建立公网隧道（需在 kaggle.com/settings 的 Secrets 中存 NGROK_AUTH_TOKEN）
!pip install -q pyngrok
from pyngrok import ngrok
from kaggle_secrets import UserSecretsClient
ngrok.set_auth_token(UserSecretsClient().get_secret("NGROK_AUTH_TOKEN"))
print("公开访问地址:", ngrok.connect(5023, "http").public_url)
```

### 4. 注意事项

- **持久化**：Kaggle 会话结束容器即销毁，只有 `/kaggle/working` 可在会话间保存（上限 20 GB）。模型缓存 ~4 GB 写入 `/kaggle/working/omnivoice_data/huggingface`，会话结束前可 Save Version 固化。
- **时长**：GPU 会话最长 12 小时，重启后需重新执行上述单元格。
- **安全**：ngrok 公网地址任何人可访问，务必保管 `OMNIVOICE_API_KEY`；不要把 Key 提交到公开 Notebook。
- **镜像变通**：若必须用容器镜像，Kaggle 不支持 dockerd；可在本地 `docker save` 镜像为 tar 上传为 Kaggle Dataset，但 Notebook 内仍无法运行 Docker——因此推荐上述直接安装方案。

---

## 三、常用排障

| 症状 | 处理 |
|------|------|
| 健康检查不通过 | `docker logs omnivoice` 查看；首次启动 `start_period` 已放宽到 120–180 s（建库 + 拉模型元数据） |
| CTranslate2/WhisperX 报 libcudnn_ops_infer.so.8 缺失 | CUDA 镜像已内置 cuDNN 8 兼容垫片（issue #2050）；确认用的是官方镜像而非自行裁剪 |
| `/system/*`、`/api/settings/*` 返回 403 Loopback origin required | 确认 `OMNIVOICE_SERVER_MODE=1` 且已传 `OMNIVOICE_API_KEY`（issue #261） |
| GPU 未被识别 | NVIDIA：确认 Container Toolkit + `--gpus all`；AMD：确认 `/dev/kfd`、`/dev/dri` 透传及 amdgpu 驱动 |
| 详细排障 | <https://github.com/debpalash/VoiceStudio/blob/main/docs/install/troubleshooting.md> |
