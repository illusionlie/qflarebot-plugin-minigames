# 项目协作约定

## 项目身份

- GitHub 仓库：`illusionlie/qflarebot-plugin-minigames`
- npm 包名：`qflarebot-plugin-minigames`
- QFlareBot 插件名：`minigames`
- 当前版本：`0.2.0`
- 运行平台：QFlareBot / Cloudflare Workers / QQ 群聊

修改包名或插件名前，先确认 QFlareBot 的命名约定：仓库和包名使用 `qflarebot-plugin-<name>`，`definePlugin().name` 使用去掉前缀的 `<name>`。

## 开发环境

- SDK 与构建工具来自同目录下或相邻目录的 QFlareBot 源码，不从 npm 安装。
- 本地测试需要 Node.js 22.13 或更高版本，测试替身使用 `node:sqlite`。
- 源码运行在 Workers，`src/` 不得导入 Node 内置模块。
- 插件只允许导入 `@qqbot/sdk`，不得导入 `@qqbot/runtime` 等框架内部包。

## 不可破坏的规则

- 筹码始终使用整数，不得引入浮点金额。
- `chip_ledger` 是不可变账本，禁止直接更新或删除流水来改余额。
- 新增小游戏必须复用 `games` 的群级活跃局约束和 `chips.ts` 的账本语句构造器。
- 筹码开启时，余额不足不得创建可玩牌局；关闭时新局免费，旧局按开局快照结算。
- 局间冷却是全群共享，使用每局开始时的 `blackjack_cooldown_seconds` 快照；新增持久化列时必须提供幂等迁移。
- 所有资金写操作使用 D1 `batch`。不得假设 `changes = 0` 会自动回滚整批。
- 结算流水必须绑定新版本、最终结果、返还金额和实际扣款记录。
- 加倍补偿、超时结算、重复按钮和旧版本回调必须保持幂等。
- 牌局状态以 D1 为准，不得把模块内存当作余额或牌局的唯一真相。
- SQL 表名和索引名使用 `{占位符}`，参数必须绑定。

## 交互约束

- 命令使用 `/21点`、`/21点 状态`、`/签到`、`/筹码`、`/小游戏帮助`。
- 按钮 ID 保持 `bj_hit`、`bj_stand`、`bj_double`，同一键盘内 ID 必须唯一。
- 按钮载荷携带 `gameId/version/action`，服务端必须再次校验群、开局者、按钮 ID 和动作。
- QQ 群聊没有可靠的编辑消息接口，每次操作发送新牌面，不依赖编辑旧消息。
- 牌面显式使用 `markdown.content`，同时提供无 Markdown 标记的 `text` 降级内容。
- QQ Markdown 不支持代码块和表格；对齐使用全角空格，不依赖 ASCII 多空格。
- 用户可见文本使用中文，牌面使用 Unicode 花色。

## 提交前检查

```bash
npm test
npm run typecheck
npm run sync
npm audit --audit-level=moderate
```

- 改了命令、按钮、配置或插件定义后，必须重新生成根目录 `manifest.json`。
- `dist/` 是构建产物且被 Git 忽略，不要手工修改。
- 真机 QQ 按钮、Markdown 权限和 Cloudflare D1 并发不能由本地 mock 代替；未联调的部分要明确说明。
