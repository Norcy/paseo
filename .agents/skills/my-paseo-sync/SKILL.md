---
name: my-paseo-sync
description: 将 Paseo 定制主线 next 同步到上游正式稳定版，保留定制提交，构建服务端和 Android APK，检测到红米真机时自动安装，并更新受影响的本机服务。
---

# 同步 Paseo 上游稳定版

在 Paseo 仓库根目录执行。先读 `AGENTS.fork.md` 和 `docs/fork-changes.md`。

1. **选定基线。** 拉取 `upstream` 和 `origin`。用 `gh release view --repo getpaseo/paseo --json tagName,isDraft,isPrerelease` 查上游最新正式版，也可用 GitHub Releases API。用户指定正式版时查该版本。直接从 `upstream` 获取该标签并解析出提交，避免同名本地标签误指。跟进主线或预发布版须经用户明确同意。
2. **重放定制提交。** 确认工作区干净、没有进行中的 Git 操作，记录 `origin/next` 的提交。若本地仅落后于远端，先快进 `next`，有分叉则先查明远端新增提交并纳入。用 `docs/fork-changes.md` 记录的上游提交核对 `next` 的旧基线和待重放的提交。基线变化时执行 `git rebase --onto <新基线> <旧基线> next`。逐项处理冲突，保留 `CLAUDE.md` 开头的 fork 规则入口。涉及实际体验取舍时，先说明两种行为，等用户决定后继续。
3. **核对并构建服务端。** 检查 `<新基线>..next` 中的定制提交。基线变化时用 `git range-diff` 对照重放前后的提交，核对定制行为并更新 `docs/fork-changes.md` 的版本与提交。依赖有变化时按仓库锁文件更新安装。运行 `npm run build:server`、`npm run typecheck`、`npm run lint` 和受影响的针对性验证。重点核对 Android 按项目显示对话，以及 Codex 一键导入、归档同步、默认权限跟随主机。
4. **构建并安装 Android。** 所有改动就绪后，用 `adb devices -l` 找到状态为 `device` 的红米真机，再按 fork 规则构建一次。只有一台设备且是 USB 红米时，用 `npm run install:apk` 一次完成构建与覆盖安装。无线连接或同时连了多台设备时，用 `npm run build:apk` 构建，再用 `adb -s <红米序列号> install -r artifacts/paseo-dogfood-arm64.apk` 安装到已确认的红米。没有可用红米时只构建。确认本次产出 APK，安装成功后核对手机上的版本。
5. **更新远端和服务。** 提交同步改动。构建与验证通过后，以步骤 2 记录的远端提交为准，用 `git push --force-with-lease=refs/heads/next:<远端旧提交> origin next` 更新远端 `next`。租约被拒时重新拉取并检查新增提交。按 fork 规则更新受影响的本机服务，包括 6767 主 Paseo daemon。确认部署入口后直接更新和重启，无需再次征求用户确认，随后核对版本和健康状态。

交付时先写「这次升级对你的影响」。对照升级前后的版本，结合 `CHANGELOG.md` 和本次定制差异，列出用户实际会遇到的变化。每条说清在什么场景下会感受到什么，有需要用户操作的地方就一起说明。优先关注 Android、Codex 对话和远程连接体验。没有可感知的变化时直接说明。

随后报告上游基线、定制分支、验证结果、APK 路径、真机安装结果和服务状态。
