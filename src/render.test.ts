import { describe, expect, it } from 'vitest'
import type { Card } from './cards.js'
import { escapeMarkdown, renderBlackjack } from './render.js'
import type { Game } from './store.js'

const NOW = 1_700_000_000_000
const GAME_ID = '12345678-1234-1234-1234-123456789abc'

function makeGame(overrides: Partial<Game> = {}): Game {
  return {
    game_id: GAME_ID,
    group_id: 'G1',
    user_id: 'U1',
    user_name: '测试玩家',
    game_type: 'blackjack',
    status: 'playing',
    version: 3,
    bet: 100,
    chips_enabled: true,
    extra_charged: false,
    timeout_seconds: 300,
    result: null,
    payout: 0,
    created_at: NOW - 60_000,
    updated_at: NOW - 10_000,
    expires_at: NOW + 290_000,
    finished_at: null,
    state: {
      deck: [],
      player: ['AS', '9D'],
      dealer: ['KH', '7C'],
      actions: 0,
      doubled: false,
    },
    ...overrides,
  }
}

describe('renderBlackjack', () => {
  it('进行中隐藏庄家暗牌并给开局者生成三个操作按钮', () => {
    const message = renderBlackjack(makeGame(), { now: NOW, balance: 900, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    expect(message.text).toContain('A♠ 9♦')
    expect(message.text).toContain('K♥  ??')
    expect(message.text).not.toContain('7♣')
    expect(message.text).toContain('软 20')
    expect(message.text).toContain('04:50')
    expect(message.keyboard?.content?.rows[0]?.buttons.map((item) => item.id)).toEqual([
      'bj_hit',
      'bj_stand',
      'bj_double',
    ])
    for (const item of message.keyboard?.content?.rows[0]?.buttons ?? []) {
      expect(item.action.permission).toEqual({ type: 0, specify_user_ids: ['U1'] })
      expect(String(item.action.data).length).toBeLessThanOrEqual(64)
    }
  })

  it('非开局者只看牌面，不生成按钮', () => {
    const message = renderBlackjack(makeGame(), { now: NOW, interactive: false })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    expect(message.keyboard).toBeUndefined()
  })

  it('加倍后余额不足时不再显示加倍按钮', () => {
    const game = makeGame({ extra_charged: true })
    const message = renderBlackjack(game, { now: NOW, balance: 50, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    expect(message.keyboard?.content?.rows[0]?.buttons.map((item) => item.id)).toEqual(['bj_hit', 'bj_stand'])
  })

  it('已结束牌局揭开暗牌、显示返还且移除按钮', () => {
    const game = makeGame({
      status: 'finished',
      result: 'blackjack',
      payout: 150,
      finished_at: NOW,
      state: {
        deck: [],
        player: ['AS', 'KH'] as Card[],
        dealer: ['QD', '7C'],
        actions: 0,
        doubled: false,
      },
    })
    const message = renderBlackjack(game, { now: NOW, balance: 1_050 })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    expect(message.text).toContain('7♣')
    expect(message.text).toContain('返还 150，净赚 50')
    expect(message.keyboard).toBeUndefined()
  })

  it('关闭筹码后，旧筹码局仍提示按原注结算', () => {
    const message = renderBlackjack(makeGame(), {
      now: NOW,
      interactive: true,
      chipsCurrentlyEnabled: false,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    expect(message.text).toContain('本局仍按开局时的原注结算')
  })
})

describe('escapeMarkdown', () => {
  it('转义昵称中的 Markdown 控制字符', () => {
    expect(escapeMarkdown('A*B_[C]`D`')).toBe('A\\*B\\_\\[C\\]\\`D\\`')
  })
})
