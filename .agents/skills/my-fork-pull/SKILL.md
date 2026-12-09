---
name: my-fork-pull
description: 将 Paseo 定制主线 next 同步到原仓库正式稳定版，保留定制提交并构建服务端和红米用 ARM64 APK。用于执行上游同步和构建。
---

# 同步 Paseo 上游稳定版

在 Paseo 仓库根目录执行。先读 `AGENTS.fork.md` 和 `docs/fork-changes.md`。

1. **选定基线。** 拉取 `upstream` 和 `origin`。用 `gh release view --repo getpaseo/paseo --json tagName,isDraft,isPrerelease` 查上游最新正式版，也可用 GitHub Releases API。用户指定正式版时查该版本。直接从 `upstream` 获取该标签并解析出提交，避免同名本地标签误指。跟进主线或预发布版须经用户明确同意。
2. **重放定制提交。** 确认工作区干净、没有进行中的 Git 操作，记录 `origin/next` 的提交。若本地仅落后于远端，先快进 `next`，有分叉则先查明远端新增提交并纳入。用 `docs/fork-changes.md` 记录的上游提交核对 `next` 的旧基线和待重放的提交。基线变化时执行 `git rebase --onto <新基线> <旧基线> next`。逐项处理冲突，保留 `CLAUDE.md` 开头的 fork 规则入口。涉及实际体验取舍时，先说明两种行为，等用户决定后继续。
3. **核对并构建。** 检查 `<新基线>..next` 中的定制提交。基线变化时用 `git range-diff` 对照重放前后的提交，核对定制行为并更新 `docs/fork-changes.md` 的版本与提交。依赖有变化时按仓库锁文件更新安装。运行 `npm run build:server`、`npm run typecheck`、`npm run lint` 和受影响的针对性验证。重点核对 Android 按项目显示对话，以及 Codex 一键导入、归档同步、默认权限跟随主机。所有改动就绪后，用 `npm run build:apk` 构建红米用 ARM64 APK，确认本次产出 `artifacts/paseo-dogfood-arm64.apk`。用户同时要求真机安装时，按 fork 规则一次完成构建和安装。构建或验证失败时先排查和重试，验证通过后再推送。
4. **更新远端和服务。** 提交本次同步所需的文档调整。以步骤 2 记录的远端提交为准，用 `git push --force-with-lease=refs/heads/next:<远端旧提交> origin next` 更新远端 `next`。租约被拒时重新拉取并检查新增提交。按 fork 规则更新受影响的本机服务，先确认实际运行的服务和部署入口，再重启并检查恢复。

交付时报告上游标签和提交、定制分支与验证结果、APK 路径，以及受影响服务的状态。
