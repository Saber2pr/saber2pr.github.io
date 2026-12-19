# Pages 部署后的 Cloudflare 自动清理

本仓库使用 legacy Pages：Wiki Builder 推送 gh-pages 后，由 GitHub 的 `pages build and deployment` 独立工作流部署。GitHub 内置 dynamic Pages 工作流在本次实测中未触发后续 workflow_run，因此后置任务由可信 Wiki Builder 完成事件启动，**只做等待，不立即清理**；通过 API 等待对应 gh-pages SHA 的 Pages 工作流 completed 且 success 后，再进入源站校验。合并到 master 后才生效。

## 顺序与防竞态

1. 构建的 headHtml 注入 wiki-deployment 标记，包含仓库、源提交 SHA、构建 run ID 和 attempt。原有 headHtml 保留。
2. 接到构建成功事件后，校验构建仓库、分支、run ID、attempt；核对 gh-pages HTML 标记确实属于此次构建，再轮询匹配该提交 SHA 的实际 Pages 发布任务。只有 Pages success 才继续，失败或超时均不清理；然后再次验证 Pages run 并读取预期标记。
3. 等待 15 秒，再直连 owner.github.io 的 HTTPS 源站，HTTP Host 保持 saber2pr.top，分别使用本仓库首页路径。没有自定义域名源站证书也不需要关闭 TLS 验证，且不跟随重定向回 Cloudflare。
4. 源站首页连续两次（间隔 5 秒）返回同一预期标记，才调用 Cloudflare API。清理为 purge_everything:true，覆盖整个 saber2pr.top Zone 的文章、feed、资源，不局限于首页。
5. 清理成功要求 HTTP 2xx 且 JSON success 严格为 true；429/5xx/网络错误最多尝试三次。随后使用**不带缓存破坏参数、也不加 no-cache 请求头**的正式首页校验两次新版本，并输出 CF-Cache-Status、Age、CF-Ray。

构建工作流也按站点串行/取消旧构建，避免旧构建晚完成后反向 force-push gh-pages。清理工作流按构建 SHA 分组，同 SHA 的重复任务可以取消，旧 Pages 事件晚到不会取消新版本的清理任务。轮询及每次 Purge 前还会核对 gh-pages 最新 SHA，过期部署跳过，由新 Pages 完成事件接管。源站迟迟未更新时不清理；清理后公网仍是旧版本则任务失败。DYNAMIC/BYPASS 或命中不同边缘节点时不保证出现 MISS→HIT，所以以 HTML 版本为成功标准，缓存头用于诊断。

两个博客共用 Zone，全站清理会同时清除根站和 /zh 的缓存。每个仓库都在自身 Pages 完成并确认自身源站后触发，后发布的一站还会执行自己的清理。不要只保留一个仓库的后置任务。

## Secrets 与手动重试

在本仓库 Actions Secrets 设置 CF_ZONE_ID、CF_API_TOKEN。Token 仅需目标 saber2pr.top Zone 的 Cache Purge 权限，不需要全局 API Key。本次已确认两个仓库都有这些 Secret 名称；未读取或记录 Secret 值。

如果清理失败，在 Actions 的 **Purge Cloudflare after Pages** 里 Run workflow。pages_run_id 可留空（选择最近成功的 Pages run），或填成功的 Pages 工作流数字 ID；不能填 Wiki Builder 的 run。过期 SHA 会跳过；没有版本标记的旧部署会拒绝清理，需要先进行一次带新配置的博客构建。

## 实现和验证

脚本是本次在仓库新增的 Node.js 标准库脚本，无第三方运行时依赖，不额外引入第三方 Action：

- `/Users/muhai/github/saber2pr.github.io/.github/scripts/cloudflare-after-pages.mjs`
- `/Users/muhai/github/saber2pr.github.io/.github/scripts/cloudflare-after-pages.test.mjs`
- `/Users/muhai/github/saber2pr.github.io/.github/scripts/wait-for-pages.mjs`
- `/Users/muhai/github/saber2pr.github.io/.github/scripts/wait-for-pages.test.mjs`

本地验证（Node.js 20+）：

```sh
node --test /Users/muhai/github/saber2pr.github.io/.github/scripts/*.test.mjs
```

22 项测试使用模拟 HTTP，不会实际清理缓存。PR 检查只运行测试，不传入 Cloudflare Secrets。带 Secrets 的后置任务只 checkout 默认分支脚本，不执行 gh-pages 或构建产物中的代码。

两个博客仓库的脚本与测试保持一致，cloudflare-cache.yml 仅 SITE_URL 不同，修改时需同步。
