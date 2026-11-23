# Server Monitor（独立自托管版 + Cloudflare Workers 双模式）

基于 [CF-Server-Monitor](https://github.com/QiuXiaoye1112/CF-Server-Monitor) 维护的多服务器监控面板，**同一套代码同时支持两种部署模式**：

1. **VPS 独立自托管模式**：Node.js 22+ 内建 SQLite（`node:sqlite` WAL 模式）+ 原生 WebSocket（`ws`）+ Node SMTP，无 Cloudflare Workers / D1 / Durable Objects 额度限制。
2. **Cloudflare Workers 模式**：保留完整的 Cloudflare Workers + D1 + Durable Objects (`MetricsBroadcaster`) 部署能力，支持一键 `wrangler deploy` 或 GitHub Actions 手动部署。

配套探针仓库：[QiuXiaoye1112/cfsm-agent](https://github.com/QiuXiaoye1112/cfsm-agent)

---

## 核心特性与丢包精度说明

- **实时监控 + 历史归档**：实时状态走 WebSocket 内存广播（2 秒级刷新），历史数据按机器分区主键写入 SQLite / D1（默认每 60 秒 1 行）。
- **高精度 Ping 与丢包测量**（配合 `cfsm-agent >= v1.0.21`）：
  - **10 秒全并发探测**：电信/联通/移动/BGP 及 4 个自定义节点并发探测，1 分钟窗口固定 6 个样本，启动即探测，不互相阻塞。
  - **3 秒超时 + TCP 重传假延迟拦截**：单次探测延迟 `> 1000ms` 时立即复测，若 TCP 模式复测回落超过 `800ms`（典型的首包 SYN 丢失触发 Linux 1 秒 RTO 重传）直接判定为丢包，不再误报为 `0%` 丢包。
  - **小数精度保留与分桶均值聚合**：探针端按 `float64` 两位小数上报（如 `16.67%`、`33.33%`），数据库 `loss_*` 列为 `REAL` 类型，历史时间桶（2h 卡片 / 6h / 24h / 7d 等）采用桶内全量 `ROUND(AVG(...), 1)` 计算，不漏算桶内任意分钟的丢包。
- **支持 `tcp` / `icmp` 双探测模式**：默认 `tcp`，可在后台节点配置或探针参数中切换为 `icmp`。

---

## 方式一：VPS 独立自托管部署（无 CF 配额限制）

### 环境要求

- **Node.js `>= 22.19.0`**（使用内建 `node:sqlite`，无需编译任何 C++ 原生依赖）
- 若使用 Docker 部署，可直接使用仓库内的 `Dockerfile`（基于 `node:22-alpine`），宿主机无需安装 Node.js。

---

### A. 源码 + systemd 部署

#### 1. 拉取代码并构建前端

```sh
git clone https://github.com/QiuXiaoye1112/CF-Server-Monitor.git /opt/CF-Server-Monitor
cd /opt/CF-Server-Monitor
npm ci
npm run build:standalone
```

#### 2. 配置环境变量（`.env` 或 systemd `Environment`）

在 `/opt/CF-Server-Monitor/.env` 中写入配置（如使用 systemd 也可直接写在 `Environment=` 里）：

```env
PORT=3000
HOST=127.0.0.1
DB_PATH=/opt/CF-Server-Monitor/data/monitor.db
API_USER_NAME=admin
API_SECRET=请改成足够长的随机密钥
```

**完整环境变量一览：**

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址（前面挂本机 Nginx/Caddy 时建议设为 `127.0.0.1`） |
| `DB_PATH` | `./data/monitor.db` | 本地 SQLite 数据库路径（自动启用 WAL 模式，会同目录生成 `-wal`/`-shm` 文件） |
| `DIST_DIR` | `./dist` | 前端构建产物目录 |
| `API_USER_NAME` | `admin` | 后台登录用户名 |
| `API_SECRET` | 自动生成 | 后台初始密码与 Agent 默认鉴权密钥；未设置时首次启动会自动生成并保存到 `<DB_PATH所在目录>/.api_secret` |
| `CORS_ALLOWED_ORIGINS` | 空 | 允许跨域的 Origin 白名单，多个用英文逗号分隔 |
| `API_BASE` | 空 | 前后端分离部署时的外部 API 根地址 |
| `TURNSTILE_SECRET_KEY` | 空 | 可选，Cloudflare Turnstile 人机验证密钥 |
| `DEBUG` | 空 | 设为 `1` 开启详细调试日志 |

> **如何找回自动生成的密码**：如果未手动指定 `API_SECRET`，启动日志会打印一次 `API_SECRET=...`，也可以随时执行 `cat data/.api_secret` 查看。

#### 3. 试启动或配置 systemd 常驻服务

前台试启动：

```sh
npm start
```

创建 systemd 服务 `/etc/systemd/system/server-monitor.service`：

```ini
[Unit]
Description=Server Monitor Standalone
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/CF-Server-Monitor
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=HOST=127.0.0.1
Environment=DB_PATH=/opt/CF-Server-Monitor/data/monitor.db
Environment=API_USER_NAME=admin
Environment=API_SECRET=请改成足够长的随机密钥
ExecStart=/usr/bin/node /opt/CF-Server-Monitor/src/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

启用并启动服务：

```sh
systemctl daemon-reload
systemctl enable --now server-monitor
systemctl status server-monitor
journalctl -u server-monitor -f
```

---

### B. Docker 部署

```sh
git clone https://github.com/QiuXiaoye1112/CF-Server-Monitor.git
cd CF-Server-Monitor

docker build -t server-monitor .
docker run -d --name server-monitor --restart=unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v $(pwd)/data:/app/data \
  -e API_USER_NAME=admin \
  -e API_SECRET="请改成足够长的随机密钥" \
  server-monitor
```

> 如需直接对外暴露端口（不套反代），将 `-p 127.0.0.1:3000:3000` 改为 `-p 3000:3000`。若未传 `API_SECRET`，可执行 `cat ./data/.api_secret` 查看自动生成的密码。

---

### C. 配置 HTTPS 反向代理（生产环境必看）

独立版前面建议挂 Nginx 或 Caddy 提供 HTTPS。**必须正确转发 WebSocket 协议头和 `X-Forwarded-Proto`**，否则：
- 浏览器和探针的 WebSocket（`/api/ws`、`/update`）将无法建立长连接；
- 后台生成的探针安装命令会误判为 `http://` 而非 `https://`。

#### Caddy 示例（最简，自动申请 HTTPS 并原生支持 WebSocket 与代理头）

```caddyfile
monitor.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

#### Nginx 示例

```nginx
server {
    listen 80;
    server_name monitor.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name monitor.example.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        # 必须：支持前端 /api/ws 与探针 /update WebSocket 长连接
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        # 必须：让服务端识别真实 HTTPS 域名与客户端 IP
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 防止长连接被 Nginx 60s 默认超时断开
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

访问 `https://monitor.example.com/admin` 登录后台完成初始化。

---

### D. 独立版更新与数据备份

#### 备份 SQLite 数据

SQLite 运行在 WAL 模式下，建议停服后备份，或同时打包整个 `data/` 目录（包含 `monitor.db`、`monitor.db-wal`、`monitor.db-shm` 及 `.api_secret`）：

```sh
systemctl stop server-monitor
tar -czf /root/monitor-backup-$(date +%F).tar.gz -C /opt/CF-Server-Monitor data
systemctl start server-monitor
```

#### 更新源码版（systemd）

```sh
cd /opt/CF-Server-Monitor
git pull origin main
npm ci
npm run build:standalone
systemctl restart server-monitor
```

#### 更新 Docker 版

```sh
cd /path/to/CF-Server-Monitor
git pull origin main
docker build -t server-monitor .
docker stop server-monitor && docker rm server-monitor
docker run -d --name server-monitor --restart=unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v $(pwd)/data:/app/data \
  -e API_USER_NAME=admin \
  -e API_SECRET="你原来的密钥" \
  server-monitor
```

---

## 方式二：Cloudflare Workers 部署（保留兼容）

### 1. 环境准备

- Cloudflare 账户（已开通 Workers 和 D1）。
- 本地 Node.js `>= 22.19.0`。

```sh
git clone https://github.com/QiuXiaoye1112/CF-Server-Monitor.git
cd CF-Server-Monitor
npm ci
npx wrangler login
```

### 2. 配置 `wrangler.jsonc`

- 继续部署到现有 `monitor` Worker 时，直接使用仓库中的 `wrangler.jsonc`（已配置 `keep_vars: true`，部署会保留线上环境变量及密码）。
- 全新站点需先创建 D1 数据库，并将 `account_id`、`name`、`d1_databases` 替换为你的信息：

```sh
npx wrangler d1 create server-monitor-db
```

首次部署需在 Worker 环境变量/Secrets 中设置 `API_SECRET`（以及可选的 `API_USER_NAME`）：

```sh
npx wrangler secret put API_SECRET
```

### 3. 本地测试与部署

```sh
npm run test:all
npm run deploy
```

部署后访问 `https://<你的域名>/admin` 登录后台。自定义域名可在 Cloudflare Worker 的 **Settings → Domains & Routes → Add → Custom domain** 绑定。

### 4. GitHub Actions 手动部署

在仓库 **Settings → Secrets and variables → Actions** 配置：

- `CF_API_TOKEN`：拥有 Workers 编辑与 D1 权限的 Cloudflare API Token
- `CF_ACCOUNT_ID`：对应的 Cloudflare Account ID

之后在 **Actions → Deploy monitor → Run workflow** 选择 `main` 分支手动触发部署。

---

## 添加被控主机（Agent）

1. 登录面板后台 `/admin` 添加主机，按需配置：
   - **Ping 模式**：默认 `tcp`（已支持 TCP SYN 重传判丢包）；若需纯 ICMP Echo 丢包测试，可改为 `icmp`（Linux systemd 默认具备权限；Docker 探针需追加 `--cap-add=NET_RAW`）。
   - **自动更新**：建议勾选自动更新（生成 `-auto_update=1`），探针会在启动时及每 6 小时自动检查 [QiuXiaoye1112/cfsm-agent](https://github.com/QiuXiaoye1112/cfsm-agent) 的新 Release，校验 SHA-256 后自动升级并保留全部配置与流量数据。
2. 复制后台生成的完整安装命令，在目标服务器执行即可。

---

## 常见注意事项

- **独立版通知渠道**：Telegram、Webhook 告警与 Workers 版完全一致；独立版邮件通知会自动回退使用内建 Node SMTP 客户端（`src/standalone/nodeSmtp.js`），建议配好 SMTP 后在后台点击一次“测试通知”确认可达。
- **独立版中的 Cloudflare 用量查询**：后台“Cloudflare 设置”仅用于查询 Cloudflare D1/Workers 账单用量，独立自托管模式下留空即可，不影响任何监控功能。
- **本机全套验证命令**：
  ```sh
  npm run build:standalone
  npm run test:all
  ```
