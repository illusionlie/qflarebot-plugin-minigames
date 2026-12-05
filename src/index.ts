import { definePlugin } from '@qqbot/sdk'
import { configSchema, defaultConfig, type Config } from './config.js'
import {
  blackjackButton,
  checkinCommand,
  groupMemberNameEvent,
  helpCommand,
  rpsButton,
  rpsCommand,
  rpsPkCommand,
  rpsStatusCommand,
  scratchcardButton,
  scratchcardCommand,
  scratchcardStatusCommand,
  startCommand,
  statusCommand,
  walletCommand,
} from './commands.js'
import { expireAllBlackjack, initSchema } from './store.js'
import { expireAllRps } from './rps-store.js'
import { expireAllScratchcards } from './scratchcard-store.js'

export default definePlugin<Config>({
  name: 'minigames',
  apiVersion: 2,
  displayName: '文字小游戏',
  description: '群聊文字小游戏：21 点、3×3 刮刮卡、1v1 猜拳与筹码系统，支持签到、下注和按钮操作',
  permissions: ['db', 'proactive'],
  configSchema,
  defaultConfig,

  hooks: {
    async onInstall(ctx) {
      await initSchema(ctx.db)
    },
    async onEnable(ctx) {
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
    刮刮卡: {
      aliases: ['scratchcard'],
      usage: '/刮刮卡',
      description: '开一张 3×3 刮刮卡',
      handler: scratchcardCommand,
    },
    '刮刮卡 状态': {
      aliases: ['scratchcard status'],
      description: '查看本群当前或最近一张刮刮卡',
      handler: scratchcardStatusCommand,
    },
    猜拳: {
      aliases: ['rps'],
      usage: '/猜拳 [石头|剪刀|布]',
      description: '与机器人猜拳，也可直接指定选择',
      handler: rpsCommand,
    },
    '猜拳 pk': {
      aliases: ['rps pk', '猜拳pk'],
      description: '开启 1v1 猜拳，等待群友加入',
      handler: rpsPkCommand,
    },
    '猜拳 状态': {
      aliases: ['rps 状态', 'rps status'],
      description: '查看本群当前或最近一局猜拳',
      handler: rpsStatusCommand,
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
      description: '查看命令、筹码与游戏规则',
      handler: helpCommand,
    },
  },

  buttons: {
    bj_hit: { dataPattern: '^bj:', handler: blackjackButton },
    bj_stand: { dataPattern: '^bj:', handler: blackjackButton },
    bj_double: { dataPattern: '^bj:', handler: blackjackButton },
    sc_cell_0: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_1: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_2: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_3: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_4: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_5: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_6: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_7: { dataPattern: '^sc:', handler: scratchcardButton },
    sc_cell_8: { dataPattern: '^sc:', handler: scratchcardButton },
    rps_join: { dataPattern: '^rps:', handler: rpsButton },
    rps_rock: { dataPattern: '^rps:', handler: rpsButton },
    rps_paper: { dataPattern: '^rps:', handler: rpsButton },
    rps_scissors: { dataPattern: '^rps:', handler: rpsButton },
    rps_p1_rock: { dataPattern: '^rps:', handler: rpsButton },
    rps_p1_paper: { dataPattern: '^rps:', handler: rpsButton },
    rps_p1_scissors: { dataPattern: '^rps:', handler: rpsButton },
    rps_p2_rock: { dataPattern: '^rps:', handler: rpsButton },
    rps_p2_paper: { dataPattern: '^rps:', handler: rpsButton },
    rps_p2_scissors: { dataPattern: '^rps:', handler: rpsButton },
  },

  events: {
    'qq.group.at_message': groupMemberNameEvent,
    'qq.group.message': groupMemberNameEvent,
  },

  cron: {
    expire_blackjack: {
      cron: '* * * * *',
      async handler({ ctx }) {
        const expired = await expireAllBlackjack(ctx.db, Date.now())
        if (expired > 0) ctx.logger.info('21 点超时结算', { expired })
      },
    },
    expire_scratchcard: {
      cron: '* * * * *',
      async handler({ ctx }) {
        const expired = await expireAllScratchcards(ctx.db, Date.now())
        if (expired > 0) ctx.logger.info('刮刮卡超时结算', { expired })
      },
    },
    expire_rps: {
      cron: '* * * * *',
      async handler({ ctx }) {
        const expired = await expireAllRps(ctx.db, Date.now())
        if (expired > 0) ctx.logger.info('猜拳超时退款', { expired })
      },
    },
  },
})
