import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import type { BlackjackState } from '../src/blackjack.js'
import { getBalance } from '../src/chips.js'
import { defaultConfig, type Config } from '../src/config.js'
import {
  applyBlackjackAction,
  expireAllBlackjack,
  expireGroup,
  getActiveGame,
  getBlackjackStats,
  getGame,
  initSchema,
  latestGame,
  startBlackjack,
  type BlackjackGame,
} from '../src/store.js'
import { createSqliteDb, type SqliteTestDB } from './sqlite.js'

const handles: SqliteTestDB[] = []

async function setup(): Promise<SqliteTestDB> {
  const handle = createSqliteDb()
  handles.push(handle)
  await initSchema(handle.db)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close()
})

async function seed(
  db: SqliteTestDB['db'],
  groupId: string,
  userId: string,
  amount: number,
  refId = `seed:${groupId}:${userId}:${amount}`,
): Promise<void> {
  await db.run(
    `INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
     VALUES (?, ?, ?, ?, 'test', 0)
     ON CONFLICT(group_id, user_id, ref_id) DO NOTHING`,
    groupId,
    userId,
    refId,
    amount,
  )
}

async function startOk(
  db: SqliteTestDB['db'],
  cfg: Config,
  groupId: string,
  userId: string,
  now: number,
  bet?: number,
  random?: () => number,
): Promise<{ game: BlackjackGame; balance: number }> {
  const result = await startBlackjack(
    db,
    cfg,
    { groupId, userId, userName: `name-${userId}`, bet },
    now,
    random,
  )
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`开局失败: ${JSON.stringify(result)}`)
  return result
}

async function actOk(
  db: SqliteTestDB['db'],
  cfg: Config,
  game: BlackjackGame,
  action: 'hit' | 'stand' | 'double',
  now: number,
): Promise<BlackjackGame> {
  const result = await applyBlackjackAction(db, cfg, {
    groupId: game.group_id,
    userId: game.user_id,
    gameId: game.game_id,
    expectedVersion: game.version,
    action,
  }, now)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`操作失败: ${result.reason}`)
  return result.game
}

async function replaceState(db: SqliteTestDB['db'], gameId: string, state: BlackjackState): Promise<void> {
  await db.run('UPDATE {games} SET state_json = ? WHERE game_id = ?', JSON.stringify(state), gameId)
}

async function finishGame(
  db: SqliteTestDB['db'],
  cfg: Config,
  game: BlackjackGame,
  now: number,
): Promise<BlackjackGame> {
  await replaceState(db, game.game_id, {
    deck: [],
    player: ['10S', '9H'],
    dealer: ['10H', '7C'],
    actions: 0,
    doubled: false,
  })
  return actOk(db, cfg, game, 'stand', now)
}

async function ledgerDeltas(db: SqliteTestDB['db'], groupId: string, userId: string): Promise<number[]> {
  const rows = await db.all<{ delta: number }>(
    `SELECT delta FROM {chip_ledger}
     WHERE group_id = ? AND user_id = ? AND reason <> 'test'
     ORDER BY created_at, ref_id`,
    groupId,
    userId,
  )
  return rows.map((row) => row.delta)
}

describe('21 点持久化与资金安全', () => {
  it('0 余额不能开始，余额足够才扣注', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 100,
    }, 1_000, () => 0)).resolves.toMatchObject({ ok: false, reason: 'insufficient', balance: 0 })
    expect(await getActiveGame(db, 'group-a')).toBeNull()

    await seed(db, 'group-a', 'user-a', 99, 'seed:99')
    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 100,
    }, 1_000, () => 0)).resolves.toMatchObject({ ok: false, reason: 'insufficient', balance: 99 })

    await seed(db, 'group-a', 'user-a', 1, 'seed:1')
    const result = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)
    expect(result.balance).toBe(0)
    expect(result.game.version).toBe(1)
    expect(result.game.status).toBe('playing')
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100])
    expect(await db.all(
      `SELECT group_id, user_id, ref_id, delta, reason FROM {chip_ledger}
       WHERE group_id = ? AND user_id = ? AND reason <> 'test'`,
      'group-a', 'user-a',
    )).toEqual([{
      group_id: 'group-a',
      user_id: 'user-a',
      ref_id: `bet:${result.game.game_id}`,
      delta: -100,
      reason: 'blackjack:bet',
    }])
  })

  it('开局扣注冲突时删除未扣注的牌局', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    const gameId = '11111111-1111-4111-8111-111111111111'
    await seed(db, 'group-a', 'user-a', 1_000)
    await db.run(
      `INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
       VALUES (?, ?, ?, 0, 'test', 0)
       ON CONFLICT(group_id, user_id, ref_id) DO NOTHING`,
      'group-a', 'user-a', `bet:${gameId}`,
    )
    const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValue(gameId)
    try {
      await expect(startBlackjack(db, cfg, {
        groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 100,
      }, 1_000, () => 0)).resolves.toMatchObject({ ok: false, reason: 'conflict' })
    } finally {
      uuid.mockRestore()
    }

    expect(await getActiveGame(db, 'group-a')).toBeNull()
    expect(await latestGame(db, 'group-a')).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(1_000)
  })

  it('余额按群隔离，一群只能有一桌，跨群可以同时开局', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-b', 'user-a', 500)
    await seed(db, 'group-a', 'user-a', 500, 'seed:group-a:user-a')

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 600,
    }, 1_000, () => 0)).resolves.toMatchObject({ ok: false, reason: 'insufficient' })

    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)
    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B', bet: 100,
    }, 1_001, () => 0)).resolves.toMatchObject({ ok: false, reason: 'busy', game: { game_id: first.game.game_id } })

    const otherGroup = await startOk(db, cfg, 'group-b', 'user-a', 1_002, 100, () => 0)
    expect(otherGroup.game.group_id).toBe('group-b')
    expect(await getActiveGame(db, 'group-a')).not.toBeNull()
    expect(await getActiveGame(db, 'group-b')).not.toBeNull()
  })

  it('并发开局只允许一个赢家', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    await seed(db, 'group-a', 'user-b', 1_000)

    const results = await Promise.all([
      startBlackjack(db, cfg, { groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 100 }, 1_000, () => 0),
      startBlackjack(db, cfg, { groupId: 'group-a', userId: 'user-b', userName: 'B', bet: 100 }, 1_000, () => 0),
    ])

    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok)).toHaveLength(1)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100])
    expect(await ledgerDeltas(db, 'group-a', 'user-b')).toEqual([])
  })

  it('天牌在同一批次扣注、结束并返还总额', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)

    const result = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0.003)
    expect(result.game.status).toBe('finished')
    expect(result.game.result).toBe('blackjack')
    expect(result.game.payout).toBe(150)
    expect(result.game.finished_at).toBe(1_000)
    expect(result.balance).toBe(1_050)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100, 150])
  })

  it('重复按钮与旧版本按钮不会重复结算', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    const started = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)

    const afterHit = await actOk(db, cfg, started.game, 'hit', 2_000)
    expect(afterHit.version).toBe(2)
    const balanceAfterHit = await getBalance(db, 'group-a', 'user-a')

    const stale = await applyBlackjackAction(db, cfg, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      expectedVersion: 1, action: 'stand',
    }, 2_001)
    expect(stale).toMatchObject({ ok: true, stale: true, game: { version: 2 } })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(balanceAfterHit)

    const finished = await actOk(db, cfg, afterHit, 'stand', 3_000)
    expect(finished.status).toBe('finished')
    expect(finished.finished_at).toBe(3_000)
    const finalBalance = await getBalance(db, 'group-a', 'user-a')
    const finalLedger = await ledgerDeltas(db, 'group-a', 'user-a')

    const duplicate = await applyBlackjackAction(db, cfg, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      expectedVersion: 2, action: 'stand',
    }, 3_001)
    expect(duplicate).toMatchObject({ ok: true, stale: true, game: { version: 3 } })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(finalBalance)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual(finalLedger)
  })

  it('加倍补扣一次注额并返还总额，使用开局时的开关与超时快照', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    const started = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)

    await replaceState(db, started.game.game_id, {
      deck: ['10D'],
      player: ['5S', '6S'],
      dealer: ['10H', '7C'],
      actions: 0,
      doubled: false,
    })

    const switchedOff = { ...defaultConfig, chips_enabled: false, blackjack_timeout_seconds: 999 }
    const doubled = await actOk(db, switchedOff, started.game, 'double', 2_000)

    expect(doubled).toMatchObject({
      version: 2,
      bet: 200,
      status: 'finished',
      result: 'win',
      payout: 200,
      extra_charged: true,
      chips_enabled: true,
      timeout_seconds: 300,
      expires_at: 302_000,
      finished_at: 2_000,
    })
    expect(doubled.state.doubled).toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(1_000)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100, -100, 200])
  })

  it('余额不足不能加倍，版本和余额保持不变', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)

    const result = await applyBlackjackAction(db, cfg, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      expectedVersion: 1, action: 'double',
    }, 2_000)

    expect(result).toMatchObject({ ok: false, reason: 'insufficient', balance: 0, game: { version: 1 } })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(0)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100])
  })

  it('cron 与 stand 抢同一版本时，cron 赢则不得发奖', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    const started = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 3_000, started.game.game_id)
    let markFirstRead!: () => void
    let releaseAction!: () => void
    const firstRead = new Promise<void>((resolve) => { markFirstRead = resolve })
    const actionGate = new Promise<void>((resolve) => { releaseAction = resolve })
    let intercepted = false
    const racingDb: PluginDB = {
      ...db,
      async first<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
        const row = await db.first<T>(sql, ...params)
        if (!intercepted && /FROM \{games\} WHERE game_id = \?/.test(sql)) {
          intercepted = true
          markFirstRead()
          await actionGate
        }
        return row
      },
    }

    const actionPromise = applyBlackjackAction(racingDb, cfg, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      expectedVersion: 1, action: 'stand',
    }, 2_000)
    await firstRead
    const expired = await expireGroup(db, 'group-a', 4_000)
    releaseAction()
    const action = await actionPromise

    expect(expired).toMatchObject({ status: 'finished', result: 'timeout', payout: 0, version: 2 })
    expect(action.ok).toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(900)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100])
    expect(await getGame(db, started.game.game_id)).toMatchObject({ result: 'timeout', version: 2 })
  })

  it('免费局后续开启筹码也不扣注、不返还', async () => {
    const { db } = await setup()
    const freeCfg = { ...defaultConfig, chips_enabled: false }
    const started = await startOk(db, freeCfg, 'group-a', 'user-a', 1_000, 999, () => 0)
    expect(started.game.bet).toBe(0)
    expect(started.game.chips_enabled).toBe(false)

    await replaceState(db, started.game.game_id, {
      deck: ['10D'],
      player: ['5S', '6S'],
      dealer: ['10H', '7C'],
      actions: 0,
      doubled: false,
    })
    const doubled = await actOk(db, defaultConfig, started.game, 'double', 2_000)
    expect(doubled).toMatchObject({ bet: 0, result: 'win', payout: 0, extra_charged: false, finished_at: 2_000 })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(0)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([])
  })

  it('cron 超时只判负，不返还，且重复执行幂等', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    await seed(db, 'group-b', 'user-a', 1_000)
    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, 100, () => 0)
    const second = await startOk(db, cfg, 'group-b', 'user-a', 1_000, 100, () => 0)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, first.game.game_id)

    expect(await expireAllBlackjack(db, 2_000)).toBe(1)
    expect(await expireAllBlackjack(db, 2_000)).toBe(0)
    expect(await getGame(db, first.game.game_id)).toMatchObject({
      status: 'finished', result: 'timeout', payout: 0, version: 2, finished_at: 2_000,
    })
    expect(await getGame(db, second.game.game_id)).toMatchObject({ status: 'playing', version: 1 })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(900)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([-100])
    expect(await expireGroup(db, 'group-a', 2_001)).toBeNull()
  })

  it('建表幂等，并校验配置与下注', async () => {
    const { db, raw } = await setup()
    await initSchema(db)
    await initSchema(db)

    const indexName = db.table('games_group_type_finished_recent')
    const indexColumns = raw.prepare(`PRAGMA index_info(${indexName})`).all() as Array<{ name: string }>
    expect(indexColumns.map((column) => column.name)).toEqual([
      'group_id', 'game_type', 'finished_at', 'game_id',
    ])
    const indexList = raw.prepare(`PRAGMA index_list(${db.table('games')})`).all() as Array<{
      name: string
      partial: number
    }>
    expect(indexList.find((index) => index.name === indexName)?.partial).toBe(1)

    await expect(startBlackjack(db, {
      ...defaultConfig, blackjack_min_bet: 200, blackjack_default_bet: 100,
    }, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 100,
    }, 1_000, () => 0)).resolves.toMatchObject({ ok: false, reason: 'config' })

    await expect(startBlackjack(db, defaultConfig, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 0,
    }, 1_000, () => 0)).resolves.toMatchObject({ ok: false, reason: 'invalid_bet' })

    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, 100, () => 0)
    expect(started.game.cooldown_seconds).toBe(10)
    expect(await latestGame(db, 'group-a')).toMatchObject({ game_id: started.game.game_id })
  })

  it('旧表升级补回冷却快照列，重复执行幂等', async () => {
    const { db, raw } = await setup()
    await db.run(
      `INSERT INTO {games} (
        game_id, group_id, user_id, user_name, game_type, status, version, state_json,
        bet, chips_enabled, extra_charged, timeout_seconds, result, payout,
        created_at, updated_at, expires_at, finished_at, cooldown_seconds
      ) VALUES (?, ?, ?, ?, 'blackjack', 'finished', 1, ?, 0, 0, 0, 300, 'win', 0, ?, ?, ?, ?, 10)`,
      'old-game', 'group-old', 'user-old', 'Old',
      JSON.stringify({ deck: [], player: ['10S', '9H'], dealer: ['10H', '7C'], actions: 0, doubled: false }),
      1_000, 2_000, 301_000, 2_000,
    )
    await db.run('ALTER TABLE {games} DROP COLUMN cooldown_seconds')

    await initSchema(db)
    await initSchema(db)

    expect(await getGame(db, 'old-game')).toMatchObject({
      group_id: 'group-old',
      status: 'finished',
      finished_at: 2_000,
      cooldown_seconds: 10,
    })
    const columns = raw.prepare(`PRAGMA table_info(${db.table('games')})`).all() as Array<{
      name: string
      type: string
      notnull: number
    }>
    expect(columns.find((column) => column.name === 'cooldown_seconds')).toMatchObject({
      type: 'INTEGER',
      notnull: 1,
    })
  })

  it('默认结束后同群立即开局处于冷却，到期后可开', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    await seed(db, 'group-a', 'user-b', 1_000, 'seed:group-a:user-b')
    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, undefined, () => 0)
    expect(first.game.cooldown_seconds).toBe(10)
    const finished = await finishGame(db, cfg, first.game, 2_000)
    expect(finished).toMatchObject({ status: 'finished', finished_at: 2_000 })

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, 2_001, () => 0)).resolves.toEqual({
      ok: false,
      reason: 'cooldown',
      retryAfterMs: 9_999,
    })
    expect(await getActiveGame(db, 'group-a')).toBeNull()
    expect(await latestGame(db, 'group-a')).toMatchObject({ status: 'finished', finished_at: 2_000 })

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, 11_999, () => 0)).resolves.toMatchObject({
      ok: false,
      reason: 'cooldown',
      retryAfterMs: 1,
    })
    const next = await startOk(db, cfg, 'group-a', 'user-b', 12_000, undefined, () => 0)
    expect(next.game.status).toBe('playing')
  })

  it('冷却预检后若刚产生结束局，原子 INSERT 守卫仍阻止开局且不扣注', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig }
    await seed(db, 'group-a', 'user-a', 1_000)
    const now = 2_000
    const originalBatch = db.batch.bind(db)
    let injected = false

    db.batch = async (statements) => {
      if (!injected) {
        injected = true
        await db.run(
          `INSERT INTO {games} (
            game_id, group_id, user_id, user_name, game_type, status, version, state_json,
            bet, chips_enabled, extra_charged, timeout_seconds, cooldown_seconds, result, payout,
            created_at, updated_at, expires_at, finished_at
          ) VALUES (?, ?, ?, ?, 'blackjack', 'finished', 1, ?, 0, 0, 0, 300, 10, 'loss', 0, ?, ?, ?, ?)`,
          'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          'group-a',
          'user-a',
          'A',
          JSON.stringify({ deck: [], player: [], dealer: [], actions: 0, doubled: false }),
          now - 1,
          now,
          now - 1,
          now,
        )
      }
      return originalBatch(statements)
    }

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', bet: 100,
    }, now, () => 0)).resolves.toEqual({
      ok: false,
      reason: 'cooldown',
      retryAfterMs: 10_000,
    })
    expect(await getActiveGame(db, 'group-a')).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(1_000)
    expect(await ledgerDeltas(db, 'group-a', 'user-a')).toEqual([])
  })

  it('冷却为 0 秒时结束后可立即开局', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false, blackjack_cooldown_seconds: 0 }
    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, undefined, () => 0)
    await finishGame(db, cfg, first.game, 2_000)

    const next = await startOk(db, cfg, 'group-a', 'user-a', 2_000, undefined, () => 0)
    expect(next.game).toMatchObject({ status: 'playing', cooldown_seconds: 0 })
  })

  it('不同群的冷却互不影响', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, undefined, () => 0)
    await finishGame(db, cfg, first.game, 2_000)

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_001, () => 0)).resolves.toMatchObject({ ok: false, reason: 'cooldown' })
    const otherGroup = await startOk(db, cfg, 'group-b', 'user-a', 2_001, undefined, () => 0)
    expect(otherGroup.game).toMatchObject({ group_id: 'group-b', status: 'playing' })
  })

  it('冷却使用结束局的开局快照，不受后续配置修改影响', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false, blackjack_cooldown_seconds: 30 }
    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, undefined, () => 0)
    await finishGame(db, cfg, first.game, 2_000)

    const shortened = { ...cfg, blackjack_cooldown_seconds: 0 }
    await expect(startBlackjack(db, shortened, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_001, () => 0)).resolves.toEqual({
      ok: false,
      reason: 'cooldown',
      retryAfterMs: 29_999,
    })

    const next = await startOk(db, shortened, 'group-a', 'user-a', 32_000, undefined, () => 0)
    expect(next.game.cooldown_seconds).toBe(0)
    await finishGame(db, shortened, next.game, 33_000)

    const restored = { ...cfg, blackjack_cooldown_seconds: 30 }
    const afterZeroCooldown = await startOk(db, restored, 'group-a', 'user-a', 33_001, undefined, () => 0)
    expect(afterZeroCooldown.game).toMatchObject({ status: 'playing', cooldown_seconds: 30 })
  })

  it('战绩按群用户统计，超时计负', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, blackjack_cooldown_seconds: 0 }
    await seed(db, 'group-a', 'user-a', 1_000)

    const cases: Array<{ player: string[]; dealer: string[] }> = [
      { player: ['10S', 'KS'], dealer: ['10H', '7C'] },
      { player: ['10S', '7D'], dealer: ['10H', '8C'] },
      { player: ['10S', '8D'], dealer: ['10H', '8C'] },
    ]
    let now = 1_000
    for (const cards of cases) {
      const started = await startOk(db, cfg, 'group-a', 'user-a', now, 100, () => 0)
      await replaceState(db, started.game.game_id, {
        deck: [], player: cards.player, dealer: cards.dealer, actions: 0, doubled: false,
      } as BlackjackState)
      await actOk(db, cfg, started.game, 'stand', now + 1)
      now += 10
    }

    const timedOut = await startOk(db, cfg, 'group-a', 'user-a', now, 100, () => 0)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', now - 1, timedOut.game.game_id)
    await expireGroup(db, 'group-a', now + 1)

    expect(await getBlackjackStats(db, 'group-a', 'user-a')).toEqual({
      total: 4, wins: 1, losses: 2, pushes: 1,
    })
    expect(await getBlackjackStats(db, 'group-a', 'user-b')).toEqual({
      total: 0, wins: 0, losses: 0, pushes: 0,
    })
  })
})
