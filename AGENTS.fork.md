# Fork 专用规则

这是本仓库的最高项目规则。与其他仓库文档冲突时，以本文件为准。

## 分支维护

- `next` 是定制版主线。日常改动默认在 `next` 上完成，验证通过后自动提交并直接推送到 `origin/next`，无需另开分支或创建 PR。用户指定其他流程时按其要求执行。`origin/main` 保留已同步的版本，不重写历史。
- 同步以上游已正式发布的稳定版标签为基线。跟进 `upstream/main` 或预发布版须经用户明确同意。
- 先拉取 `upstream` 和 `origin`，确认工作区干净、远端 `next` 的提交已纳入本地。确认当前 `next` 基于的上游提交和目标稳定版提交，再执行 `git rebase --onto <新基线> <旧基线> next`，只重放定制提交。用 `git log <新基线>..next` 确认定制提交都接在新基线之后。
- 逐项解决冲突并验证定制功能。遇到有实际体验取舍的冲突，先说明两种行为再决定。更新 [定制体验文档](docs/fork-changes.md) 开头记录的对照版本和提交。验证通过后，用 `git push --force-with-lease origin next` 更新远端，拒绝时先检查远端的新提交。

## 验证

本规则覆盖根目录和子项目中每次修改后运行检查的要求。每批代码完成后统一运行一次 `npm run typecheck` 和 `npm run lint`。仅修改文档或规则时，核对内容、链接和差异即可。

## 服务更新

用户已长期授权自动更新和重启服务，包括 6767 端口的主 Paseo daemon，无需再次确认。服务修改完成并通过构建、验证后，自动更新并重启对应服务，检查恢复可用后再交付。

## Android 构建

- 日常 APK 只给用户的红米手机使用，默认只构建 `arm64-v8a`，不编译其他架构。
- 使用 `npm run build:apk`（`build:apk:arm64` 是同用途入口），产物为 `artifacts/paseo-dogfood-arm64.apk`，保留诊断功能，不自动启动或安装到设备。
- 用户说“编译”“打包”时，必须走上述优化构建入口；说“安装到真机”时，单台 USB 真机使用 `npm run install:apk`，它先走同一优化构建，再覆盖安装并保留数据。多台设备或无线连接时，走上述构建入口后用 `adb -s <设备序列号> install -r artifacts/paseo-dogfood-arm64.apk` 指定目标。
- 不得改走 `android:production`、`expo run:android` 或清理式 prebuild；只有用户明确要求开发版、通用包，或已确认原生配置无法增量同步时才例外，并说明原因。
- 只有用户明确要求通用 APK 时，才使用 `npm run build:apk:universal`。
- 完成全部修改后再构建；需要安装时，最后统一构建并安装一次。

## 定制功能文档

本项目的定制 Change log 是 [docs/fork-changes.md](docs/fork-changes.md)。以后新增、修改或移除自定义功能时，必须随代码同步更新这份文档，从用户视角说明当前行为、与上游的差异及适用平台。更新已有条目，删除失效内容，不只追加流水记录；代码与文档一起完成验证和提交。
