# Startup plugin updater

## 简介

「启动时自动更新插件」让 DeepSeek Harness 的第三方插件自动保持最新。每次启动约 15 秒后，它在后台检查已安装的第三方 npm 插件，并选择兼容当前版本的最新正式版（优先 `latest` 标签）逐个升级；不阻塞聊天，每次启动只运行一次，也不会随每条消息重复检查。

为降低风险，它不更新自己，跳过内置/官方、本地、Git 及仅有预发布版的插件；安装失败由宿主自动回滚，并且不会自动批准新的构建脚本。新版本在重启 DeepSeek Harness 后生效，运行结果写入宿主日志（前缀 `[auto-plugin-updater]`）和插件目录下的 `last-run.json`。在「插件」页面搜索「启动时自动更新插件」即可查看状态或停用。

## 行为

- 通过宿主 `pluginManager` 读取已安装的 bundle，逐个查询 registry 的新版本并顺序升级，不并行改动 profile。
- 只选择声明了 DSH bundle、兼容当前 DSH、未被弃用、未处于预发布状态（除非自己打了 `latest` 标签）的版本；有 `latest` 标签时优先选择它。
- 更新失败、被取消或装完后磁盘版本不符时记录失败并继续处理下一个插件；`pluginManager` 负责校验目标包并在安装失败时恢复旧版。
- 不自动批准新版本新增的构建脚本。需要批准时本次更新失败并恢复旧版，可在「插件」页面手动更新并处理批准。
- 最终状态为 `restart-required` 时视为已升级到新版本，但新代码要重启 DeepSeek Harness 后才生效。
- 只处理 registry 来源的第三方插件。内置/官方、本地路径/link、tarball、Git（需要人工提供新的 commit）及未安装条目会跳过。
- 更新器不会升级自己。

## 日志

运行结果通过宿主日志输出，前缀为 `[auto-plugin-updater]`。每轮结束会给出 `checked / updated / up to date / skipped / failed` 统计，失败项包含错误码与诊断摘要。

同一份本轮结果也会写入插件包目录的 `last-run.json`（包含开始/结束时间、统计和各插件的失败摘要）。若包目录只读，报告写入会被跳过，不影响更新。

## 关闭

在「插件」页面关闭 **启动时自动更新插件 / Startup plugin updater** 即可；无需修改 profile 文件。关闭后不会在下次启动时运行。

## Limitations

Only registry-installed third-party bundles are upgraded automatically. Automatic rollback and compatibility checks are provided by DSH's plugin manager; the updater does not approve new build scripts or restart the application.

## License

[MIT](./LICENSE) © ClearBallad (SerenaNoir)
