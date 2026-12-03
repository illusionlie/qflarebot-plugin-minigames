import { definePlugin } from '@qqbot/sdk'
import { configSchema, defaultConfig, type Config } from './config.js'
import {
  blackjackButton,
  checkinCommand,
  helpCommand,
  startCommand,
  statusCommand,
  walletCommand,
} from './commands.js'
import { expireAllBlackjack, initSchema } from './store.js'

export default definePlugin<Config>({
  name: 'minigames',
  apiVersion: 2,
  displayName: '文字小游戏',
  description: '群聊文字 21 点与筹码系统：签到、下注、要牌、停牌、加倍，支持后续小游戏扩展',
  permissions: ['db', 'proactive'],
  configSchema,
  defaultConfig,

  hooks: {
    async onInstall(ctx) {
      await initSchema(ctx.db)
    },
  },

  commands: {
    '21点': {
      aliases: ['二十一点', 'blackjack'],
      usage: '/21点 [筹码]',
      description: '开一桌 21 点，默认下注可修改',
      handler: startCommand,
    },
    '21点 状态': {
      aliases: ['二十一点 状态', 'blackjack status'],
      description: '查看本群当前或最近一桌 21 点',
      handler: statusCommand,
    },
    签到: {
      aliases: ['每日签到', 'checkin'],
      description: '领取签到筹码',
      handler: checkinCommand,
    },
    筹码: {
      aliases: ['我的筹码', 'balance'],
      description: '查看余额、签到与 21 点战绩',
      handler: walletCommand,
    },
    小游戏帮助: {
      aliases: ['小游戏菜单', 'minigames'],
      description: '查看命令、筹码与 21 点规则',
      handler: helpCommand,
    },
  },

  buttons: {
    bj_hit: { dataPattern: '^bj:', handler: blackjackButton },
    bj_stand: { dataPattern: '^bj:', handler: blackjackButton },
    bj_double: { dataPattern: '^bj:', handler: blackjackButton },
  },

  cron: {
    expire_blackjack: {
      cron: '* * * * *',
      async handler({ ctx }) {
        const expired = await expireAllBlackjack(ctx.db, Date.now())
        if (expired > 0) ctx.logger.info('21 点超时结算', { expired })
      },
    },
  },
})
