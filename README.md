# Server Monitor（独立自托管版 + Cloudflare Workers 双模式）

支持直接部署到自己的 Linux VPS（Node.js + 本地 SQLite + 原生 WebSocket，无 Cloudflare Workers / D1 / DO 配额限制），同时保留原有 Cloudflare Workers 部署能力。

---

## 方式一：独立自托管部署（推荐，无 CF 限制）

### 环境要求

- Node.js **22.19 或更新版本**（内建 `node:sqlite`）

### 1. 安装并构建前端

```sh
git clone https://github.com/QiuXiaoye1112/CF-Server-Monitor.git
cd CF-Server-Monitor
npm install
npm run build:standalone
```

### 2. 配置环境变量

可直接在当前目录创建 `.env`（或通过 systemd `Environment=` 传入）：

```env
PORT=3000
HOST=0.0.0.0
DB_PATH=./data/monitor.db
API_USER_NAME=admin
API_SECRET=请改成足够长的随机密钥
```

> 若未手动设置 `API_SECRET`，首次启动会自动生成并保存到 `data/.api_secret`。

### 3. 启动服务

```sh
npm start
```

访问 `http://<你的服务器IP>:3000/admin` 登录后台。生产环境建议前面套一层 Nginx / Caddy 反代并开启 HTTPS + WebSocket 转发。

#### systemd 服务示例

```ini
[Unit]
Description=Server Monitor Standalone
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/CF-Server-Monitor
Environment=PORT=3000
Environment=HOST=127.0.0.1
Environment=DB_PATH=/opt/CF-Server-Monitor/data/monitor.db
Environment=API_USER_NAME=admin
Environment=API_SECRET=你的随机密钥
ExecStart=/usr/bin/node /opt/CF-Server-Monitor/src/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

### 4. Docker 部署

```sh
docker build -t server-monitor .
docker run -d --name server-monitor --restart=unless-stopped \
  -p 3000:3000 \
  -v $(pwd)/data:/app/data \
  -e API_USER_NAME=admin \
  -e API_SECRET=你的随机密钥 \
  server-monitor
```

---

## 添加主机（Agent）

后台添加主机后，复制生成的安装命令到目标服务器执行。脚本和探针发布包来自 [QiuXiaoye1112/cfsm-agent](https://github.com/QiuXiaoye1112/cfsm-agent)。

---

## 方式二：Cloudflare Workers 部署（保留兼容）

1. 安装依赖并登录：`npm ci && npx wrangler login`
2. 在 `wrangler.jsonc` 配置 `account_id`、`name`、`d1_databases`（全新站点先执行 `npx wrangler d1 create server-monitor-db`）
3. 配置 Worker Secret `API_SECRET` 与变量 `API_USER_NAME`
4. 执行 `npm test && npm run deploy`
