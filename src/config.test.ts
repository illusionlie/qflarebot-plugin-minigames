import { describe, expect, it } from 'vitest'
import { configProblem, configSchema, defaultConfig, type Config } from './config.js'

function configWith(overrides: Record<string, unknown>): Config {
  return { ...defaultConfig, ...overrides } as unknown as Config
}

describe('minigames config', () => {
  it('从 Schema 派生正确的默认值', () => {
    expect(defaultConfig).toEqual({
      chips_enabled: true,
      checkin_reward: 100,
      checkin_cooldown_seconds: 86_400,
      blackjack_min_bet: 10,
      blackjack_default_bet: 100,
      blackjack_max_bet: 1_000,
      blackjack_timeout_seconds: 300,
      blackjack_cooldown_seconds: 10,
      scratchcard_cost: 10,
      scratchcard_timeout_seconds: 300,
      scratchcard_cooldown_seconds: 10,
      rps_cost: 10,
      rps_timeout_seconds: 120,
      rps_cooldown_seconds: 10,
    })

    expect(
      Object.fromEntries(
        Object.entries(configSchema.properties).map(([key, property]) => [
          key,
          property.default,
        ]),
      ),
    ).toEqual(defaultConfig)
  })

  it('默认配置没有校验问题', () => {
    expect(configProblem(defaultConfig)).toBeNull()
  })

  it('接受各数值字段的边界值', () => {
    expect(
      configProblem({
        chips_enabled: false,
        checkin_reward: 0,
        checkin_cooldown_seconds: 0,
        blackjack_min_bet: 1,
        blackjack_default_bet: 1,
        blackjack_max_bet: 1,
        blackjack_timeout_seconds: 30,
        blackjack_cooldown_seconds: 0,
        scratchcard_cost: 1,
        scratchcard_timeout_seconds: 30,
        scratchcard_cooldown_seconds: 0,
        rps_cost: 1,
        rps_timeout_seconds: 30,
        rps_cooldown_seconds: 0,
      }),
    ).toBeNull()

    expect(
      configProblem({
        chips_enabled: true,
        checkin_reward: 1_000_000_000,
        checkin_cooldown_seconds: 31_536_000,
        blackjack_min_bet: 1_000_000_000,
        blackjack_default_bet: 1_000_000_000,
        blackjack_max_bet: 1_000_000_000,
        blackjack_timeout_seconds: 86_400,
        blackjack_cooldown_seconds: 86_400,
        scratchcard_cost: 1_000_000_000,
        scratchcard_timeout_seconds: 86_400,
        scratchcard_cooldown_seconds: 86_400,
        rps_cost: 1_000_000_000,
        rps_timeout_seconds: 86_400,
        rps_cooldown_seconds: 86_400,
      }),
    ).toBeNull()
  })

  it.each([
    ['checkin_reward', -1],
    ['checkin_reward', 1_000_000_001],
    ['checkin_cooldown_seconds', -1],
    ['checkin_cooldown_seconds', 31_536_001],
    ['blackjack_min_bet', 0],
    ['blackjack_default_bet', 1_000_000_001],
    ['blackjack_max_bet', 0],
    ['blackjack_timeout_seconds', 29],
    ['blackjack_timeout_seconds', 86_401],
    ['blackjack_cooldown_seconds', -1],
    ['blackjack_cooldown_seconds', 86_401],
    ['scratchcard_cost', 0],
    ['scratchcard_cost', 1_000_000_001],
    ['scratchcard_timeout_seconds', 29],
    ['scratchcard_timeout_seconds', 86_401],
    ['scratchcard_cooldown_seconds', -1],
    ['scratchcard_cooldown_seconds', 86_401],
    ['rps_cost', 0],
    ['rps_cost', 1_000_000_001],
    ['rps_timeout_seconds', 29],
    ['rps_timeout_seconds', 86_401],
    ['rps_cooldown_seconds', -1],
    ['rps_cooldown_seconds', 86_401],
  ])('拒绝越界值 %s=%s', (key, value) => {
    expect(configProblem(configWith({ [key]: value }))).toContain('必须在')
  })

  it('拒绝错误类型和非安全整数', () => {
    expect(configProblem(configWith({ chips_enabled: 'true' }))).toContain('布尔值')
    expect(configProblem(configWith({ checkin_reward: 1.5 }))).toContain('安全整数')
    expect(configProblem(configWith({ blackjack_cooldown_seconds: 1.5 }))).toContain(
      '安全整数',
    )
    expect(configProblem(configWith({ scratchcard_cooldown_seconds: 1.5 }))).toContain(
      '安全整数',
    )
    expect(configProblem(configWith({ rps_cost: 1.5 }))).toContain('安全整数')
    expect(configProblem(configWith({ rps_timeout_seconds: 1.5 }))).toContain('安全整数')
    expect(configProblem(configWith({ rps_cooldown_seconds: 1.5 }))).toContain('安全整数')
    expect(configProblem(configWith({ blackjack_min_bet: undefined }))).toContain(
      '安全整数',
    )
    expect(
      configProblem(
        configWith({ blackjack_max_bet: Number.MAX_SAFE_INTEGER + 1 }),
      ),
    ).toContain('安全整数')
  })

  it('拒绝最小下注大于默认下注', () => {
    expect(
      configProblem(configWith({ blackjack_min_bet: 101 })),
    ).toContain('最小下注')
  })

  it('拒绝默认下注大于最大下注', () => {
    expect(
      configProblem(configWith({ blackjack_max_bet: 99 })),
    ).toContain('默认下注')
  })

  it('关闭筹码时允许旧下注错配，但仍校验其他配置', () => {
    expect(
      configProblem(
        configWith({
          chips_enabled: false,
          blackjack_min_bet: 101,
          blackjack_max_bet: 99,
        }),
      ),
    ).toBeNull()

    expect(
      configProblem(
        configWith({
          chips_enabled: false,
          blackjack_timeout_seconds: 29,
        }),
      ),
    ).toContain('操作超时')
  })

  it('拒绝非对象配置', () => {
    expect(configProblem(null as unknown as Config)).toContain('必须是一个对象')
  })
})
