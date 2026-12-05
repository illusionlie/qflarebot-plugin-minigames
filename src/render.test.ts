import { describe, expect, it } from 'vitest'
import type { Card } from './cards.js'
import { defaultConfig } from './config.js'
import { escapeMarkdown, renderBlackjack, renderHelp, renderRps, renderScratchcard } from './render.js'
import type { BlackjackGame, RpsGame, ScratchGame } from './store.js'
import type { RpsState } from './rps.js'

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

function makeRpsGame(overrides: Partial<RpsGame> = {}): RpsGame {
  return {
    game_id: GAME_ID,
    group_id: 'G1',
    user_id: 'U1',
    user_name: '测试玩家',
    game_type: 'rps',
    status: 'playing',
    version: 2,
    bet: 10,
    chips_enabled: true,
    extra_charged: false,
    timeout_seconds: 120,
    cooldown_seconds: 10,
    result: null,
    payout: 0,
    created_at: NOW - 60_000,
    updated_at: NOW - 10_000,
    expires_at: NOW + 110_000,
    finished_at: null,
    state: {
      mode: 'pve',
      phase: 'waiting_choices',
      players: [{ id: 'U1', name: '测试玩家', choice: null, payout: 0 }],
      botChoice: null,
      winnerId: null,
    },
    ...overrides,
  }
}

function makeRpsPvpGame(
  overrides: Partial<RpsGame> = {},
  stateOverrides: Partial<RpsState> = {},
): RpsGame {
  return makeRpsGame({
    ...overrides,
    state: {
      mode: 'pvp',
      phase: 'waiting_choices',
      players: [
        { id: 'U1', name: '测试玩家', choice: null, payout: 0 },
        { id: 'U2', name: '挑战者', choice: null, payout: 0 },
      ],
      botChoice: null,
      winnerId: null,
      ...stateOverrides,
    },
  })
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
  it('初始消息不显示文本网格、进度、奖金、净收益或倒计时', () => {
    const message = renderScratchcard(makeScratchcard(), {
      now: NOW,
      balance: 990,
      interactive: true,
      showProgress: false,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('刮刮卡 · 进行中')
    expect(visibleText).toContain('测试玩家')
    expect(visibleText).toContain('成本：10')
    expect(visibleText).toContain('你的余额：990')
    expect(visibleText).not.toContain('进度')
    expect(visibleText).not.toContain('累计奖金')
    expect(visibleText).not.toContain('净收益')
    expect(visibleText).not.toContain('剩余时间')
    expect(visibleText).not.toContain('│')
    expect(visibleText).not.toContain(GAME_ID)
  })

  it('状态消息显示进度、累计奖金、成本、净收益、余额和倒计时', () => {
    const message = renderScratchcard(makeScratchcard(), {
      now: NOW,
      balance: 990,
      interactive: true,
      showProgress: true,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('进度：3/9')
    expect(visibleText).toContain('累计奖金：40')
    expect(visibleText).toContain('成本：10')
    expect(visibleText).toContain('净收益：30')
    expect(visibleText).toContain('你的余额：990')
    expect(visibleText).toContain('04:50')
    expect(visibleText).not.toContain('│')
  })

  it('进行中给开局者生成九个唯一按钮，并预设每格点击后的结果', () => {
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
    expect(buttons.map((item) => item.render_data.visited_label)).toEqual([
      '+30', '+10', '+5', '🍋', '🃏', '🍀', '⭐', '🍒', '🔔',
    ])
    buttons.forEach((item, index) => {
      expect(item.action.data).toBe(`sc:${GAME_ID}:${index}`)
      expect(String(item.action.data).length).toBeLessThanOrEqual(64)
      expect(item.action.permission).toEqual({ type: 0, specify_user_ids: ['U1'] })
      expect(item.group_id).toBeUndefined()
    })
  })

  it('免费局不显示成本、余额、奖金或免费提示', () => {
    const message = renderScratchcard(makeScratchcard({ bet: 0, chips_enabled: false }), {
      now: NOW,
      balance: 990,
      chipsCurrentlyEnabled: false,
      interactive: false,
      showProgress: true,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('进度：3/9')
    expect(visibleText).not.toContain('免费局')
    expect(visibleText).not.toContain('奖金仅展示')
    expect(visibleText).not.toContain('成本')
    expect(visibleText).not.toContain('你的余额')
    expect(visibleText).not.toContain('累计奖金')
    expect(visibleText).not.toContain('净收益')
  })

  it('已结束牌局显示完整进度与结算数据并移除键盘', () => {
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
    const message = renderScratchcard(game, {
      now: NOW,
      balance: 1_025,
      interactive: true,
      showProgress: true,
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('刮刮卡 · 已完成')
    expect(visibleText).toContain('进度：9/9')
    expect(visibleText).toContain('累计奖金：45')
    expect(visibleText).toContain('净收益：35')
    expect(visibleText).not.toContain('？')
    expect(message.keyboard).toBeUndefined()
  })

  it('非开局者没有键盘，昵称与提示在 Markdown 中转义', () => {
    const message = renderScratchcard(makeScratchcard({ user_name: 'A*B_[C]' }), {
      now: NOW,
      interactive: false,
      showProgress: true,
      note: 'N*O_[P]',
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return
    expect(message.keyboard).toBeUndefined()
    expect(message.markdown?.content).toContain('A\\*B\\_\\[C\\]')
    expect(message.markdown?.content).toContain('N\\*O\\_\\[P\\]')
  })
})

describe('renderRps', () => {
  it('人机进行中返回三个按钮，ID、载荷与权限只指向玩家', () => {
    const message = renderRps(makeRpsGame(), {
      now: NOW,
      balance: 990,
      interactive: true,
      viewerUserId: 'U1',
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    expect(message.text).toContain('猜拳 · 人机对局')
    expect(message.markdown?.content).toContain('## ✊ 猜拳 · 人机对局')
    const rows = message.keyboard?.content?.rows ?? []
    expect(rows).toHaveLength(1)
    const buttons = rows[0]?.buttons ?? []
    expect(buttons.map((item) => item.id)).toEqual(['rps_rock', 'rps_paper', 'rps_scissors'])
    const choices = ['rock', 'paper', 'scissors'] as const
    buttons.forEach((item, index) => {
      expect(item.action.data).toBe(`rps:${GAME_ID}:pve:${choices[index]}`)
      expect(item.action.permission).toEqual({ type: 0, specify_user_ids: ['U1'] })
      expect(item.render_data.visited_label).toBe('已出拳')
      expect(item.group_id).toBeUndefined()
    })
  })

  it('PK 等待阶段对 owner 隐藏加入按钮，对其他群友展示全员可点的 rps_join', () => {
    const game = makeRpsPvpGame({}, { phase: 'waiting_accept' })
    const owner = renderRps(game, { now: NOW, interactive: true, viewerUserId: 'U1' })
    expect(typeof owner).not.toBe('string')
    if (typeof owner === 'string') return
    expect(owner.text).toContain('猜拳 PK · 等待挑战者')
    expect(owner.keyboard).toBeUndefined()

    const other = renderRps(game, { now: NOW, interactive: true, viewerUserId: 'U2' })
    expect(typeof other).not.toBe('string')
    if (typeof other === 'string') return
    const rows = other.keyboard?.content?.rows ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0]?.buttons.map((item) => item.id)).toEqual(['rps_join'])
    expect(rows[0]?.buttons[0]?.action).toMatchObject({
      type: 1,
      data: `rps:${GAME_ID}:join`,
      permission: { type: 2 },
    })
  })

  it('PK 出拳阶段有上下两区共 6 个唯一按钮，权限分别指向双方', () => {
    const message = renderRps(makeRpsPvpGame(), {
      now: NOW,
      interactive: true,
      viewerUserId: 'U1',
    })
    expect(typeof message).not.toBe('string')
    if (typeof message === 'string') return

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('上方 · 测试玩家')
    expect(visibleText).toContain('下方 · 挑战者')
    const rows = message.keyboard?.content?.rows ?? []
    expect(rows.map((row) => row.buttons.length)).toEqual([3, 3])
    const buttons = rows.flatMap((row) => row.buttons)
    expect(buttons.map((item) => item.id)).toEqual([
      'rps_p1_rock', 'rps_p1_paper', 'rps_p1_scissors',
      'rps_p2_rock', 'rps_p2_paper', 'rps_p2_scissors',
    ])
    expect(new Set(buttons.map((item) => item.id)).size).toBe(6)
    rows.forEach((row, rowIndex) => {
      const slot = rowIndex === 0 ? 'p1' : 'p2'
      const userId = rowIndex === 0 ? 'U1' : 'U2'
      const choices = ['rock', 'paper', 'scissors'] as const
      row.buttons.forEach((item, choiceIndex) => {
        expect(item.action.data).toBe(`rps:${GAME_ID}:${slot}:${choices[choiceIndex]}`)
        expect(item.action.permission).toEqual({ type: 0, specify_user_ids: [userId] })
      })
    })
  })

  it('进行中不泄露已选手势，结算后展示双方手势并移除键盘', () => {
    const playing = makeRpsPvpGame({}, {
      players: [
        { id: 'U1', name: '测试玩家', choice: 'rock', payout: 0 },
        { id: 'U2', name: '挑战者', choice: null, payout: 0 },
      ],
    })
    const pending = renderRps(playing, { now: NOW, interactive: true, viewerUserId: 'U1' })
    expect(typeof pending).not.toBe('string')
    if (typeof pending === 'string') return
    const pendingText = `${pending.text}\n${pending.markdown?.content ?? ''}`
    expect(pendingText).toContain('已出拳')
    expect(pendingText).toContain('未出拳')
    expect(pendingText).not.toContain('✊ 石头')
    expect(pendingText).not.toContain('石头')
    expect(pending.keyboard?.content?.rows.map((row) => row.buttons.map((item) => item.id))).toEqual([
      ['rps_p2_rock', 'rps_p2_paper', 'rps_p2_scissors'],
    ])

    const finished = makeRpsPvpGame({
      status: 'finished',
      result: 'complete',
      version: 4,
      payout: 20,
      finished_at: NOW,
    }, {
      phase: 'finished',
      players: [
        { id: 'U1', name: '测试玩家', choice: 'rock', payout: 0 },
        { id: 'U2', name: '挑战者', choice: 'paper', payout: 20 },
      ],
      winnerId: 'U2',
    })
    const settlement = renderRps(finished, { now: NOW, interactive: true, viewerUserId: 'U1' })
    expect(typeof settlement).not.toBe('string')
    if (typeof settlement === 'string') return
    const settledText = `${settlement.text}\n${settlement.markdown?.content ?? ''}`
    expect(settledText).toContain('猜拳 · 结算')
    expect(settledText).toContain('✊ 石头')
    expect(settledText).toContain('✋ 布')
    expect(settledText).toContain('挑战者 获胜')
    expect(settlement.keyboard).toBeUndefined()
  })

  it('各阶段都显式返回 markdown.content 与无 Markdown 标记的 text', () => {
    const games = [
      makeRpsGame(),
      makeRpsPvpGame({}, { phase: 'waiting_accept' }),
      makeRpsPvpGame({
        status: 'finished',
        result: 'complete',
        payout: 20,
        finished_at: NOW,
      }, {
        phase: 'finished',
        players: [
          { id: 'U1', name: '测试玩家', choice: 'rock', payout: 0 },
          { id: 'U2', name: '挑战者', choice: 'paper', payout: 20 },
        ],
        winnerId: 'U2',
      }),
    ]
    for (const game of games) {
      const message = renderRps(game, { now: NOW, interactive: true, viewerUserId: 'U1' })
      expect(typeof message).not.toBe('string')
      if (typeof message === 'string') continue
      expect(typeof message.markdown?.content).toBe('string')
      expect(message.markdown?.content).not.toBe('')
      expect(message.markdown?.content).toContain('## ✊ 猜拳')
      expect(typeof message.text).toBe('string')
      expect(message.text).toContain('猜拳')
      expect(message.text).not.toMatch(/[*#`]/)
    }
  })
})

describe('renderHelp', () => {
  it('分别显示 21 点与刮刮卡的全群局间冷却', () => {
    const help = renderHelp({
      ...defaultConfig,
      blackjack_cooldown_seconds: 10,
      scratchcard_cooldown_seconds: 20,
    })
    expect(help).toContain('21 点局间冷却：10 秒（全群）')
    expect(help).toContain('刮刮卡局间冷却：20 秒（全群）')
    expect(help).not.toContain('🕒 局间冷却：')
  })

  it('显示刮刮卡命令、奖励概率、静默逐格操作与完成后结算规则', () => {
    const help = renderHelp(defaultConfig)
    expect(help).toContain('/刮刮卡')
    expect(help).toContain('/刮刮卡 状态')
    expect(help).toContain('+30 1%、+10 3%、+5 10%')
    expect(help).toContain('每张 10 筹码')
    expect(help).toContain('300 秒未操作自动刮完')
    expect(help).toContain('逐格点击静默更新，9 格全部完成后统一结算')
    expect(help).toContain('与 21 点共享全群活跃局')
  })

  it('显示猜拳命令、PK 规则、隐藏选择与超时退款规则', () => {
    const help = renderHelp({
      ...defaultConfig,
      rps_cost: 15,
      rps_timeout_seconds: 90,
      rps_cooldown_seconds: 12,
    })
    expect(help).toContain('/猜拳 — 与机器人猜拳')
    expect(help).toContain('/猜拳 石头|剪刀|布')
    expect(help).toContain('/猜拳 pk')
    expect(help).toContain('/猜拳 状态')
    expect(help).toContain('猜拳规则：')
    expect(help).toContain('石头胜剪刀，剪刀胜布，布胜石头；相同为平局')
    expect(help).toContain('PK 由其他群友点击加入，双方分别出拳后统一结算')
    expect(help).toContain('一方出拳即锁定，结算前不展示选择')
    expect(help).toContain('超时全额退还已扣筹码')
    expect(help).toContain('与 21 点、刮刮卡共享全群活跃局')
    expect(help).toContain('单人固定 15 筹码')
    expect(help).toContain('90 秒超时全额退款')
    expect(help).toContain('猜拳局间冷却：12 秒（全群）')
  })

  it('关闭筹码时不显示成本或免费规则', () => {
    const help = renderHelp({ ...defaultConfig, chips_enabled: false })
    expect(help).not.toContain('刮刮卡：当前免费')
    expect(help).not.toContain('刮刮卡：每张 10 筹码')
    expect(help).not.toContain('免费局')
    expect(help).not.toContain('奖金仅展示')
  })
})

describe('escapeMarkdown', () => {
  it('转义昵称中的 Markdown 控制字符', () => {
    expect(escapeMarkdown('A*B_[C]`D`')).toBe('A\\*B\\_\\[C\\]\\`D\\`')
  })
})
