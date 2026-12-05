export interface Config {
  chips_enabled: boolean
  checkin_reward: number
  checkin_cooldown_seconds: number
  blackjack_min_bet: number
  blackjack_default_bet: number
  blackjack_max_bet: number
  blackjack_timeout_seconds: number
  blackjack_cooldown_seconds: number
  scratchcard_cost: number
  scratchcard_timeout_seconds: number
  scratchcard_cooldown_seconds: number
  rps_cost: number
  rps_timeout_seconds: number
  rps_cooldown_seconds: number
}

function integerProperty(
  title: string,
  description: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
) {
  return {
    type: 'integer',
    title,
    description,
    default: defaultValue,
    minimum,
    maximum,
  } as const
}

const numericProperties = {
  checkin_reward: integerProperty(
    '签到奖励',
    '每次签到获得的筹码数量。',
    100,
    0,
    1_000_000_000,
  ),
  checkin_cooldown_seconds: integerProperty(
    '签到冷却时间（秒）',
    '两次签到之间需要等待的秒数。',
    86_400,
    0,
    31_536_000,
  ),
  blackjack_min_bet: integerProperty(
    '21 点最小下注',
    '21 点每局允许的最小下注筹码数。',
    10,
    1,
    1_000_000_000,
  ),
  blackjack_default_bet: integerProperty(
    '21 点默认下注',
    '玩家未指定金额时使用的默认下注筹码数。',
    100,
    1,
    1_000_000_000,
  ),
  blackjack_max_bet: integerProperty(
    '21 点最大下注',
    '21 点每局允许的最大下注筹码数。',
    1_000,
    1,
    1_000_000_000,
  ),
  blackjack_timeout_seconds: integerProperty(
    '21 点操作超时（秒）',
    '21 点每步操作等待玩家响应的最长时间。',
    300,
    30,
    86_400,
  ),
  blackjack_cooldown_seconds: integerProperty(
    '21 点局间冷却（秒）',
    '21 点专属的局间冷却秒数，按每局开局时的快照计算。',
    10,
    0,
    86_400,
  ),
  scratchcard_cost: integerProperty(
    '刮刮卡成本',
    '每张刮刮卡消耗的筹码数，关闭筹码系统时免费。',
    10,
    1,
    1_000_000_000,
  ),
  scratchcard_timeout_seconds: integerProperty(
    '刮刮卡操作超时（秒）',
    '每次刮开后重新计算的无操作等待时间。',
    300,
    30,
    86_400,
  ),
  scratchcard_cooldown_seconds: integerProperty(
    '刮刮卡局间冷却（秒）',
    '刮刮卡专属的局间冷却秒数，按每局开局时的快照计算。',
    10,
    0,
    86_400,
  ),
  rps_cost: integerProperty(
    '猜拳固定赌注',
    '每局猜拳双方各自投入的筹码数，关闭筹码系统时免费。',
    10,
    1,
    1_000_000_000,
  ),
  rps_timeout_seconds: integerProperty(
    '猜拳对局超时（秒）',
    '猜拳从创建到结算的最长时间，超时全额退还已扣筹码。',
    120,
    30,
    86_400,
  ),
  rps_cooldown_seconds: integerProperty(
    '猜拳局间冷却（秒）',
    '猜拳专属的局间冷却秒数，按每局开局时的快照计算。',
    10,
    0,
    86_400,
  ),
} as const

export const configSchema = {
  type: 'object',
  properties: {
    chips_enabled: {
      type: 'boolean',
      title: '启用筹码系统',
      description: '开启后小游戏需要下注；关闭时新局免费，余额和签到记录会保留。',
      default: true,
    },
    ...numericProperties,
  },
} as const

export const defaultConfig: Config = {
  chips_enabled: configSchema.properties.chips_enabled.default,
  checkin_reward: configSchema.properties.checkin_reward.default,
  checkin_cooldown_seconds: configSchema.properties.checkin_cooldown_seconds.default,
  blackjack_min_bet: configSchema.properties.blackjack_min_bet.default,
  blackjack_default_bet: configSchema.properties.blackjack_default_bet.default,
  blackjack_max_bet: configSchema.properties.blackjack_max_bet.default,
  blackjack_timeout_seconds: configSchema.properties.blackjack_timeout_seconds.default,
  blackjack_cooldown_seconds: configSchema.properties.blackjack_cooldown_seconds.default,
  scratchcard_cost: configSchema.properties.scratchcard_cost.default,
  scratchcard_timeout_seconds: configSchema.properties.scratchcard_timeout_seconds.default,
  scratchcard_cooldown_seconds: configSchema.properties.scratchcard_cooldown_seconds.default,
  rps_cost: configSchema.properties.rps_cost.default,
  rps_timeout_seconds: configSchema.properties.rps_timeout_seconds.default,
  rps_cooldown_seconds: configSchema.properties.rps_cooldown_seconds.default,
}

type NumericConfigKey = keyof typeof numericProperties

const numericConfigKeys = Object.keys(numericProperties) as NumericConfigKey[]

export function configProblem(cfg: Config): string | null {
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
    return '插件配置必须是一个对象，请管理员检查配置。'
  }

  if (typeof cfg.chips_enabled !== 'boolean') {
    return `“${configSchema.properties.chips_enabled.title}”必须是布尔值，请管理员检查配置。`
  }

  for (const key of numericConfigKeys) {
    const value = cfg[key]
    const property = numericProperties[key]

    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      return `“${property.title}”必须是安全整数，请管理员检查配置。`
    }

    if (value < property.minimum || value > property.maximum) {
      return `“${property.title}”必须在 ${property.minimum} 到 ${property.maximum} 之间，请管理员检查配置。`
    }
  }

  if (cfg.chips_enabled) {
    if (cfg.blackjack_min_bet > cfg.blackjack_default_bet) {
      return '“21 点最小下注”不能大于“21 点默认下注”，请管理员调整下注配置。'
    }

    if (cfg.blackjack_default_bet > cfg.blackjack_max_bet) {
      return '“21 点默认下注”不能大于“21 点最大下注”，请管理员调整下注配置。'
    }
  }

  return null
}
