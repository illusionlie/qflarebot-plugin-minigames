import type { OutgoingMessage } from '@qqbot/sdk'
import { createMockContext, createMockSession, runButton, runCommand } from '@qqbot/sdk/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dealBlackjack, initialOutcome } from '../src/blackjack.js'
import type { RandomSource } from '../src/cards.js'
import { defaultConfig, type Config } from '../src/config.js'
import plugin from '../src/index.js'
import { groupMemberNameEvent, rpsButton } from '../src/commands.js'
import {
  applyBlackjackAction,
  getActiveGame,
  initSchema,
  latestGame,
  startBlackjack,
  type RpsGame,
} from '../src/store.js'
import type { RpsChoice } from '../src/rps.js'
import { startScratchcard } from '../src/scratchcard-store.js'
import { createSqliteDb, type SqliteTestDB } from './sqlite.js'

function textOf(message: OutgoingMessage | undefined): string {
  if (typeof message === 'string') return message
  return message?.text ?? ''
}

function seededRandom(seed: number): RandomSource {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
}

function nonNaturalRandom(): RandomSource {
  for (let seed = 1; seed < 200; seed += 1) {
    if (initialOutcome(dealBlackjack(seededRandom(seed))) === null) return seededRandom(seed)
  }
  throw new Error('找不到非天牌测试随机源')
}

describe('minigames commands and buttons', () => {
  let harness: SqliteTestDB

  beforeEach(async () => {
    harness = createSqliteDb()
    await initSchema(harness.db)
  })

  afterEach(() => {
    harness.close()
  })

  function options(config: Config = defaultConfig) {
    return { db: harness.db, config }
  }

  function session(userId = 'U1', userName = '测试玩家') {
    return { scene: 'group' as const, targetId: 'G1', userId, userName }
  }

  async function startTestScratchcard(
    config: Config = { ...defaultConfig, chips_enabled: false },
    now = Date.now(),
    groupId = 'G1',
  ) {
    const result = await startScratchcard(
      harness.db,
      config,
      { groupId, userId: 'U1', userName: '测试玩家' },
      now,
      () => 0,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('测试刮刮卡未开始')
    return result.game
  }

  function scratchPayload(gameId: string, version: number, cellIndex: number): string {
    return `sc:${gameId}:${version}:${cellIndex}`
  }

  function currentScratchPayload(gameId: string, cellIndex: number): string {
    return `sc:${gameId}:${cellIndex}`
  }

  const rpsChoices = ['rock', 'paper', 'scissors'] as const

  function rpsPayload(gameId: string, slot: 'pve' | 'p1' | 'p2', choice: RpsChoice): string {
    return `rps:${gameId}:${slot}:${choice}`
  }

  async function activeRpsGame(groupId = 'G1'): Promise<RpsGame> {
    const game = await getActiveGame(harness.db, groupId)
    expect(game?.game_type).toBe('rps')
    if (!game || game.game_type !== 'rps') throw new Error('测试猜拳牌局未开始')
    return game
  }

  async function startJoinedRpsPvp(config: Config = { ...defaultConfig, chips_enabled: false }) {
    await runCommand(plugin, '猜拳 pk', '', { session: session(), ctx: options(config) })
    const waiting = await activeRpsGame()
    const joined = await runButton(plugin, 'rps_join', `rps:${waiting.game_id}:join`, {
      session: session('U2', '挑战者'),
      ctx: options(config),
    })
    expect(joined.code).toBeUndefined()
    expect(joined.session.replies).toHaveLength(1)
    expect(joined.session.sent).toHaveLength(0)
    return { waiting, joined, game: await activeRpsGame() }
  }

  it('只允许在群聊中使用游戏命令', async () => {
    const result = await runCommand(plugin, '21点', '', {
      session: { scene: 'c2c', targetId: 'U1', userId: 'U1' },
      ctx: options(),
    })
    expect(textOf(result.replies[0])).toContain('只能在群里')
  })

  it('0 筹码不能开局，提示先签到', async () => {
    const result = await runCommand(plugin, '21点', '', { session: session(), ctx: options() })
    expect(textOf(result.replies[0])).toContain('筹码不足')
    expect(await getActiveGame(harness.db, 'G1')).toBeNull()
  })

  it('签到发放筹码，冷却期间不能重复领取', async () => {
    const first = await runCommand(plugin, '签到', '', { session: session(), ctx: options() })
    expect(textOf(first.replies[0])).toContain('获得 100 筹码')
    expect(textOf(first.replies[0])).toContain('当前余额：100')

    const second = await runCommand(plugin, '签到', '', { session: session(), ctx: options() })
    expect(textOf(second.replies[0])).toContain('还没到签到时间')
  })

  it('筹码与签到记录按群隔离', async () => {
    await runCommand(plugin, '签到', '', { session: session(), ctx: options() })
    const otherGroup = await runCommand(plugin, '筹码', '', {
      session: { ...session(), targetId: 'G2' },
      ctx: options(),
    })
    expect(textOf(otherGroup.replies[0])).toContain('余额：0')
    expect(textOf(otherGroup.replies[0])).toContain('还未签到')
  })

  it('关闭筹码后新局免费且不写筹码流水', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const result = await runCommand(plugin, '21点', '999', { session: session(), ctx: options(config) })
    expect(textOf(result.replies[0])).toContain('21点')
    expect(textOf(result.replies[0])).not.toContain('免费局')
    expect(textOf(result.replies[0])).not.toContain('你的余额')
    expect(await harness.db.all('SELECT * FROM {chip_ledger}')).toEqual([])
  })

  it('空群状态与帮助命令给出可操作提示', async () => {
    const status = await runCommand(plugin, '21点 状态', '', { session: session(), ctx: options() })
    expect(textOf(status.replies[0])).toContain('还没有 21 点记录')

    const help = await runCommand(plugin, '小游戏帮助', '', { session: session(), ctx: options() })
    expect(textOf(help.replies[0])).toContain('/21点')
    expect(textOf(help.replies[0])).toContain('/猜拳')
    expect(textOf(help.replies[0])).toContain('/猜拳 pk')
    expect(textOf(help.replies[0])).toContain('猜拳规则')
    expect(textOf(help.replies[0])).toContain('石头胜剪刀，剪刀胜布，布胜石头')
    expect(textOf(help.replies[0])).toContain('/签到')
  })

  it('昵称缓存表缺失时命令仍正常执行', async () => {
    await harness.db.exec('DROP TABLE {member_names}')
    const result = await runCommand(plugin, '猜拳 状态', '', { session: session(), ctx: options() })
    expect(textOf(result.replies[0])).toContain('还没有猜拳记录')
  })

  it('牌局结束后命令提示全群局间冷却', async () => {
    const config = { ...defaultConfig, chips_enabled: false, blackjack_cooldown_seconds: 10 }
    const now = Date.now()
    const started = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      now,
      nonNaturalRandom(),
    )
    expect(started.ok).toBe(true)
    if (!started.ok || started.game.status !== 'playing') throw new Error('测试牌局未开始')

    const finished = await applyBlackjackAction(harness.db, config, {
      groupId: 'G1',
      userId: 'U1',
      gameId: started.game.game_id,
      expectedVersion: started.game.version,
      action: 'stand',
    }, now + 1)
    expect(finished.ok).toBe(true)

    const next = await runCommand(plugin, '21点', '', { session: session(), ctx: options(config) })
    expect(textOf(next.replies[0])).toContain('局间冷却')
    expect(textOf(next.replies[0])).toContain('10 秒')
  })

  it('按钮校验群内开局者，旧版本按钮只展示结果不再结算', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const now = Date.now()
    const started = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      now,
      nonNaturalRandom(),
    )
    expect(started.ok).toBe(true)
    if (!started.ok || started.game.status !== 'playing') throw new Error('测试牌局未开始')

    const data = `bj:${started.game.game_id}:${started.game.version}:stand`
    const denied = await runButton(plugin, 'bj_stand', data, {
      session: session('U2', '其他人'),
      ctx: options(config),
    })
    expect(denied.code).toBe(4)

    const malformed = await runButton(plugin, 'bj_stand', 'bad-payload', {
      session: session(),
      ctx: options(config),
    })
    expect(malformed.code).toBe(1)

    const finished = await runButton(plugin, 'bj_stand', data, {
      session: session(),
      ctx: options(config),
    })
    expect(finished.session.replies).toHaveLength(1)
    expect(textOf(finished.session.replies[0])).toContain('21点')

    const repeated = await runButton(plugin, 'bj_stand', data, {
      session: session(),
      ctx: options(config),
    })
    expect(textOf(repeated.session.replies[0])).toContain('旧按钮不会再次结算')
    expect(await harness.db.all('SELECT * FROM {chip_ledger}')).toEqual([])
  })

  it('刮刮卡命令只允许群聊且拒绝多余参数', async () => {
    const direct = await runCommand(plugin, '刮刮卡', '', {
      session: { scene: 'c2c', targetId: 'U1', userId: 'U1' },
      ctx: options(),
    })
    expect(textOf(direct.replies[0])).toContain('只能在群里')

    const extra = await runCommand(plugin, '刮刮卡', '10', {
      session: session(),
      ctx: options(),
    })
    expect(textOf(extra.replies[0])).toContain('不带参数')
    expect(await getActiveGame(harness.db, 'G1')).toBeNull()
  })

  it('刮刮卡余额不足时拒绝创建牌局', async () => {
    const result = await runCommand(plugin, '刮刮卡', '', {
      session: session(),
      ctx: options(),
    })
    expect(textOf(result.replies[0])).toContain('筹码不足')
    expect(await getActiveGame(harness.db, 'G1')).toBeNull()
  })

  it('关闭筹码时初始消息不显示免费提示或资金数据', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const result = await runCommand(plugin, '刮刮卡', '', {
      session: session(),
      ctx: options(config),
    })
    const text = textOf(result.replies[0])
    expect(text).toContain('刮刮卡 · 进行中')
    expect(text).not.toContain('免费局')
    expect(text).not.toContain('奖金仅展示')
    expect(text).not.toContain('成本')
    expect(text).not.toContain('余额')
    expect(text).not.toContain('累计奖金')
    expect(text).not.toContain('净收益')
  })

  it('刮刮卡别名可开局，初始消息简洁且状态别名显示进度', async () => {
    const config = { ...defaultConfig }
    await runCommand(plugin, '签到', '', { session: session(), ctx: options(config) })
    const started = await runCommand(plugin, 'scratchcard', '', {
      session: session(),
      ctx: options(config),
    })
    const message = started.replies[0]
    if (!message) throw new Error('缺少刮刮卡开局消息')
    expect(textOf(message)).toContain('刮刮卡 · 进行中')
    expect(textOf(message)).toContain('成本：10')
    expect(textOf(message)).toContain('你的余额：90')
    expect(textOf(message)).not.toContain('进度')
    expect(textOf(message)).not.toContain('累计奖金')
    expect(textOf(message)).not.toContain('净收益')
    expect(textOf(message)).not.toContain('剩余时间')
    expect(textOf(message)).not.toContain('│')
    if (typeof message === 'string') throw new Error('刮刮卡应返回键盘消息')
    expect(message.keyboard?.content?.rows).toHaveLength(3)

    const status = await runCommand(plugin, 'scratchcard status', '', {
      session: session(),
      ctx: options(config),
    })
    expect(textOf(status.replies[0])).toContain('进度：0/9')
    expect(textOf(status.replies[0])).toContain('累计奖金：0')
  })

  it('21 点与刮刮卡共享活跃局，忙碌时按实际游戏类型渲染', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const blackjack = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      Date.now(),
      nonNaturalRandom(),
    )
    expect(blackjack.ok).toBe(true)

    const scratchBusy = await runCommand(plugin, '刮刮卡', '', {
      session: session('U2', '其他人'),
      ctx: options(config),
    })
    expect(textOf(scratchBusy.replies[0])).toContain('21点 · 进行中')
    expect(textOf(scratchBusy.replies[0])).toContain('已有游戏正在进行')
    expect(await latestGame(harness.db, 'G1', 'scratchcard')).toBeNull()

    await startTestScratchcard(config, Date.now(), 'G2')
    const blackjackBusy = await runCommand(plugin, '21点', '', {
      session: { ...session(), targetId: 'G2' },
      ctx: options(config),
    })
    expect(textOf(blackjackBusy.replies[0])).toContain('刮刮卡 · 进行中')
    expect(textOf(blackjackBusy.replies[0])).toContain('进度：0/9')
    expect(textOf(blackjackBusy.replies[0])).toContain('你已有一局正在进行')
  })

  it('刮刮卡状态不会误显示本群最近的 21 点', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      Date.now(),
      nonNaturalRandom(),
    )
    const status = await runCommand(plugin, '刮刮卡 状态', '', {
      session: session(),
      ctx: options(config),
    })
    expect(textOf(status.replies[0])).toContain('还没有刮刮卡记录')
  })

  it('21 点状态不会误显示本群最近的刮刮卡', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await startTestScratchcard(config)
    const status = await runCommand(plugin, '21点 状态', '', {
      session: session(),
      ctx: options(config),
    })
    expect(textOf(status.replies[0])).toContain('还没有 21 点记录')
    expect(textOf(status.replies[0])).not.toContain('刮刮卡')
  })

  it('刮刮卡按钮拒绝损坏载荷、版本与格子不一致的数据', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(config)
    const malformed = [
      'bad-payload',
      `bj:${game.game_id}:1:0`,
      `sc:${game.game_id}:1`,
      `sc:${game.game_id}:1:0:extra`,
      'sc:not-uuid:1:0',
      'sc:------------------------------------:1:0',
      `sc:${game.game_id}:0:0`,
      `sc:${game.game_id}:-1:0`,
      `sc:${game.game_id}:1.5:0`,
      `sc:${game.game_id}:9007199254740992:0`,
      `sc:${game.game_id}:1:9`,
      `sc:${game.game_id}:1:-1`,
      `${scratchPayload(game.game_id, 1, 0)}${'x'.repeat(30)}`,
    ]
    for (const data of malformed) {
      const result = await runButton(plugin, 'sc_cell_0', data, {
        session: session(),
        ctx: options(config),
      })
      expect(result.code).toBe(1)
    }

    const mismatch = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(game.game_id, 1, 1),
      { session: session(), ctx: options(config) },
    )
    expect(mismatch.code).toBe(1)

    const currentMismatch = await runButton(
      plugin,
      'sc_cell_0',
      currentScratchPayload(game.game_id, 1),
      { session: session(), ctx: options(config) },
    )
    expect(currentMismatch.code).toBe(1)
  })

  it('刮刮卡按钮校验群聊、群与开局者身份', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(config)
    const data = scratchPayload(game.game_id, game.version, 0)

    const direct = await runButton(plugin, 'sc_cell_0', data, {
      session: { scene: 'c2c', targetId: 'U1', userId: 'U1' },
      ctx: options(config),
    })
    expect(direct.code).toBe(4)

    const crossGroup = await runButton(plugin, 'sc_cell_0', data, {
      session: { ...session(), targetId: 'G2' },
      ctx: options(config),
    })
    expect(crossGroup.code).toBe(4)

    const otherUser = await runButton(plugin, 'sc_cell_0', data, {
      session: session('U2', '其他人'),
      ctx: options(config),
    })
    expect(otherUser.code).toBe(4)
  })

  it('按钮回调拒绝错误游戏类型', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const blackjack = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      Date.now(),
      nonNaturalRandom(),
    )
    expect(blackjack.ok).toBe(true)
    if (!blackjack.ok) throw new Error('测试 21 点未开始')

    const scratchOnBlackjack = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(blackjack.game.game_id, blackjack.game.version, 0),
      { session: session(), ctx: options(config) },
    )
    expect(scratchOnBlackjack.code).toBe(1)

    const scratch = await startTestScratchcard(config, Date.now(), 'G2')
    const blackjackOnScratch = await runButton(
      plugin,
      'bj_stand',
      `bj:${scratch.game_id}:${scratch.version}:stand`,
      { session: { ...session(), targetId: 'G2' }, ctx: options(config) },
    )
    expect(blackjackOnScratch.code).toBe(1)
  })

  it('新三段载荷有效，重复格静默且不回复或主动发送', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(config)
    const data = currentScratchPayload(game.game_id, 0)
    const first = await runButton(plugin, 'sc_cell_0', data, {
      session: session(),
      ctx: options(config),
    })
    expect(first.code).toBeUndefined()
    expect(first.session.replies).toHaveLength(0)
    expect(first.session.sent).toHaveLength(0)

    const repeated = await runButton(plugin, 'sc_cell_0', data, {
      session: session(),
      ctx: options(config),
    })
    expect(repeated.code).toBe(3)
    expect(repeated.session.replies).toHaveLength(0)
    expect(repeated.session.sent).toHaveLength(0)
    expect(await latestGame(harness.db, 'G1', 'scratchcard')).toMatchObject({
      status: 'playing',
      version: 2,
    })
  })

  it('前八步既不回复也不主动发送，第九步只发一条结算消息', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await startTestScratchcard(config)
    let completedReplies = 0
    let completedSent = 0

    for (let index = 0; index < 9; index += 1) {
      const current = await latestGame(harness.db, 'G1', 'scratchcard')
      if (!current || current.game_type !== 'scratchcard') throw new Error('缺少刮刮卡')
      const result = await runButton(
        plugin,
        `sc_cell_${index}`,
        currentScratchPayload(current.game_id, index),
        { session: session(), ctx: options(config) },
      )
      if (index < 8) {
        expect(result.code).toBeUndefined()
        expect(result.session.replies).toHaveLength(0)
        expect(result.session.sent).toHaveLength(0)
      } else {
        completedReplies = result.session.replies.length
        completedSent = result.session.sent.length
        expect(textOf(result.session.replies[0])).toContain('刮刮卡 · 已完成')
        expect(textOf(result.session.replies[0])).toContain('进度：9/9')
      }
    }

    expect(completedReplies + completedSent).toBe(1)
    expect(await latestGame(harness.db, 'G1', 'scratchcard')).toMatchObject({
      status: 'finished',
      result: 'complete',
    })
  })

  it('兼容旧四段载荷，九格结束后终局旧按钮静默且不再次结算', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await startTestScratchcard(config)
    let lastPayload = ''

    for (let index = 0; index < 9; index += 1) {
      const current = await latestGame(harness.db, 'G1', 'scratchcard')
      if (!current || current.game_type !== 'scratchcard') throw new Error('缺少刮刮卡')
      lastPayload = index === 0
        ? scratchPayload(current.game_id, current.version, index)
        : currentScratchPayload(current.game_id, index)
      const result = await runButton(plugin, `sc_cell_${index}`, lastPayload, {
        session: session(),
        ctx: options(config),
      })
      if (index < 8) {
        expect(result.session.replies).toHaveLength(0)
        expect(result.session.sent).toHaveLength(0)
      } else {
        expect(result.session.replies).toHaveLength(1)
        expect(result.session.sent).toHaveLength(0)
        expect(textOf(result.session.replies[0])).toContain('刮刮卡 · 已完成')
      }
    }

    const finished = await latestGame(harness.db, 'G1', 'scratchcard')
    expect(finished?.status).toBe('finished')
    expect(finished?.result).toBe('complete')

    const repeated = await runButton(plugin, 'sc_cell_8', lastPayload, {
      session: session(),
      ctx: options(config),
    })
    expect(repeated.code).toBe(3)
    expect(repeated.session.replies).toHaveLength(0)
    expect(repeated.session.sent).toHaveLength(0)
  })

  it('/猜拳无参数返回三个按钮，按钮 ID 与权限只指向开局者', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const result = await runCommand(plugin, '猜拳', '', { session: session(), ctx: options(config) })
    expect(result.replies).toHaveLength(1)
    expect(result.sent).toHaveLength(0)

    const message = result.replies[0]
    if (!message || typeof message === 'string') throw new Error('猜拳应返回键盘消息')
    expect(message.markdown?.content).toContain('## ✊ 猜拳 · 人机对局')
    expect(message.text).toContain('猜拳 · 人机对局')
    expect(message.text).not.toMatch(/[*#`]/)

    const rows = message.keyboard?.content?.rows ?? []
    expect(rows).toHaveLength(1)
    const buttons = rows[0]?.buttons ?? []
    expect(buttons.map((item) => item.id)).toEqual(['rps_rock', 'rps_paper', 'rps_scissors'])
    buttons.forEach((item) => {
      expect(item.action.permission).toEqual({ type: 0, specify_user_ids: ['U1'] })
      expect(item.render_data.visited_label).toBe('已出拳')
      expect(item.group_id).toBeUndefined()
    })

    const game = await activeRpsGame()
    buttons.forEach((item, index) => {
      expect(item.action.data).toBe(rpsPayload(game.game_id, 'pve', rpsChoices[index]!))
    })
    expect(game).toMatchObject({ status: 'playing', version: 1 })
    expect(game.state).toMatchObject({ mode: 'pve', phase: 'waiting_choices', botChoice: null })
  })

  it.each([
    { arg: '石头', choice: 'rock', label: '石头', emoji: '✊' },
    { arg: '剪刀', choice: 'scissors', label: '剪刀', emoji: '✌️' },
    { arg: '布', choice: 'paper', label: '布', emoji: '✋' },
    { arg: '✊', choice: 'rock', label: '石头', emoji: '✊' },
    { arg: '✌️', choice: 'scissors', label: '剪刀', emoji: '✌️' },
    { arg: '✋', choice: 'paper', label: '布', emoji: '✋' },
  ] as const)('/猜拳 $arg 直接结算并展示双方手势', async ({ arg, choice, label, emoji }) => {
    const config = { ...defaultConfig, chips_enabled: false }
    const result = await runCommand(plugin, '猜拳', arg, { session: session(), ctx: options(config) })
    expect(result.replies).toHaveLength(1)
    expect(result.sent).toHaveLength(0)

    const message = result.replies[0]
    if (!message || typeof message === 'string') throw new Error('猜拳结算应返回消息对象')
    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(message.markdown?.content).toContain('## ✊ 猜拳 · 结算')
    expect(visibleText).toContain(`${emoji} ${label}`)
    expect(visibleText).toMatch(/你赢了|机器人赢了|平局/)
    expect(message.keyboard).toBeUndefined()

    const game = await latestGame(harness.db, 'G1', 'rps')
    expect(game).toMatchObject({ game_type: 'rps', status: 'finished', result: 'complete', version: 2 })
    if (!game || game.game_type !== 'rps') throw new Error('缺少猜拳结算牌局')
    expect(game.state.phase).toBe('finished')
    expect(game.state.players[0]?.choice).toBe(choice)
    expect(game.state.botChoice).not.toBeNull()
    expect(await getActiveGame(harness.db, 'G1')).toBeNull()

    const status = await runCommand(plugin, '猜拳 状态', '', { session: session(), ctx: options(config) })
    expect(textOf(status.replies[0])).toContain('猜拳 · 结算')
    expect(textOf(status.replies[0])).toContain(`${emoji} ${label}`)
  })

  it('/猜拳 pk 初始消息直接提供 rps_join，其他群友状态消息也保留加入按钮', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const created = await runCommand(plugin, '猜拳 pk', '', { session: session(), ctx: options(config) })
    expect(created.replies).toHaveLength(1)
    const ownerMessage = created.replies[0]
    if (!ownerMessage || typeof ownerMessage === 'string') throw new Error('猜拳 PK 应返回消息对象')
    expect(ownerMessage.text).toContain('猜拳 PK · 等待挑战者')
    expect(ownerMessage.keyboard?.content?.rows[0]?.buttons.map((item) => item.id)).toEqual(['rps_join'])

    const game = await activeRpsGame()
    const otherStatus = await runCommand(plugin, '猜拳 状态', '', {
      session: session('U2', '挑战者'),
      ctx: options(config),
    })
    expect(otherStatus.replies).toHaveLength(1)
    const statusMessage = otherStatus.replies[0]
    if (!statusMessage || typeof statusMessage === 'string') throw new Error('猜拳状态应返回键盘消息')
    expect(statusMessage.text).toContain('点击加入按钮即可参加这局 PK')
    const rows = statusMessage.keyboard?.content?.rows ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0]?.buttons.map((item) => item.id)).toEqual(['rps_join'])
    expect(rows[0]?.buttons[0]?.action).toMatchObject({
      type: 1,
      data: `rps:${game.game_id}:join`,
      permission: { type: 2 },
    })

    const busyOther = await runCommand(plugin, '猜拳', '', {
      session: session('U2', '挑战者'),
      ctx: options(config),
    })
    const busyMessage = busyOther.replies[0]
    if (!busyMessage || typeof busyMessage === 'string') throw new Error('忙碌局应返回键盘消息')
    expect(busyMessage.text).toContain('猜拳 PK · 等待挑战者')
    expect(busyMessage.keyboard?.content?.rows[0]?.buttons.map((item) => item.id)).toEqual(['rps_join'])

    const selfJoin = await runButton(plugin, 'rps_join', `rps:${game.game_id}:join`, {
      session: session(),
      ctx: options(config),
    })
    expect(selfJoin.code).toBe(4)
    expect(selfJoin.session.replies).toHaveLength(0)
    expect(selfJoin.session.sent).toHaveLength(0)
  })

  it('按钮回调缺少昵称时查询群成员接口，并沿用查询结果显示上下方与结算名称', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await runCommand(plugin, '猜拳 pk', '', { session: session(), ctx: options(config) })
    const waiting = await activeRpsGame()
    let memberCalls = 0
    const ctx = createMockContext(plugin, options(config))
    ctx.api.group.member = async (groupId: string, userId: string) => {
      memberCalls += 1
      expect(groupId).toBe('G1')
      expect(userId).toBe('U2')
      return {
        member_openid: userId,
        username: '接口返回昵称',
        member_role: 'member',
        bot: false,
        joined_at: '',
      }
    }
    const buttonData = `rps:${waiting.game_id}:join`
    const joinSession = createMockSession({
      scene: 'group',
      targetId: 'G1',
      userId: 'U2',
      userName: '',
      interaction: { buttonId: 'rps_join', buttonData },
    })
    const code = await rpsButton({
      session: joinSession,
      ctx,
      interaction: joinSession.interaction!,
      buttonId: 'rps_join',
      buttonData,
    })
    expect(memberCalls).toBe(1)
    expect(code).toBeUndefined()
    expect(textOf(joinSession.replies[0])).toContain('下方：接口返回昵称')
    expect((await activeRpsGame()).state.players[1]?.name).toBe('接口返回昵称')

    await runButton(plugin, 'rps_p1_rock', rpsPayload(waiting.game_id, 'p1', 'rock'), {
      session: session(),
      ctx: options(config),
    })
    const settled = await runButton(plugin, 'rps_p2_paper', rpsPayload(waiting.game_id, 'p2', 'paper'), {
      session: session('U2', ''),
      ctx: options(config),
    })
    expect(textOf(settled.session.replies[0])).toContain('下方：接口返回昵称')
    expect(textOf(settled.session.replies[0])).toContain('接口返回昵称 获胜')
  })

  it('群消息缓存昵称后，按钮加入优先使用缓存且不依赖成员接口', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const cacheCtx = createMockContext(plugin, options(config))
    const cacheSession = createMockSession({
      scene: 'group',
      targetId: 'G1',
      userId: 'U2',
      userName: 'QQ昵称',
      groupNickname: '缓存群昵称',
    })
    await groupMemberNameEvent({ session: cacheSession, ctx: cacheCtx })

    await runCommand(plugin, '猜拳 pk', '', { session: session(), ctx: options(config) })
    const waiting = await activeRpsGame()
    const ctx = createMockContext(plugin, options(config))
    let memberCalls = 0
    ctx.api.group.member = async () => {
      memberCalls += 1
      throw new Error('mock permission denied')
    }
    const buttonData = `rps:${waiting.game_id}:join`
    const joinSession = createMockSession({
      scene: 'group',
      targetId: 'G1',
      userId: 'U2',
      userName: '',
      interaction: { buttonId: 'rps_join', buttonData },
    })
    const code = await rpsButton({
      session: joinSession,
      ctx,
      interaction: joinSession.interaction!,
      buttonId: 'rps_join',
      buttonData,
    })

    expect(code).toBeUndefined()
    expect(memberCalls).toBe(0)
    expect(textOf(joinSession.replies[0])).toContain('下方：缓存群昵称')
    expect((await activeRpsGame()).state.players[1]?.name).toBe('缓存群昵称')
  })

  it('无昵称缓存且成员接口失败时回退为群友加 OpenID 后四位', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await runCommand(plugin, '猜拳 pk', '', { session: session(), ctx: options(config) })
    const waiting = await activeRpsGame()
    const ctx = createMockContext(plugin, options(config))
    ctx.api.group.member = async () => {
      throw new Error('mock permission denied')
    }
    const buttonData = `rps:${waiting.game_id}:join`
    const joinSession = createMockSession({
      scene: 'group',
      targetId: 'G1',
      userId: 'member-openid-1234',
      userName: '',
      interaction: { buttonId: 'rps_join', buttonData },
    })
    const code = await rpsButton({
      session: joinSession,
      ctx,
      interaction: joinSession.interaction!,
      buttonId: 'rps_join',
      buttonData,
    })

    expect(code).toBeUndefined()
    expect(textOf(joinSession.replies[0])).toContain('下方：群友1234')
    expect(textOf(joinSession.replies[0])).not.toContain('<@')
    expect((await activeRpsGame()).state.players[1]?.name).toBe('群友1234')
  })

  it('加入后新消息有上下两区共 6 个唯一按钮，权限分别指向双方', async () => {
    const { joined, game } = await startJoinedRpsPvp()
    const message = joined.session.replies[0]
    if (!message || typeof message === 'string') throw new Error('加入后应返回键盘消息')

    const visibleText = `${message.text}\n${message.markdown?.content ?? ''}`
    expect(visibleText).toContain('上方：测试玩家')
    expect(visibleText).toContain('下方：挑战者')
    expect(message.markdown?.content).toContain('**上方：测试玩家**')
    expect(message.markdown?.content).toContain('**下方：挑战者**')
    const text = message.text ?? ''
    expect(text.indexOf('双方已就位')).toBeLessThan(text.indexOf('上方：'))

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
      row.buttons.forEach((item, choiceIndex) => {
        expect(item.action.permission).toEqual({ type: 0, specify_user_ids: [userId] })
        expect(item.action.data).toBe(rpsPayload(game.game_id, slot, rpsChoices[choiceIndex]!))
        expect(item.group_id).toBeUndefined()
      })
    })
  })

  it('第一人出拳静默，第二人出拳只发一条结算消息', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const { game } = await startJoinedRpsPvp(config)
    const first = await runButton(plugin, 'rps_p1_rock', rpsPayload(game.game_id, 'p1', 'rock'), {
      session: session(),
      ctx: options(config),
    })
    expect(first.code).toBeUndefined()
    expect(first.session.replies).toHaveLength(0)
    expect(first.session.sent).toHaveLength(0)
    expect(await activeRpsGame()).toMatchObject({ status: 'playing', version: 3 })

    const status = await runCommand(plugin, '猜拳 状态', '', { session: session(), ctx: options(config) })
    const statusText = `${textOf(status.replies[0])}\n${typeof status.replies[0] === 'string' ? '' : status.replies[0]?.markdown?.content ?? ''}`
    expect(statusText).toContain('已出拳')
    expect(statusText).toContain('未出拳')
    expect(statusText).not.toContain('✊ 石头')

    const second = await runButton(plugin, 'rps_p2_paper', rpsPayload(game.game_id, 'p2', 'paper'), {
      session: session('U2', '挑战者'),
      ctx: options(config),
    })
    expect(second.code).toBeUndefined()
    expect(second.session.replies).toHaveLength(1)
    expect(second.session.sent).toHaveLength(0)
    const settlement = second.session.replies[0]
    if (!settlement || typeof settlement === 'string') throw new Error('猜拳结算应返回消息对象')
    const visibleText = `${settlement.text}\n${settlement.markdown?.content ?? ''}`
    expect(settlement.markdown?.content).toContain('## ✊ 猜拳 · 结算')
    expect(visibleText).toContain('✊ 石头')
    expect(visibleText).toContain('✋ 布')
    expect(visibleText).toContain('挑战者 获胜')
    expect(settlement.keyboard).toBeUndefined()
    expect(await latestGame(harness.db, 'G1', 'rps')).toMatchObject({
      status: 'finished', result: 'complete', version: 4,
    })
  })

  it('猜拳按钮拒绝损坏载荷、错误 slot 与错误游戏类型', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const { game } = await startJoinedRpsPvp(config)
    const malformed: Array<[string, string]> = [
      ['rps_join', 'bad-payload'],
      ['rps_join', 'rps:not-uuid:join'],
      ['rps_join', `rps:${game.game_id}:join:extra`],
      ['rps_p1_rock', `rps:${game.game_id}:p2:rock`],
      ['rps_rock', rpsPayload(game.game_id, 'pve', 'rock')],
      ['rps_p1_rock', `bj:${game.game_id}:p1:rock`],
      ['rps_p1_rock', `${rpsPayload(game.game_id, 'p1', 'rock')}:extra`],
    ]
    for (const [buttonId, data] of malformed) {
      const result = await runButton(plugin, buttonId, data, { session: session(), ctx: options(config) })
      expect(result.code).toBe(1)
      expect(result.session.replies).toHaveLength(0)
      expect(result.session.sent).toHaveLength(0)
    }

    const blackjack = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G2', userId: 'U1', userName: '测试玩家' },
      Date.now(),
      nonNaturalRandom(),
    )
    expect(blackjack.ok).toBe(true)
    if (!blackjack.ok) throw new Error('测试 21 点未开始')
    const wrongType = await runButton(
      plugin,
      'rps_rock',
      rpsPayload(blackjack.game.game_id, 'pve', 'rock'),
      { session: { ...session(), targetId: 'G2' }, ctx: options(config) },
    )
    expect(wrongType.code).toBe(1)
    expect(wrongType.session.replies).toHaveLength(0)
    expect(wrongType.session.sent).toHaveLength(0)
    expect(await activeRpsGame()).toMatchObject({ version: 2 })
  })

  it('猜拳按钮拒绝跨群、越权、私聊与抢占对方 slot', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const { game } = await startJoinedRpsPvp(config)
    const data = rpsPayload(game.game_id, 'p1', 'rock')

    const crossGroup = await runButton(plugin, 'rps_p1_rock', data, {
      session: { ...session(), targetId: 'G2' },
      ctx: options(config),
    })
    expect(crossGroup.code).toBe(4)

    const outsider = await runButton(plugin, 'rps_p1_rock', data, {
      session: session('U3', '旁观者'),
      ctx: options(config),
    })
    expect(outsider.code).toBe(4)

    const direct = await runButton(plugin, 'rps_p1_rock', data, {
      session: { scene: 'c2c', targetId: 'U1', userId: 'U1', userName: '测试玩家' },
      ctx: options(config),
    })
    expect(direct.code).toBe(4)

    const wrongSide = await runButton(plugin, 'rps_p2_rock', rpsPayload(game.game_id, 'p2', 'rock'), {
      session: session(),
      ctx: options(config),
    })
    expect(wrongSide.code).toBe(4)

    for (const result of [crossGroup, outsider, direct, wrongSide]) {
      expect(result.session.replies).toHaveLength(0)
      expect(result.session.sent).toHaveLength(0)
    }
    expect(await activeRpsGame()).toMatchObject({ version: 2 })
  })

  it('猜拳重复、旧加入与终局旧按钮静默返回终局 ACK', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const { game } = await startJoinedRpsPvp(config)
    const firstData = rpsPayload(game.game_id, 'p1', 'rock')
    const first = await runButton(plugin, 'rps_p1_rock', firstData, {
      session: session(),
      ctx: options(config),
    })
    expect(first.code).toBeUndefined()
    expect(first.session.replies).toHaveLength(0)

    const repeated = await runButton(plugin, 'rps_p1_rock', firstData, {
      session: session(),
      ctx: options(config),
    })
    expect(repeated.code).toBe(3)
    expect(repeated.session.replies).toHaveLength(0)
    expect(repeated.session.sent).toHaveLength(0)

    const staleJoin = await runButton(plugin, 'rps_join', `rps:${game.game_id}:join`, {
      session: session('U3', '迟到者'),
      ctx: options(config),
    })
    expect(staleJoin.code).toBe(3)
    expect(staleJoin.session.replies).toHaveLength(0)
    expect(staleJoin.session.sent).toHaveLength(0)

    const second = await runButton(plugin, 'rps_p2_paper', rpsPayload(game.game_id, 'p2', 'paper'), {
      session: session('U2', '挑战者'),
      ctx: options(config),
    })
    expect(second.code).toBeUndefined()
    expect(second.session.replies).toHaveLength(1)

    const oldChoice = await runButton(plugin, 'rps_p1_rock', firstData, {
      session: session(),
      ctx: options(config),
    })
    expect(oldChoice.code).toBe(3)
    expect(oldChoice.session.replies).toHaveLength(0)
    expect(oldChoice.session.sent).toHaveLength(0)
    expect(await latestGame(harness.db, 'G1', 'rps')).toMatchObject({
      status: 'finished', result: 'complete', version: 4,
    })
  })

  it('猜拳状态与忙碌局按实际游戏类型渲染', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const blackjack = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      Date.now(),
      nonNaturalRandom(),
    )
    expect(blackjack.ok).toBe(true)

    const emptyRpsStatus = await runCommand(plugin, '猜拳 状态', '', { session: session(), ctx: options(config) })
    expect(textOf(emptyRpsStatus.replies[0])).toContain('还没有猜拳记录')
    expect(textOf(emptyRpsStatus.replies[0])).not.toContain('21点 · 进行中')

    const rpsBusyOnBlackjack = await runCommand(plugin, '猜拳', '', {
      session: session('U2', '挑战者'),
      ctx: options(config),
    })
    expect(textOf(rpsBusyOnBlackjack.replies[0])).toContain('21点 · 进行中')
    expect(await latestGame(harness.db, 'G1', 'rps')).toBeNull()

    await runCommand(plugin, '猜拳', '', {
      session: { ...session(), targetId: 'G2' },
      ctx: options(config),
    })
    const rpsStatus = await runCommand(plugin, '猜拳 状态', '', {
      session: { ...session('U2', '挑战者'), targetId: 'G2' },
      ctx: options(config),
    })
    expect(textOf(rpsStatus.replies[0])).toContain('猜拳 · 人机对局')
    expect(textOf(rpsStatus.replies[0])).toContain('仅双方参与者可以出拳')

    const blackjackBusyOnRps = await runCommand(plugin, '21点', '', {
      session: { ...session(), targetId: 'G2' },
      ctx: options(config),
    })
    expect(textOf(blackjackBusyOnRps.replies[0])).toContain('猜拳 · 人机对局')
    expect(textOf(blackjackBusyOnRps.replies[0])).toContain('你已加入这局猜拳')
    expect(await latestGame(harness.db, 'G2', 'blackjack')).toBeNull()
    expect(await activeRpsGame('G2')).toMatchObject({ status: 'playing' })
  })

  it('刮刮卡超时后自动刮完，旧操作静默返回终局 ACK', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(
      config,
      Date.now() - config.scratchcard_timeout_seconds * 1000 - 1,
    )
    const result = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(game.game_id, game.version, 0),
      { session: session(), ctx: options(config) },
    )
    expect(result.code).toBe(3)
    expect(result.session.replies).toHaveLength(0)
    expect(result.session.sent).toHaveLength(0)

    const current = await latestGame(harness.db, 'G1', 'scratchcard')
    expect(current?.status).toBe('finished')
    expect(current?.result).toBe('timeout')
  })

  it('刮刮卡旧版本按钮撞上超时时立即自动刮完且静默', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(config)
    await harness.db.run(
      'UPDATE {games} SET version = 2, expires_at = ? WHERE game_id = ?',
      Date.now() - 1,
      game.game_id,
    )

    const result = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(game.game_id, 1, 0),
      { session: session(), ctx: options(config) },
    )
    expect(result.code).toBe(3)
    expect(result.session.replies).toHaveLength(0)
    expect(result.session.sent).toHaveLength(0)
    expect(await latestGame(harness.db, 'G1', 'scratchcard')).toMatchObject({
      status: 'finished', result: 'timeout', version: 3,
    })
  })

  it('21 点旧版本按钮撞上超时时立即判负', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const started = await startBlackjack(
      harness.db,
      config,
      { groupId: 'G1', userId: 'U1', userName: '测试玩家' },
      Date.now(),
      nonNaturalRandom(),
    )
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error('测试 21 点未开始')
    await harness.db.run(
      'UPDATE {games} SET version = 2, expires_at = ? WHERE game_id = ?',
      Date.now() - 1,
      started.game.game_id,
    )

    const result = await runButton(
      plugin,
      'bj_stand',
      `bj:${started.game.game_id}:1:stand`,
      { session: session(), ctx: options(config) },
    )
    expect(textOf(result.session.replies[0])).toContain('超时判负')
    expect(await latestGame(harness.db, 'G1', 'blackjack')).toMatchObject({
      status: 'finished', result: 'timeout', version: 3,
    })
  })
})
