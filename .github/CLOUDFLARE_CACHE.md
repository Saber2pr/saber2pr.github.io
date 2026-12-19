# Cloudflare 自动清缓存

本仓库使用 wiki-builder 内置的可选清缓存能力，在 `.github/workflows/main.yml` 中开启：

```yaml
permissions:
  contents: write
  actions: read

# build job 的 wiki-builder with 配置
cloudflarePurge: true
cloudflareZoneId: ${{ secrets.CF_ZONE_ID }}
cloudflareApiToken: ${{ secrets.CF_API_TOKEN }}
```

沿用现有 cname、basename。CF_ZONE_ID、CF_API_TOKEN 保留在仓库 Actions Secrets，Token 仅需目标 Zone 的 Cache Purge 权限。github_token 默认 github.token；构建 job 已预留 40 分钟超时。

builder 会自动写入版本标记，推送 gh-pages 后等待对应提交的实际 Pages 发布成功，再直连 GitHub Pages 源站连续两次确认新版本，之后清理整个 Zone，最后对正式公网首页连续两次验证版本。不会在仅构建完成或上传产物时提前清理。旧部署被新提交替代时跳过；Pages 失败、源站未更新或公网校验失败会使构建任务失败。

两个博客共享 Zone，全站清理会影响根站及 /zh；两站各自构建都保留开启。缓存头用于诊断，以 HTML 版本判断成功，不强制要求 MISS→HIT。

独立清理工作流及重复脚本/测试已移除，回归测试由 wiki-builder CI 维护。失败时重新运行本仓库的 Wiki Builder workflow。

实现、完整参数与测试见 [wiki-builder 文档](https://github.com/Saber2pr/wiki-builder/blob/master/docs/cloudflare-cache.md)。
