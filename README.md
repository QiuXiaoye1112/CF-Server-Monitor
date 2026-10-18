# CF-Server-Monitor 搭建

## 1. 准备

- Cloudflare 账户，开启 Workers 和 D1。
- Node.js 22.19 或更新版本。

```sh
git clone https://github.com/QiuXiaoye1112/CF-Server-Monitor.git
cd CF-Server-Monitor
npm ci
npx wrangler login
```

## 2. 配置 Worker 和数据库

继续使用当前站点时，直接使用仓库中的 `wrangler.jsonc`，它已指向现有 `monitor` Worker 和 D1 数据库，部署会保留在线环境变量及密码。

搭建全新站点时先创建 D1：

```sh
npx wrangler d1 create server-monitor-db
```

将 `wrangler.jsonc` 中的 `account_id`、`name`、`d1_databases` 替换为你的账户、Worker 名称和数据库信息。后台首次访问时会自动初始化表结构。

## 3. 部署面板

```sh
npm test
npm run deploy
```

新站点需要在 Cloudflare Worker 的设置中添加 Secret `API_SECRET`（设置一个足够长的随机值），并设置变量 `API_USER_NAME`。已有站点沿用现有配置。

部署后访问 Worker 地址的 `/admin`，根据页面提示登录和完成设置。自定义域名可在 Cloudflare Worker 的 **Settings → Domains & Routes → Add → Custom domain** 绑定。

## 4. 添加主机

后台添加主机，复制生成的安装命令，在目标服务器执行。脚本和探针发布包均来自 [QiuXiaoye1112/cfsm-agent](https://github.com/QiuXiaoye1112/cfsm-agent)。安装完成后回到面板查看在线状态。

## GitHub Actions 部署

在仓库 **Settings → Secrets and variables → Actions** 添加：

- `CF_API_TOKEN`：有权限部署 Worker 并访问 D1 绑定的 Cloudflare API Token。
- `CF_ACCOUNT_ID`：你的 Cloudflare 账户 ID。

进入 **Actions → Deploy monitor → Run workflow** 手动部署。部署前确认 `wrangler.jsonc` 中的账户、Worker 和数据库绑定正确。
