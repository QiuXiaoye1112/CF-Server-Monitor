# CF-Server-Monitor · 个人维护版

基于 [huilang-me/CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor)，由 QiuXiaoye1112 独立维护。保留上游 Git 历史及 MIT 许可证。

## 当前版本

整理自 2026-10-18 当前线上生效的源码：

- 仪表盘顶部、条形卡片和环形卡片统一按本期流量统计。
- 移除主题商店、捐赠入口及专用接口，移除版本和署名页脚。
- 安装与卸载命令统一使用 Go 探针、直连 GitHub，移除版本类型与代理选择。
- 保留通用自定义主题配置。

此前未部署的 Xray 流量集成草稿不在本版本内。

## 开发

使用 Node.js 22 或更高版本。

```sh
npm ci
npm test
npm run dev:frontend
```

Worker 本地调试用 `npm run dev`，整体构建用 `npm run build:frontend`。

## 部署

`wrangler.jsonc` 指向现有 Worker `monitor` 和现有 D1 数据库，保留在线环境变量。密码和 API_SECRET 存储在 Cloudflare，不提交到仓库。

```sh
npx wrangler login
npm run deploy
```

GitHub Actions 每次推送运行检查。手动部署前，在 **Settings → Secrets and variables → Actions** 添加：

- `CF_API_TOKEN`：有权限部署该 Worker 并访问其 D1 绑定的 Cloudflare API Token。
- `CF_ACCOUNT_ID`：`f9b23a09fbc4a0668e018bc62c0148f9`。

然后进入 **Actions → Deploy monitor → Run workflow**，更新现有线上 Worker。仓库不自动同步上游，也不自动发布。新建独立站点前先修改 Worker 名称、账户和数据库绑定，并配置自己的 API_SECRET。

## 探针与文档

Go 探针是独立上游项目 [huilang-me/cfsm-agent](https://github.com/huilang-me/cfsm-agent)，本次没有迁移它，安装命令仍从它下载。

- [上游使用说明](README-upstream.md)
- [API 文档](API.md)
- [许可证](LICENSE)

上游说明包含原版功能，存在差异时以本文件及源码为准。
