import type { OutgoingMessage } from '@qqbot/sdk'
import { runButton, runCommand } from '@qqbot/sdk/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dealBlackjack, initialOutcome } from '../src/blackjack.js'
import type { RandomSource } from '../src/cards.js'
import { defaultConfig, type Config } from '../src/config.js'
import plugin from '../src/index.js'
import {
  applyBlackjackAction,
  getActiveGame,
  initSchema,
  latestGame,
  startBlackjack,
} from '../src/store.js'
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
    expect(textOf(help.replies[0])).toContain('/签到')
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

  it('刮刮卡别名可开局，状态别名只查看刮刮卡并返回九宫格键盘', async () => {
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
    if (typeof message === 'string') throw new Error('刮刮卡应返回键盘消息')
    expect(message.keyboard?.content?.rows).toHaveLength(3)

    const status = await runCommand(plugin, 'scratchcard status', '', {
      session: session(),
      ctx: options(config),
    })
    expect(textOf(status.replies[0])).toContain('进度：0/9')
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

  it('刮刮卡成功发送新消息，旧版本与重复格只展示最新状态', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(config)
    const first = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(game.game_id, game.version, 0),
      { session: session(), ctx: options(config) },
    )
    expect(first.session.replies).toHaveLength(1)
    expect(textOf(first.session.replies[0])).toContain('进度：1/9')

    const stale = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(game.game_id, game.version, 0),
      { session: session(), ctx: options(config) },
    )
    expect(textOf(stale.session.replies[0])).toContain('已按最新状态展示')
    expect(textOf(stale.session.replies[0])).toContain('进度：1/9')

    const current = await latestGame(harness.db, 'G1', 'scratchcard')
    if (!current || current.game_type !== 'scratchcard') throw new Error('缺少刮刮卡')
    const repeated = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(current.game_id, current.version, 0),
      { session: session(), ctx: options(config) },
    )
    expect(textOf(repeated.session.replies[0])).toContain('这格已经刮过了')
    expect(textOf(repeated.session.replies[0])).toContain('进度：1/9')
  })

  it('刮刮卡按钮回复失败后降级为主动发送', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    const game = await startTestScratchcard(config)
    const result = await runButton(
      plugin,
      'sc_cell_0',
      scratchPayload(game.game_id, game.version, 0),
      {
        session: { ...session(), maxPassiveReplies: 0 },
        ctx: options(config),
      },
    )
    expect(result.session.replies).toHaveLength(0)
    expect(result.session.sent).toHaveLength(1)
    expect(textOf(result.session.sent[0]?.message)).toContain('进度：1/9')
  })

  it('九格刮完后结束，旧按钮只展示结果且不会再次结算', async () => {
    const config = { ...defaultConfig, chips_enabled: false }
    await startTestScratchcard(config)
    let lastPayload = ''

    for (let index = 0; index < 9; index += 1) {
      const current = await latestGame(harness.db, 'G1', 'scratchcard')
      if (!current || current.game_type !== 'scratchcard') throw new Error('缺少刮刮卡')
      lastPayload = scratchPayload(current.game_id, current.version, index)
      const result = await runButton(plugin, `sc_cell_${index}`, lastPayload, {
        session: session(),
        ctx: options(config),
      })
      expect(result.session.replies).toHaveLength(1)
    }

    const finished = await latestGame(harness.db, 'G1', 'scratchcard')
    expect(finished?.status).toBe('finished')
    expect(finished?.result).toBe('complete')

    const repeated = await runButton(plugin, 'sc_cell_8', lastPayload, {
      session: session(),
      ctx: options(config),
    })
    const message = repeated.session.replies[0]
    if (!message) throw new Error('缺少刮刮卡结束消息')
    expect(textOf(message)).toContain('这局已经结束，旧按钮不会再次结算')
    expect(textOf(message)).toContain('刮刮卡 · 已完成')
    if (typeof message === 'string') throw new Error('结束状态应返回消息对象')
    expect(message.keyboard).toBeUndefined()
  })

  it('刮刮卡超时后自动刮完并提示旧操作未生效', async () => {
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
    expect(textOf(result.session.replies[0])).toContain('已经超时')
    expect(textOf(result.session.replies[0])).toContain('自动刮完')
    expect(textOf(result.session.replies[0])).not.toContain('？')

    const current = await latestGame(harness.db, 'G1', 'scratchcard')
    expect(current?.status).toBe('finished')
    expect(current?.result).toBe('timeout')
  })

  it('刮刮卡旧版本按钮撞上超时时立即自动刮完', async () => {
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
    const message = result.session.replies[0]
    if (!message) throw new Error('缺少刮刮卡超时消息')
    expect(textOf(message)).toContain('已经超时')
    expect(textOf(message)).toContain('自动刮完')
    if (typeof message === 'string') throw new Error('超时结果应为消息对象')
    expect(message.keyboard).toBeUndefined()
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
