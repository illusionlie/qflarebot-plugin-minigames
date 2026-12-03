import type { OutgoingMessage } from '@qqbot/sdk'
import { runButton, runCommand } from '@qqbot/sdk/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dealBlackjack, initialOutcome } from '../src/blackjack.js'
import type { RandomSource } from '../src/cards.js'
import { defaultConfig, type Config } from '../src/config.js'
import plugin from '../src/index.js'
import { applyBlackjackAction, getActiveGame, initSchema, startBlackjack } from '../src/store.js'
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
})
