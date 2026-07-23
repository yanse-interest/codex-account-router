# Codex Account Router

<p align="center">
  <img src="resources/AppIcon.png" width="112" alt="Codex Account Router 图标">
</p>

**一个放在 macOS 菜单栏里的双账号额度助手：随时查看两个 ChatGPT/Codex 账号还剩多少额度，快用完时提醒你，并在确认后安全换到另一个账号。**

## 它能做什么

- **一眼看额度：**菜单栏直接显示当前账号的 5 小时和周额度，展开后可同时查看两个账号。
- **快用完时提醒：**当前账号从 2% 以上降到 2% 或以下时，macOS 会主动告诉你哪个账号不足、哪个账号可以接力。
- **你决定要不要换：**忽略、稍后或取消都不会切换；只有确认“安全切换”才会执行。
- **切换后自动回来：**正常退出 ChatGPT，安全更换账号，再自动重新打开；不会强杀 ChatGPT。
- **可选自动接力：**只有你主动开启后，才会在 ChatGPT 已关闭且所有安全检查通过时自动选择额度更充足的账号。

两个账号在额度路由中地位相同；指定“报告账号”只用于固定报告来源，不代表主账号。当前源码版本为 `0.7.2`，公开仓库不包含真实账号、认证内容、额度记录或个人运行日志。

## 安全模型

- auth 文件始终作为不透明字节处理，不解析、不打印、不哈希。
- auth IO 使用 FD-based `O_NOFOLLOW`，验证 owner、mode、普通文件、硬链接和父目录。
- 切换使用持久 journal、同目录 stage/rollback、文件及目录 `fsync`，启动时恢复未完成事务。
- switch、adopt、bind、login 和配置 mutation 使用跨进程持 FD 排他锁。
- 用户发起的切换、接管、绑定与登录会有界等待短暂 operation lock；不会删除或绕过互斥锁。
- 安全切换在重开前等待 ChatGPT 稳定退出，并确认新进程已启动；若 LaunchServices 吞掉首次请求，会有界重试后明确失败。
- 同一 `CODEX_HOME` 的 App Server 会话串行，子进程使用独立进程组并进行有界清理。
- 菜单、daemon 与人工切换撞上同一账号的短暂 App Server 会话时会有界等待，不再因刷新竞争误报账号离线或让切换随机失败。
- 额度接口返回安全的授权、限流、网络或忙碌类别；账号授权失效时菜单明确显示“需重新登录”，不再笼统误报探测失败。
- compatibility 同时锁定 router build、ChatGPT App 版本和 Codex CLI 版本；批准前要求当前 build 的双向 smoke。
- 官方 ChatGPT 更新导致 App、内置 Codex 或两者版本变化时，只要 router build 仍匹配旧批准，菜单就会显示“检测到官方更新，待验证”。用户确认后，路由器请求 App 正常退出，校验 Bundle ID、Team ID 与 deep/strict 签名，完成双向往返 smoke 并回到原账号后续签批准；无法正常退出或身份不匹配时 fail closed。
- 新 build 迁移会清除旧批准、旧 smoke，并强制 `autoSwitchWhenSafe=false`。
- v0.7 安装时只为明确列入白名单的 v0.6 直升保留上一组 App/Codex/router 批准值作为一次性续批来源；该旧批准不会让新 build 进入 approved，旧 smoke 仍删除，必须由 v0.7 完成新的签名校验和双向 smoke 后才能恢复批准。
- 安装器会先卸载旧的 `com.shiba.codex-account-router` LaunchAgent；新 daemon 成功加载后将旧 plist 移入 runtime 回滚目录，避免旧、新标签在登录后同时启动。新 daemon 加载失败时会恢复旧 LaunchAgent。
- 路由状态转换与通知排队、送达、操作事件以槽位编号写入最多 200 条的本机脱敏账本；不写邮箱、token、auth、cookie 或配置标签。
- 可用 `routerctl events --json` 只读查看该账本，事后确认阈值提醒是否排队、送达或进入安全切换入口。

详细边界见 [docs/security-model.md](docs/security-model.md)，菜单/通知验收步骤见 [docs/macos-validation.md](docs/macos-validation.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 运行时目录

默认使用：

- `~/Library/Application Support/CodexAccountRouter/`
- `~/.codex-accounts/account-1/`
- `~/.codex-accounts/account-2/`

这些目录、auth、日志、state、smoke 和 transaction 文件不得进入 Git。

## 构建与测试

要求 Node.js 20+ 和 macOS Command Line Tools：

```bash
npm ci
npm test
npm run check
./scripts/build-menu-app.sh
```

菜单栏使用 Objective-C/AppKit，不依赖第三方 UI 框架。构建脚本会创建干净 app bundle，并执行 ad-hoc `codesign --verify --deep --strict`。

应用图标母图和经过验证的 macOS 图标分别保存在 `resources/AppIcon.png` 与 `resources/AppIcon.icns`；构建时将 `.icns` 写入 bundle，后续版本默认沿用该图标。

源码验收或测试版菜单验证前，必须先正常退出已安装的旧版菜单 App，并确认旧进程及 `menu.lock` 已释放；不得让两个版本同时争用菜单栏或运行时状态。普通源码测试与构建不会启动菜单 App。

## 配置

首次安装会从 `resources/config.example.json` 初始化配置。示例使用通用的 `~/Documents/Codex Memory` 作为 automation cwd；请在本地运行时配置中替换为自己的目录。

源码默认值也可通过环境变量覆盖：

- `CAR_MEMORY_ROOT`：automation 默认 cwd。
- `CAR_ROUTERCTL_PATH`：菜单开发构建使用的 `routerctl.mjs` 路径；正式 bundle 不需要。
- `CAR_RUNTIME_DIR`：运行时状态目录。

不要在配置中填写邮箱、token、cookie 或真实账号 ID。

## 安装与激活

```bash
./scripts/install-user.sh
```

安装脚本使用干净 staging 和整体替换。新的 source build 安装后仍保持 auto off，必须依次完成：

1. `routerctl login account-1` 与 `routerctl login account-2`
2. `routerctl bind-current ACCOUNT`
3. `routerctl accounts verify`
4. `routerctl refresh`
5. 对两个方向分别执行显式 `--smoke-test`
6. 人工核对身份边界后执行 `routerctl compatibility approve`
7. 单独作出投产决定后才执行 `routerctl auto on`

普通菜单切换不记录 smoke，未批准版本会拒绝普通切换。

后续若官方更新改变了 ChatGPT App、内置 Codex 或两者版本，从菜单选择“验证更新并继续使用”，或执行：

```bash
routerctl compatibility renew --quit-app --reopen
```

续批要求 router build 仍匹配旧批准，并验证当前 App 的 Bundle ID、官方 Team ID 与 deep/strict 代码签名；它会正常退出 App、双向切换并返回原账号，成功后重新打开 App，且自动路由仍保持关闭。router build、Bundle ID 或签名身份变化时继续 fail closed。

## Automation audit

`routerctl automation audit --json` 只审计配置的 Codex automations 目录直接子目录中的 `automation.toml`。它不保证系统全局 scheduler 唯一，也不会创建、触发、暂停或迁移任务。

示例配置包含日报、周报与月报的固定策略，使用前应按自己的 automation 名称、cwd 和来源边界进行本地配置。固定报告来源策略必须 fail closed，不得因执行账号变化而切换内容来源账号。

## 隐私

公开仓库只保存源码、测试、通用示例和抽象安全文档。以下内容必须保留在仓库外：

- auth、token、cookie、邮箱、真实账号 ID 或 auth 哈希
- 本机绝对路径、浏览器 profile、仓库访问权限或账号连接详情
- 实时额度、切换时间线、生产日志和 compatibility/smoke 运行证据
- 私人 workflow 的 progress log、handoff 或 Memory 内容

## License

本项目采用 [MIT License](LICENSE)。

## 官方参考

- [Codex App Server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- [Using Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-chatgpt)

本项目是社区工具，与 OpenAI 无隶属或背书关系。
