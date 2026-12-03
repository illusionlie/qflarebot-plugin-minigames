# qflarebot-plugin-minigames

[QFlareBot](https://github.com/QFlareBot/QFlareBot) 的群聊文字小游戏插件。首版包含 **21 点**、**刮刮卡**、**签到**、**筹码账本**和可扩展的群级牌局框架。

## 功能

- 文字牌面：Unicode 花色、点数、软/硬点数、庄家暗牌、下注和倒计时
- 显式 QQ Markdown 牌面，庄家与玩家分行对齐；同时保留纯文本降级内容
- 经典 21 点：要牌、停牌、起手加倍；庄家软 17 也停牌
- Blackjack 3:2 赔付，半点向下取整；平局退注
- 全群同时只有一局，仅开局者能点击操作
- 5 分钟无操作超时判负，每次有效操作重新计时
- 全群局间冷却默认 10 秒，可在设置页调整
- 群内用户独立筹码，签到或赢游戏获得
- 筹码系统可在设置页关闭；关闭后新局免费，旧局按开局时的规则结算
- D1 持久化牌局与不可变筹码流水，机器人重启后仍可继续
- 版本化按钮与原子结算，防止连点、旧按钮和超时并发导致重复扣款或发奖
- 3×3 刮刮卡：逐格独立刮奖，中奖当场入账；9 格刮完或默认 5 分钟无操作后结束

## 命令

| 命令 | 作用 |
| --- | --- |
| `/21点` | 按默认下注开局 |
| `/21点 金额` | 指定下注金额开局 |
| `/21点 状态` | 查看本群当前或最近一局 |
| `/刮刮卡` | 按固定成本开局 |
| `/刮刮卡 状态` | 查看本群当前或最近一局 |
| `/签到` | 领取签到筹码 |
| `/筹码` | 查看余额、签到状态和 21 点战绩 |
| `/小游戏帮助` | 查看命令与规则 |

别名：`/二十一点`、`/blackjack`、`/scratchcard`、`/每日签到`、`/checkin`、`/balance`。

## 默认规则

- 初始筹码：0
- 签到：每 24 小时获得 100
- 默认下注：100，允许范围 10–1000
- 普通赢：净赚 1 倍注
- Blackjack：净赚 1.5 倍注，例如下注 11 时返还 16、净赚 5
- 平局：全额退注
- 超时：判负，不退还已扣筹码
- 加倍：仅起手两张牌时可用，追加同等金额，只补一张后自动停牌
- 刮刮卡：固定成本默认 10；每格独立中奖，1% +30、3% +10、10% +5，其余为不中奖符号
- 刮刮卡中奖当场入账，9 格刮完即结束；默认 300 秒无操作后自动刮完
- 局间冷却：21 点与刮刮卡共用全群冷却，默认 10 秒；按每局开始时的配置快照执行

筹码是插件内的虚拟积分，没有现金价值。筹码关闭时，刮刮卡不扣款、不写流水，奖金仅展示。

## 设置页

安装后进入 QFlareBot 管理面板的插件配置卡片：

- `chips_enabled`：筹码系统开关，默认开启
- `checkin_reward`：签到奖励，默认 100
- `checkin_cooldown_seconds`：签到冷却，默认 86400 秒
- `blackjack_min_bet`：最小下注，默认 10
- `blackjack_default_bet`：默认下注，默认 100
- `blackjack_max_bet`：最大下注，默认 1000
- `blackjack_timeout_seconds`：无操作超时，默认 300 秒
- `blackjack_cooldown_seconds`：全群局间冷却，默认 10 秒
- `scratchcard_cost`：刮刮卡固定成本，默认 10
- `scratchcard_timeout_seconds`：刮刮卡无操作超时，默认 300 秒

关闭筹码不会删除余额，也不会改变已经开局的筹码局；旧局仍按开局时快照的注额、成本、超时、加倍和奖金规则运行。

## 本地开发

QFlareBot 的 SDK 和构建工具不发 npm，官方约定是把 QFlareBot 克隆到插件仓库旁边：

```text
workspace/
├─ QFlareBot/
└─ qflarebot-plugin-minigames/
```

```bash
git clone https://github.com/QFlareBot/QFlareBot
cd QFlareBot
pnpm install --filter '@qqbot/plugin-cli...'
pnpm --filter '@qqbot/plugin-cli...' build
cd ../qflarebot-plugin-minigames
npm install
npm test
npm run typecheck
npm run sync
```

测试中的 D1 替身使用 `node:sqlite`，本地运行测试需要 Node.js 22.13 或更高版本。

`npm run sync` 会生成：

- `dist/plugin.js`：自包含插件产物
- `dist/manifest.json`：构建清单
- 根目录 `manifest.json`：安装预检使用的声明清单

改了命令、按钮、配置或插件定义后，记得重新运行 `npm run sync`。

## 安装到机器人

把本项目推送到公开 GitHub 仓库，然后在 QFlareBot 面板「插件 → 安装插件」中粘贴仓库地址。机器人会拉取源码、校验 `manifest.json` 并构建。

## 数据与资金安全

- `games`：每局牌面或刮刮卡、版本、状态、结果和规则快照
- `chip_ledger`：不可变整数流水，余额由 `SUM(delta)` 得出
- `checkins`：每人的最近签到时间

开局、加倍、刮格和结算使用 D1 `batch` 事务。所有写语句都带独立业务条件，不依赖“`changes = 0` 会自动回滚”这一并不存在的语义。结算流水绑定成功更新后的版本、结果和返还金额，避免超时与玩家操作并发时误发奖金。

刮刮卡每格中奖奖金单独入账，流水使用唯一 `ref = scratch:payout:<gameId>:<newVersion>`，状态更新与流水处于同一 `batch`。超时自动刮完时，剩余格子的奖金合并入账。

刮刮卡使用 `sc_cell_0` 至 `sc_cell_8` 九个唯一按钮，载荷格式为 `sc:<gameId>:<version>:<cellIndex>`；服务端再次校验群、开局者、类型、版本和格子。

## 新增小游戏

后续小游戏应复用同一套基础设施：

1. 在 `games` 中保存对应 `game_type` 的 JSON 状态，继续受全群活跃局唯一索引约束。
2. 筹码开启时，通过 `chips.ts` 的扣注语句构造器冻结注额；余额不足不得创建可玩局。
3. 筹码关闭时记录免费局，不写筹码流水，奖金仅展示；旧局按开局快照结算。
4. 局间冷却继续复用全群共享的 `blackjack_cooldown_seconds` 快照。
5. 结算时让状态更新与 `payoutStatement` 处于同一 `batch`，并绑定新版本、结果和返还金额；分次发奖时为每次奖金生成唯一流水引用。
6. 按钮载荷必须携带版本和操作标识，并由服务端再次校验群、开局者、按钮类型和动作。
7. 不要直接改账本余额，也不要另建一套钱包逻辑。

## 已知边界

- QQ 群聊没有可靠的编辑消息接口，因此每次操作会发送新的文字消息，而不是覆盖旧消息。
- 旧按钮不会再次结算或重复刮格；需要刷新时使用 `/21点 状态` 或 `/刮刮卡 状态`。
- 本地测试使用 SDK mock 和 `node:sqlite` 模拟 D1 事务。真机 QQ 按钮、Markdown 权限和 Cloudflare D1 并发仍需部署后联调。
