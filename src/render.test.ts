import { describe, expect, it } from 'vitest'
import type { Card } from './cards.js'
import { defaultConfig } from './config.js'
import { escapeMarkdown, renderBlackjack, renderHelp, renderScratchcard } from './render.js'
import type { BlackjackGame, ScratchGame } from './store.js'

const NOW = 1_700_000_000_000
const GAME_ID = '12345678-1234-1234-1234-123456789abc'

function makeGame(overrides: Partial<BlackjackGame> = {}): BlackjackGame {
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
    cooldown_seconds: 10,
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

function makeScratchcard(overrides: Partial<ScratchGame> = {}): ScratchGame {
  return {
    game_id: GAME_ID,
    group_id: 'G1',
    user_id: 'U1',
    user_name: '测试玩家',
    game_type: 'scratchcard',
    status: 'playing',
    version: 3,
    bet: 10,
    chips_enabled: true,
    extra_charged: false,
    timeout_seconds: 300,
    cooldown_seconds: 10,
    result: null,
    payout: 0,
    created_at: NOW - 60_000,
    updated_at: NOW - 10_000,
    expires_at: NOW + 290_000,
    finished_at: null,
    state: {
      cells: [
        { prize: 30, symbol: '⭐', revealed: true },
        { prize: 10, symbol: '🍒', revealed: true },
        { prize: 5, symbol: '🔔', revealed: false },
        { prize: 0, symbol: '🍋', revealed: true },
        { prize: 0, symbol: '🃏', revealed: false },
        { prize: 0, symbol: '🍀', revealed: false },
        { prize: 0, symbol: '⭐', revealed: false },
        { prize: 0, symbol: '🍒', revealed: false },
        { prize: 0, symbol: '🔔', revealed: false },
      ],
    },
    ...overrides,
  }
}

describe('renderBlackjack', () => {
  it('进行中隐藏庄家暗牌并给开局者生成三个操作按钮', () => {
    const message = renderBlackjack(makeGame(), { now: NOW, balance: 900, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    expect(message.text).toContain('你　　A♠　9♦　软 20')
    expect(message.text).toContain('庄家　K♥　??　明牌 10 点')
    expect(message.text).not.toContain('7♣')
    expect(message.text).toContain('04:50')
    expect(message.keyboard?.content?.rows[0]?.buttons.map((item) => item.id)).toEqual([
      'bj_hit',
      'bj_stand',
      'bj_double',
    ])
    for (const item of message.keyboard?.content?.rows[0]?.buttons ?? []) {
      expect(item.action.permission).toEqual({ type: 0, specify_user_ids: ['U1'] })
      expect(String(item.action.data).length).toBeLessThanOrEqual(64)
      expect(item.action.unsupport_tips).toBe('请改用 /21点 状态 查看牌局')
    }
  })

  it('不展示局号或 sha，并显式返回 QQ Markdown 与纯文本降级', () => {
    const message = renderBlackjack(makeGame(), { now: NOW, balance: 900, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const markdown = message.markdown?.content ?? ''
    const visibleText = `${message.text}\n${markdown}`
    expect(visibleText).not.toContain(GAME_ID)
    expect(visibleText).not.toContain(GAME_ID.slice(0, 8))
    expect(visibleText).not.toMatch(/sha/i)
    expect(markdown).toContain('## 🎴 21点 · 进行中')
    expect(markdown).toContain('**玩家**　测试玩家')
    expect(markdown).toContain('**💰 下注**　100')
    expect(markdown).toContain('庄家　K♥　??　明牌 10 点')
    expect(markdown).not.toContain('7♣')
    expect(message.text).not.toMatch(/[*#`]/)
  })

  it('按显示宽度对齐庄家、玩家和分隔线', () => {
    const message = renderBlackjack(makeGame(), { now: NOW, interactive: false })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    expect(message.text).toContain(
      [
        '庄家　K♥　??　明牌 10 点',
        '────────────────────────',
        '你　　A♠　9♦　软 20',
      ].join('\n'),
    )
  })

  it('免费局不显示免费局、下注或余额行', () => {
    const game = makeGame({
      bet: 0,
      chips_enabled: false,
      state: {
        deck: [],
        player: ['AS', '9D'],
        dealer: ['KH', '7C'],
        actions: 1,
        doubled: true,
      },
    })
    const message = renderBlackjack(game, {
      now: NOW,
      balance: 900,
      interactive: true,
      chipsCurrentlyEnabled: false,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).not.toContain('免费局')
    expect(visibleText).not.toContain('下注')
    expect(visibleText).not.toContain('余额')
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

  it('关闭筹码后，旧筹码局仍显示下注和原注结算提示，但不显示余额', () => {
    const message = renderBlackjack(makeGame(), {
      now: NOW,
      balance: 900,
      interactive: true,
      chipsCurrentlyEnabled: false,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('下注：100')
    expect(visibleText).toContain('本局仍按开局时的原注结算')
    expect(visibleText).not.toContain('余额')
  })
})

describe('renderScratchcard', () => {
  it('进行中只展示已刮结果，不泄露隐藏格与未来奖金', () => {
    const message = renderScratchcard(makeScratchcard(), { now: NOW, balance: 990, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('进度：3/9')
    expect(visibleText).toContain('累计奖金：40')
    expect(visibleText).toContain('净收益：30')
    expect(visibleText).toContain('+30')
    expect(visibleText).toContain('+10')
    expect(visibleText).toContain('🍋')
    expect(visibleText).not.toContain('+5')
    expect(visibleText).not.toContain('🔔')
    expect(visibleText).not.toContain('🍀')
    expect(visibleText).not.toContain(GAME_ID)
    expect((message.text ?? '').split('\n').filter((line) => line.includes('│'))).toHaveLength(3)
  })

  it('进行中给开局者生成 3×3 唯一按钮，载荷与权限严格对应格子', () => {
    const message = renderScratchcard(makeScratchcard(), { now: NOW, balance: 990, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const rows = message.keyboard?.content?.rows ?? []
    expect(rows).toHaveLength(3)
    expect(rows.map((row) => row.buttons.length)).toEqual([3, 3, 3])
    const buttons = rows.flatMap((row) => row.buttons)
    expect(buttons.map((item) => item.id)).toEqual(
      Array.from({ length: 9 }, (_, index) => `sc_cell_${index}`),
    )
    expect(new Set(buttons.map((item) => item.id)).size).toBe(9)
    expect(buttons.map((item) => item.render_data.label)).toEqual([
      '+30', '+10', '？', '🍋', '？', '？', '？', '？', '？',
    ])
    buttons.forEach((item, index) => {
      expect(item.action.data).toBe(`sc:${GAME_ID}:3:${index}`)
      expect(String(item.action.data).length).toBeLessThanOrEqual(64)
      expect(item.action.permission).toEqual({ type: 0, specify_user_ids: ['U1'] })
    })
  })

  it('付费局显示成本、余额与净收益，免费局明确奖金不计入筹码', () => {
    const paid = renderScratchcard(makeScratchcard(), { now: NOW, balance: 990, interactive: false })
    const free = renderScratchcard(makeScratchcard({ bet: 0, chips_enabled: false }), {
      now: NOW,
      balance: 990,
      chipsCurrentlyEnabled: false,
      interactive: false,
    })
    expect(typeof paid).not.toBe('string')
    expect(typeof free).not.toBe('string')
    if (typeof paid === 'string' || typeof free === 'string') return

    const paidText = `${paid.text}\n${paid.markdown?.content ?? ''}`
    const freeText = `${free.text}\n${free.markdown?.content ?? ''}`
    expect(paidText).toContain('成本：10')
    expect(paidText).toContain('你的余额：990')
    expect(paidText).toContain('净收益：30')
    expect(freeText).toContain('奖金仅展示，不计入筹码')
    expect(freeText).not.toContain('当场入账')
    expect(freeText).not.toContain('你的余额')
    expect(freeText).not.toContain('净收益')
  })

  it('已结束牌局展示全部结果并移除键盘', () => {
    const base = makeScratchcard()
    const game = makeScratchcard({
      status: 'finished',
      result: 'complete',
      payout: 45,
      finished_at: NOW,
      state: {
        cells: base.state.cells.map((cell) => ({ ...cell, revealed: true })),
      },
    })
    const message = renderScratchcard(game, { now: NOW, balance: 1_025, interactive: true })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('刮刮卡 · 已完成')
    expect(visibleText).toContain('进度：9/9')
    expect(visibleText).toContain('累计奖金：45')
    expect(visibleText).toContain('+5')
    expect(visibleText).not.toContain('？')
    expect(message.keyboard).toBeUndefined()
  })

  it('非开局者没有键盘，昵称与提示在 Markdown 中转义', () => {
    const message = renderScratchcard(makeScratchcard({ user_name: 'A*B_[C]' }), {
      now: NOW,
      interactive: false,
      note: 'N*O_[P]',
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    expect(message.keyboard).toBeUndefined()
    expect(message.markdown?.content).toContain('A\\*B\\_\\[C\\]')
    expect(message.markdown?.content).toContain('N\\*O\\_\\[P\\]')
  })
})

describe('renderHelp', () => {
  it('显示全群共享的局间冷却', () => {
    expect(renderHelp(defaultConfig)).toContain('🕒 局间冷却：10 秒（全群）')
  })

  it('显示刮刮卡命令、奖励概率、成本、超时与共享活跃局规则', () => {
    const help = renderHelp(defaultConfig)
    expect(help).toContain('/刮刮卡')
    expect(help).toContain('/刮刮卡 状态')
    expect(help).toContain('+30 1%、+10 3%、+5 10%')
    expect(help).toContain('每张 10 筹码')
    expect(help).toContain('300 秒未操作自动刮完')
    expect(help).toContain('付费局中奖当场入账；9 格刮完结束；超时自动刮完')
    expect(help).toContain('与 21 点共享全群活跃局和局间冷却')
  })

  it('关闭筹码时刮刮卡帮助显示免费而不是成本', () => {
    const help = renderHelp({ ...defaultConfig, chips_enabled: false })
    expect(help).toContain('刮刮卡：当前免费')
    expect(help).not.toContain('刮刮卡：每张 10 筹码')
  })
})

describe('escapeMarkdown', () => {
  it('转义昵称中的 Markdown 控制字符', () => {
    expect(escapeMarkdown('A*B_[C]`D`')).toBe('A\\*B\\_\\[C\\]\\`D\\`')
  })
})
