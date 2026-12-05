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
- 筹码开启时，余额不足不得创建可玩牌局；关闭时新局不扣款、不写流水且奖金仅展示，旧局按开局快照结算。
- 刮刮卡固定成本由 `scratchcard_cost` 配置，默认 10；每格独立中奖：1% +30、3% +10、10% +5，其余为不中奖符号。
- 刮刮卡中奖当场入账，9 格刮完即结束；`scratchcard_timeout_seconds` 控制无操作超时，默认 300 秒，超时自动刮完并静默结算，不主动发消息。
- 局间冷却按玩法独立：21 点使用 `blackjack_cooldown_seconds`，刮刮卡使用 `scratchcard_cooldown_seconds`，猜拳使用 `rps_cooldown_seconds`，默认均为 10 秒；全群活跃局仍共享，各局使用开始时的对应冷却快照。新增持久化列时必须提供幂等迁移。
- 猜拳固定赌注由 `rps_cost` 配置，默认 10；人机按无限筹码庄家结算，胜返 20、平返 10、负不返；PK 胜家收 20、平局各收 10。`rps_timeout_seconds` 默认 120 秒，超时全额退还所有已扣玩家。
- 所有资金写操作使用 D1 `batch`。不得假设 `changes = 0` 会自动回滚整批。
- 结算流水必须绑定新版本、最终结果、返还金额和实际扣款记录；刮刮卡每格奖金使用唯一 `ref = scratch:payout:<gameId>:<newVersion>`，状态与流水同 batch，超时合并剩余奖金。
- 猜拳 PK 加入者的扣款引用随机生成并保存在 `state_json`；双方出拳使用稳定载荷、CAS 与有限重试，结算和超时退款绑定每位玩家的实际扣款引用。
- 加倍补偿、超时结算、重复按钮和旧版本回调必须保持幂等；刮刮卡按格幂等并重试并发，猜拳按玩家出拳幂等并处理同时出拳。
- 牌局状态以 D1 为准，不得把模块内存当作余额或牌局的唯一真相。
- SQL 表名和索引名使用 `{占位符}`，参数必须绑定。

## 交互约束

- 命令使用 `/21点`、`/21点 状态`、`/刮刮卡`、`/刮刮卡 状态`、`/猜拳`、`/猜拳 pk`、`/猜拳 状态`、`/签到`、`/筹码`、`/小游戏帮助`；刮刮卡别名为 `/scratchcard`，猜拳别名为 `/rps`。
- 21 点按钮 ID 保持 `bj_hit`、`bj_stand`、`bj_double`；刮刮卡使用 9 个唯一按钮 ID `sc_cell_0` 至 `sc_cell_8`；猜拳使用 `rps_join`、`rps_rock`、`rps_paper`、`rps_scissors` 和 PK 的 `rps_p1_*`、`rps_p2_*`。
- 21 点按钮载荷携带 `gameId/version/action`；刮刮卡新载荷格式为 `sc:<gameId>:<cellIndex>`，兼容旧四段但忽略版本；猜拳载荷为 `rps:<gameId>:join` 或 `rps:<gameId>:<slot>:<choice>`。服务端必须再次校验群、实际参与者、按钮类型和动作或格子。
- 21 点每次有效操作发送新牌面消息，不依赖编辑旧消息。刮刮卡开局只发一条 9 按钮消息，前 8 格静默，第 9 格发送结算消息；猜拳加入后发送上下双人选择区消息，第一人出拳静默，第二人出拳发送结算消息；重复或旧按钮静默。
- 刮刮卡按钮 `label='？'`，`visited_label` 预设为符号或 `+N`，不设置 `group_id`；`visited_label` 随初始键盘下发，只用于视觉隐藏，不能防止抓包或伪造请求，跨客户端显示需真机验证。
- 猜拳 PK 上下两区分别用 `specify_user_ids` 限制对应玩家；一方出拳后只显示“已出拳”，不得在结算前泄露选择。`visited_label` 只作为点击反馈。
- 猜拳 PK 初始消息必须直接展示加入按钮；插件通过群消息/命令缓存 `member_names`，按钮回调缺少昵称时依次使用回调昵称、缓存、群成员接口，最终回退为“群友 + OpenID 后四位”，不能直接展示裸 openid 或 `<@openid>`。`member_names` 必须支持懒建表，缓存读写失败不能阻断游戏命令。
- 超时自动刮完不主动发消息，结果通过 `/刮刮卡 状态` 查询；猜拳超时静默退款，结果通过 `/猜拳 状态` 查询。
- 牌面、刮刮卡或猜拳内容显式使用 `markdown.content`，同时提供无 Markdown 标记的 `text` 降级内容。
- QQ Markdown 不支持代码块和表格；对齐使用全角空格，不依赖 ASCII 多空格。
- 用户可见文本使用中文，牌面使用 Unicode 花色。

## 提交约定

- 每次任务获得用户确认完成后，直接完成提交与推送，无需再次询问。
- 提交前仍须完成下方检查；默认分支上先创建功能分支，验证后合并回默认分支并推送，不停留在功能分支。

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
