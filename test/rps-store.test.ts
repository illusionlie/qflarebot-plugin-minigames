import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DBBatchResult, DBStatement, PluginDB } from '@qqbot/sdk'
import { getBalance } from '../src/chips.js'
import { defaultConfig, type Config } from '../src/config.js'
import { expireActiveGame } from '../src/game-lifecycle.js'
import { RPS_BOT_ID, type RpsChoice, type RpsState } from '../src/rps.js'
import {
  chooseRps,
  expireRps,
  joinRps,
  startRpsPve,
  startRpsPvp,
} from '../src/rps-store.js'
import { expireScratchcard, startScratchcard } from '../src/scratchcard-store.js'
import {
  expireGroup,
  getActiveGame,
  getGame,
  initSchema,
  startBlackjack,
  type RpsGame,
} from '../src/store.js'
import { createSqliteDb, type SqliteTestDB } from './sqlite.js'

const handles: SqliteTestDB[] = []
const START = 1_000
const DEADLINE = 121_000

async function setup(): Promise<SqliteTestDB> {
  const handle = createSqliteDb()
  handles.push(handle)
  await initSchema(handle.db)
  return handle
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const handle of handles.splice(0)) handle.close()
})

async function seed(
  db: PluginDB,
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

async function ledgerRows(
  db: PluginDB,
  groupId: string,
  userId: string,
): Promise<Array<{ group_id: string; user_id: string; ref_id: string; delta: number; reason: string; created_at: number }>> {
  return db.all(
    `SELECT group_id, user_id, ref_id, delta, reason, created_at FROM {chip_ledger}
     WHERE group_id = ? AND user_id = ? AND reason <> 'test'
     ORDER BY created_at, ref_id`,
    groupId,
    userId,
  )
}

async function startPveOk(
  db: PluginDB,
  cfg: Config,
  groupId: string,
  userId: string,
  now: number,
  choice?: RpsChoice,
  random?: () => number,
): Promise<{ game: RpsGame; balance: number }> {
  const result = await startRpsPve(
    db,
    cfg,
    { groupId, userId, userName: `name-${userId}` },
    now,
    choice,
    random,
  )
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`PvE 开局失败: ${JSON.stringify(result)}`)
  return result
}

async function startPvpOk(
  db: PluginDB,
  cfg: Config,
  groupId: string,
  userId: string,
  now: number,
): Promise<{ game: RpsGame; balance: number }> {
  const result = await startRpsPvp(
    db,
    cfg,
    { groupId, userId, userName: `name-${userId}` },
    now,
  )
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`PK 开局失败: ${JSON.stringify(result)}`)
  return result
}

async function joinOk(
  db: PluginDB,
  game: RpsGame,
  userId: string,
  now: number,
): Promise<{ game: RpsGame; balance: number }> {
  const result = await joinRps(db, {
    groupId: game.group_id,
    userId,
    userName: `name-${userId}`,
    gameId: game.game_id,
  }, now)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`加入 PK 失败: ${result.reason}`)
  return result
}

async function chooseOk(
  db: PluginDB,
  game: RpsGame,
  userId: string,
  choice: RpsChoice,
  now: number,
  random?: () => number,
): Promise<{ game: RpsGame; balance: number; completed: boolean }> {
  const result = await chooseRps(db, {
    groupId: game.group_id,
    userId,
    gameId: game.game_id,
    choice,
  }, now, random)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`猜拳失败: ${result.reason}`)
  return result
}

async function replaceState(db: PluginDB, gameId: string, state: RpsState): Promise<void> {
  await db.run('UPDATE {games} SET state_json = ? WHERE game_id = ?', JSON.stringify(state), gameId)
}

/**
 * 让两个请求先读到同一个版本，再放行写入，确保并发测试真的发生版本竞争。
 */
function holdInitialGameReads(db: PluginDB, count = 2): {
  db: PluginDB
  ready: Promise<void>
  release: () => void
} {
  let reads = 0
  let markReady!: () => void
  let release!: () => void
  const ready = new Promise<void>((resolve) => { markReady = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const racingDb: PluginDB = {
    ...db,
    async first<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
      if (/FROM\s+\{games\}\s+WHERE game_id = \?/.test(sql)) {
        reads += 1
        if (reads === count) markReady()
        if (reads <= count) await gate
      }
      return db.first<T>(sql, ...params)
    },
  }
  return { db: racingDb, ready, release }
}

describe('猜拳持久化与资金安全', () => {
  it.each([
    {
      label: '玩家胜',
      choice: 'rock',
      randomValue: 0.999,
      botChoice: 'scissors',
      winnerId: 'user-a',
      payout: 20,
      balance: 110,
    },
    {
      label: '平局',
      choice: 'paper',
      randomValue: 0.5,
      botChoice: 'paper',
      winnerId: null,
      payout: 10,
      balance: 100,
    },
    {
      label: '玩家负',
      choice: 'scissors',
      randomValue: 0,
      botChoice: 'rock',
      winnerId: RPS_BOT_ID,
      payout: 0,
      balance: 90,
    },
  ] as const)('PvE 按钮局先扣 10，再按随机源结算：$label', async ({
    choice,
    randomValue,
    botChoice,
    winnerId,
    payout,
    balance,
  }) => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, rps_cooldown_seconds: 0 }
    await seed(db, 'group-a', 'user-a', 100)
    const random = vi.fn(() => randomValue)

    const started = await startPveOk(db, cfg, 'group-a', 'user-a', START)

    expect(started.game).toMatchObject({
      game_type: 'rps',
      status: 'playing',
      version: 1,
      result: null,
      payout: 0,
      bet: 10,
      chips_enabled: true,
      timeout_seconds: 120,
      cooldown_seconds: 0,
      expires_at: DEADLINE,
    })
    expect(started.game.state).toMatchObject({
      mode: 'pve',
      phase: 'waiting_choices',
      botChoice: null,
      winnerId: null,
      players: [{ id: 'user-a', choice: null, payout: 0 }],
    })
    expect(started.balance).toBe(90)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([{
      group_id: 'group-a',
      user_id: 'user-a',
      ref_id: `bet:${started.game.game_id}`,
      delta: -10,
      reason: 'rps:bet',
      created_at: START,
    }])

    const chosen = await chooseOk(db, started.game, 'user-a', choice, 2_000, random)

    expect(random).toHaveBeenCalledTimes(1)
    expect(chosen).toMatchObject({
      ok: true,
      completed: true,
      balance,
      game: {
        status: 'finished',
        version: 2,
        result: 'complete',
        payout,
        updated_at: 2_000,
        finished_at: 2_000,
        state: {
          phase: 'finished',
          botChoice,
          winnerId,
          players: [{ id: 'user-a', choice, payout }],
        },
      },
    })
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a',
        user_id: 'user-a',
        ref_id: `bet:${started.game.game_id}`,
        delta: -10,
        reason: 'rps:bet',
        created_at: START,
      },
      ...(payout > 0 ? [{
        group_id: 'group-a',
        user_id: 'user-a',
        ref_id: `rps:payout:${started.game.game_id}:2:0`,
        delta: payout,
        reason: 'rps:payout',
        created_at: 2_000,
      }] : []),
    ])
  })

  it('PvE 直选在同一批次完成扣注、状态推进和结算', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const batch = vi.spyOn(db, 'batch')

    const started = await startPveOk(
      db,
      defaultConfig,
      'group-a',
      'user-a',
      START,
      'rock',
      () => 0.999,
    )

    expect(started).toMatchObject({
      balance: 110,
      game: {
        status: 'finished',
        version: 2,
        result: 'complete',
        payout: 20,
        created_at: START,
        updated_at: START,
        finished_at: START,
        state: {
          phase: 'finished',
          botChoice: 'scissors',
          winnerId: 'user-a',
          players: [{ id: 'user-a', choice: 'rock', payout: 20 }],
        },
      },
    })
    expect(batch).toHaveBeenCalledTimes(1)
    const statements = batch.mock.calls[0]?.[0]
    expect(statements?.some((statement) => statement.sql.includes('INSERT INTO {games}'))).toBe(true)
    expect(statements?.some((statement) => statement.sql.includes('INSERT INTO {chip_ledger}'))).toBe(true)
    expect(statements?.some((statement) => statement.sql.includes('UPDATE {games}'))).toBe(true)
    expect(statements?.some((statement) => (
      statement.params?.includes(`rps:payout:${started.game.game_id}:2:0`) === true
    ))).toBe(true)
    expect(await getActiveGame(db, 'group-a')).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(110)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a',
        user_id: 'user-a',
        ref_id: `bet:${started.game.game_id}`,
        delta: -10,
        reason: 'rps:bet',
        created_at: START,
      },
      {
        group_id: 'group-a',
        user_id: 'user-a',
        ref_id: `rps:payout:${started.game.game_id}:2:0`,
        delta: 20,
        reason: 'rps:payout',
        created_at: START,
      },
    ])
  })

  it('机器人只参与判胜，不成为玩家也不写账本', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startPveOk(db, defaultConfig, 'group-a', 'user-a', START)

    const chosen = await chooseOk(db, started.game, 'user-a', 'rock', 2_000, () => 0)

    expect(chosen.game.state.winnerId).toBeNull()
    expect(chosen.game.state.players).toHaveLength(1)
    expect(chosen.game.state.players.some((player) => player.id === RPS_BOT_ID)).toBe(false)
    expect(await ledgerRows(db, 'group-a', RPS_BOT_ID)).toEqual([])
    const ledgerUsers = await db.all<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM {chip_ledger}
       WHERE group_id = ? AND reason <> 'test'
       ORDER BY user_id`,
      'group-a',
    )
    expect(ledgerUsers).toEqual([{ user_id: 'user-a' }])
  })

  it.each(['button', 'direct'] as const)('关闭筹码时 PvE %s 局不扣款、不写流水，奖金仅展示', async (mode) => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    await seed(db, 'group-a', 'user-a', 100)

    const started = mode === 'direct'
      ? await startPveOk(db, cfg, 'group-a', 'user-a', START, 'rock', () => 0.999)
      : await startPveOk(db, cfg, 'group-a', 'user-a', START)
    const finished = mode === 'direct'
      ? started
      : await chooseOk(db, started.game, 'user-a', 'rock', 2_000, () => 0.999)

    expect(started.game).toMatchObject({ bet: 0, chips_enabled: false })
    expect(started.balance).toBe(100)
    expect(finished).toMatchObject({
      balance: 100,
      game: {
        status: 'finished',
        payout: 0,
        state: {
          winnerId: 'user-a',
          players: [{ id: 'user-a', payout: 0 }],
        },
      },
    })
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
  })

  it('关闭筹码时 PK 加入与结算也不写流水', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, cfg, 'group-a', 'user-a', START)
    const joined = await joinOk(db, started.game, 'user-b', START + 1)

    expect(joined).toMatchObject({ balance: 100, game: { bet: 0, chips_enabled: false, version: 2 } })
    await chooseOk(db, joined.game, 'user-a', 'rock', 2_000)
    const finished = await chooseOk(db, joined.game, 'user-b', 'paper', 2_001)

    expect(finished.game.state.winnerId).toBe('user-b')
    expect(finished.game.state.players.map((player) => player.payout)).toEqual([0, 0])
    expect(finished.balance).toBe(100)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([])
  })

  it('关闭筹码的新局保持免费，已收费旧局仍按开局快照退款', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const paid = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const joined = await joinOk(db, paid.game, 'user-b', START + 1)

    const free = await startPveOk(
      db,
      { ...defaultConfig, chips_enabled: false },
      'group-b',
      'user-a',
      START + 2,
      'rock',
      () => 0.999,
    )
    expect(free.game).toMatchObject({ bet: 0, chips_enabled: false, payout: 0 })

    await chooseOk(db, joined.game, 'user-a', 'rock', START + 3)
    const settled = await chooseOk(db, joined.game, 'user-b', 'rock', START + 4)

    expect(settled.game).toMatchObject({
      bet: 10,
      chips_enabled: true,
      status: 'finished',
      result: 'complete',
      payout: 20,
      state: { winnerId: null, players: [{ payout: 10 }, { payout: 10 }] },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(2)
    expect(await ledgerRows(db, 'group-a', 'user-b')).toHaveLength(2)
    expect(await ledgerRows(db, 'group-b', 'user-a')).toEqual([])
  })

  it('PK 开局与加入各自扣 10，自战和余额不足不会部分扣款', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 5)

    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)

    expect(started.game).toMatchObject({
      status: 'playing',
      version: 1,
      bet: 10,
      timeout_seconds: 120,
      expires_at: DEADLINE,
      state: { mode: 'pvp', phase: 'waiting_accept', players: [{ id: 'user-a', choice: null }] },
    })
    expect(started.balance).toBe(90)

    await expect(joinRps(db, {
      groupId: 'group-a', userId: 'user-a', userName: 'A', gameId: started.game.game_id,
    }, START + 1)).resolves.toMatchObject({ ok: false, reason: 'self' })
    await expect(joinRps(db, {
      groupId: 'group-a', userId: 'user-b', userName: 'B', gameId: started.game.game_id,
    }, START + 1)).resolves.toMatchObject({ ok: false, reason: 'insufficient', balance: 5 })

    expect(await getGame(db, started.game.game_id)).toMatchObject({
      version: 1,
      status: 'playing',
      state: { phase: 'waiting_accept', players: [{ id: 'user-a' }] },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(90)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(5)
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([])

    await seed(db, 'group-a', 'user-b', 100, 'seed:group-a:user-b:top-up')
    const joined = await joinOk(db, started.game, 'user-b', START + 2)
    const opponentDebitRef = joined.game.state.players[1]?.debitRef

    expect(joined).toMatchObject({
      balance: 95,
      game: {
        version: 2,
        status: 'playing',
        state: {
          phase: 'waiting_choices',
          players: [
            { id: 'user-a', choice: null, payout: 0 },
            { id: 'user-b', choice: null, payout: 0 },
          ],
        },
      },
    })
    expect(opponentDebitRef?.startsWith(`rps:bet:${started.game.game_id}:`)).toBe(true)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([{
      group_id: 'group-a',
      user_id: 'user-a',
      ref_id: `bet:${started.game.game_id}`,
      delta: -10,
      reason: 'rps:bet',
      created_at: START,
    }])
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([{
      group_id: 'group-a',
      user_id: 'user-b',
      ref_id: opponentDebitRef,
      delta: -10,
      reason: 'rps:bet',
      created_at: START + 2,
    }])

    await expect(joinRps(db, {
      groupId: 'group-a', userId: 'user-b', userName: 'B', gameId: started.game.game_id,
    }, START + 3)).resolves.toMatchObject({ ok: false, reason: 'already_joined', game: { version: 2 } })
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(95)
    expect(await ledgerRows(db, 'group-a', 'user-b')).toHaveLength(1)
  })

  it('PK 加入 UPDATE 失败时同批次退还对手误扣筹码且不残留加入状态', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    let injected = false
    let injectedBatchSize: number | undefined
    let injectedChanges: number[] | undefined
    const faultDb: PluginDB = {
      ...db,
      async batch<T = Record<string, unknown>>(
        statements: readonly DBStatement[],
      ): Promise<Array<DBBatchResult<T>>> {
        const isJoinUpdate = (statement: DBStatement): boolean => (
          /UPDATE\s+\{games\}/i.test(statement.sql)
          && statement.sql.includes('SET state_json = ?, version = ?, updated_at = ?')
        )
        if (!injected && statements.some(isJoinUpdate)) {
          injected = true
          injectedBatchSize = statements.length
          const results = await db.batch<T>(statements.map((statement) => (
            isJoinUpdate(statement)
              ? {
                  sql: 'UPDATE {games} SET version = version WHERE game_id = ? AND 1 = 0',
                  params: [started.game.game_id],
                }
              : statement
          )))
          injectedChanges = results.map((result) => result.changes)
          return results
        }
        return db.batch<T>(statements)
      },
    }

    const result = await joinRps(faultDb, {
      groupId: 'group-a', userId: 'user-b', userName: 'B', gameId: started.game.game_id,
    }, START + 1)

    expect(injected).toBe(true)
    expect(injectedBatchSize).toBe(3)
    expect(injectedChanges).toEqual([1, 0, 1])
    expect(result).toMatchObject({
      ok: false,
      reason: 'conflict',
      balance: 100,
      game: { version: 1, status: 'playing', state: { phase: 'waiting_accept' } },
    })
    expect(await getGame(db, started.game.game_id)).toMatchObject({
      status: 'playing',
      version: 1,
      result: null,
      payout: 0,
      updated_at: START,
      expires_at: DEADLINE,
      state: {
        phase: 'waiting_accept',
        players: [{ id: 'user-a', choice: null, payout: 0 }],
      },
    })
    expect(await getActiveGame(db, 'group-a')).toMatchObject({
      game_id: started.game.game_id,
      status: 'playing',
      version: 1,
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(90)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([{
      group_id: 'group-a',
      user_id: 'user-a',
      ref_id: `bet:${started.game.game_id}`,
      delta: -10,
      reason: 'rps:bet',
      created_at: START,
    }])
    const opponentLedger = await ledgerRows(db, 'group-a', 'user-b')
    const opponentDebitRef = opponentLedger[0]?.ref_id
    expect(opponentDebitRef?.startsWith(`rps:bet:${started.game.game_id}:`)).toBe(true)
    expect(opponentLedger).toEqual([
      {
        group_id: 'group-a',
        user_id: 'user-b',
        ref_id: opponentDebitRef,
        delta: -10,
        reason: 'rps:bet',
        created_at: START + 1,
      },
      {
        group_id: 'group-a',
        user_id: 'user-b',
        ref_id: `rps:join-refund:${started.game.game_id}:1:user-b:${opponentDebitRef}`,
        delta: 10,
        reason: 'rps:refund',
        created_at: START + 1,
      },
    ])
  })

  it('PK 双方基于同一版本同时出拳均成功，且只结算一次', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const joined = await joinOk(db, started.game, 'user-b', START + 1)
    const opponentDebitRef = joined.game.state.players[1]?.debitRef
    const race = holdInitialGameReads(db)

    const alicePromise = chooseRps(race.db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'rock',
    }, 2_000)
    const bobPromise = chooseRps(race.db, {
      groupId: 'group-a', userId: 'user-b', gameId: started.game.game_id, choice: 'rock',
    }, 2_000)
    await race.ready
    race.release()
    const [alice, bob] = await Promise.all([alicePromise, bobPromise])

    expect(alice.ok).toBe(true)
    expect(bob.ok).toBe(true)
    expect([alice, bob].filter((result) => result.ok && result.completed)).toHaveLength(1)
    expect(await getGame(db, started.game.game_id)).toMatchObject({
      status: 'finished',
      version: 4,
      result: 'complete',
      payout: 20,
      state: {
        phase: 'finished',
        winnerId: null,
        players: [
          { id: 'user-a', choice: 'rock', payout: 10 },
          { id: 'user-b', choice: 'rock', payout: 10 },
        ],
      },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
        delta: -10, reason: 'rps:bet', created_at: START,
      },
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `rps:payout:${started.game.game_id}:4:0`,
        delta: 10, reason: 'rps:payout', created_at: 2_000,
      },
    ])
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-b', ref_id: opponentDebitRef,
        delta: -10, reason: 'rps:bet', created_at: START + 1,
      },
      {
        group_id: 'group-a', user_id: 'user-b', ref_id: `rps:payout:${started.game.game_id}:4:1`,
        delta: 10, reason: 'rps:payout', created_at: 2_000,
      },
    ])
  })

  it('PvE 重复出拳和终局按钮不会重复付款', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startPveOk(db, defaultConfig, 'group-a', 'user-a', START)
    const finished = await chooseOk(db, started.game, 'user-a', 'rock', 2_000, () => 0.999)
    const paidLedger = await ledgerRows(db, 'group-a', 'user-a')
    const random = vi.fn(() => 0)

    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'rock',
    }, 2_001, random)).resolves.toMatchObject({ ok: false, reason: 'finished', game: { version: 2 } })
    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'paper',
    }, 2_002, random)).resolves.toMatchObject({ ok: false, reason: 'finished', game: { version: 2 } })

    expect(random).not.toHaveBeenCalled()
    expect(finished.balance).toBe(110)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(110)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual(paidLedger)
  })

  it('PK 已锁手势不能修改，终局后双方旧按钮均失效', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const joined = await joinOk(db, started.game, 'user-b', START + 1)

    const first = await chooseOk(db, joined.game, 'user-a', 'rock', 2_000)
    expect(first).toMatchObject({ completed: false, game: { version: 3, status: 'playing', payout: 0 } })
    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'paper',
    }, 2_001)).resolves.toMatchObject({ ok: false, reason: 'already_chosen', game: { version: 3 } })

    const finished = await chooseOk(db, joined.game, 'user-b', 'rock', 2_002)
    expect(finished).toMatchObject({ completed: true, game: { version: 4, status: 'finished', payout: 20 } })
    const paidLedgerA = await ledgerRows(db, 'group-a', 'user-a')
    const paidLedgerB = await ledgerRows(db, 'group-a', 'user-b')

    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'scissors',
    }, 2_003)).resolves.toMatchObject({ ok: false, reason: 'finished', game: { version: 4 } })
    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-b', gameId: started.game.game_id, choice: 'paper',
    }, 2_004)).resolves.toMatchObject({ ok: false, reason: 'finished', game: { version: 4 } })

    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual(paidLedgerA)
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual(paidLedgerB)
  })

  it('120 秒超时：未加入的 PK 只退创建者', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)

    expect(await expireRps(db, started.game.game_id, DEADLINE - 1)).toBeNull()
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(1)

    const expired = await expireRps(db, started.game.game_id, DEADLINE)

    expect(expired).toMatchObject({
      status: 'finished',
      result: 'timeout',
      version: 2,
      payout: 10,
      finished_at: DEADLINE,
      state: { phase: 'finished', winnerId: null, players: [{ id: 'user-a', payout: 10 }] },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
        delta: -10, reason: 'rps:bet', created_at: START,
      },
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `rps:payout:${started.game.game_id}:2:0`,
        delta: 10, reason: 'rps:refund', created_at: DEADLINE,
      },
    ])
    expect(await expireRps(db, started.game.game_id, DEADLINE + 1)).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
  })

  it('120 秒超时：已加入的 PK 退双方，已锁手势不改变退款', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const joined = await joinOk(db, started.game, 'user-b', START + 1)
    const selected = await chooseOk(db, joined.game, 'user-a', 'rock', 2_000)
    const opponentDebitRef = selected.game.state.players[1]?.debitRef
    expect(selected.game.version).toBe(3)

    const expired = await expireRps(db, started.game.game_id, DEADLINE)

    expect(expired).toMatchObject({
      status: 'finished',
      result: 'timeout',
      version: 4,
      payout: 20,
      finished_at: DEADLINE,
      state: {
        phase: 'finished',
        winnerId: null,
        players: [
          { id: 'user-a', choice: 'rock', payout: 10 },
          { id: 'user-b', choice: null, payout: 10 },
        ],
      },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
        delta: -10, reason: 'rps:bet', created_at: START,
      },
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `rps:payout:${started.game.game_id}:4:0`,
        delta: 10, reason: 'rps:refund', created_at: DEADLINE,
      },
    ])
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-b', ref_id: opponentDebitRef,
        delta: -10, reason: 'rps:bet', created_at: START + 1,
      },
      {
        group_id: 'group-a', user_id: 'user-b', ref_id: `rps:payout:${started.game.game_id}:4:1`,
        delta: 10, reason: 'rps:refund', created_at: DEADLINE,
      },
    ])
  })

  it('120 秒超时：PvE 退玩家且机器人无流水', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startPveOk(db, defaultConfig, 'group-a', 'user-a', START)

    const expired = await expireRps(db, started.game.game_id, DEADLINE)

    expect(expired).toMatchObject({
      status: 'finished',
      result: 'timeout',
      version: 2,
      payout: 10,
      finished_at: DEADLINE,
      state: {
        phase: 'finished',
        botChoice: null,
        winnerId: null,
        players: [{ id: 'user-a', choice: null, payout: 10 }],
      },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
        delta: -10, reason: 'rps:bet', created_at: START,
      },
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `rps:payout:${started.game.game_id}:2:0`,
        delta: 10, reason: 'rps:refund', created_at: DEADLINE,
      },
    ])
    expect(await ledgerRows(db, 'group-a', RPS_BOT_ID)).toEqual([])
    expect(await expireRps(db, started.game.game_id, DEADLINE + 1)).toBeNull()
  })

  it.each(['pve', 'pvp'] as const)('超时与出拳并发时 %s 只有一个终局版本', async (mode) => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = mode === 'pve'
      ? await startPveOk(db, defaultConfig, 'group-a', 'user-a', START)
      : await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const ready = mode === 'pve' ? started : await joinOk(db, started.game, 'user-b', START + 1)
    const opponentDebitRef = ready.game.state.players[1]?.debitRef
    const terminalVersion = mode === 'pve' ? 2 : 3
    const race = holdInitialGameReads(db)

    const expirePromise = expireRps(race.db, started.game.game_id, DEADLINE)
    const choosePromise = chooseRps(race.db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'rock',
    }, DEADLINE, () => 0.999)
    await race.ready
    race.release()
    const [expired, chosen] = await Promise.all([expirePromise, choosePromise])

    expect(expired).toMatchObject({
      status: 'finished',
      result: 'timeout',
      version: terminalVersion,
      payout: mode === 'pve' ? 10 : 20,
    })
    expect(chosen).toMatchObject({ ok: false, reason: 'expired' })
    expect(await getGame(db, started.game.game_id)).toMatchObject({
      status: 'finished',
      result: 'timeout',
      version: terminalVersion,
      payout: mode === 'pve' ? 10 : 20,
      state: { phase: 'finished', winnerId: null },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
        delta: -10, reason: 'rps:bet', created_at: START,
      },
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `rps:payout:${started.game.game_id}:${terminalVersion}:0`,
        delta: 10, reason: 'rps:refund', created_at: DEADLINE,
      },
    ])
    if (mode === 'pvp') {
      expect(await getBalance(db, 'group-a', 'user-b')).toBe(100)
      expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([
        {
          group_id: 'group-a', user_id: 'user-b', ref_id: opponentDebitRef,
          delta: -10, reason: 'rps:bet', created_at: START + 1,
        },
        {
          group_id: 'group-a', user_id: 'user-b', ref_id: `rps:payout:${started.game.game_id}:${terminalVersion}:1`,
          delta: 10, reason: 'rps:refund', created_at: DEADLINE,
        },
      ])
    }
    expect(await expireRps(db, started.game.game_id, DEADLINE + 1)).toBeNull()
  })

  it('猜拳与 21 点、刮刮卡共享全群活跃局约束', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    const rps = await startPveOk(db, cfg, 'group-a', 'user-a', START)

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, START + 1, () => 0.5)).resolves.toMatchObject({
      ok: false,
      reason: 'busy',
      game: { game_id: rps.game.game_id },
    })
    await expect(startScratchcard(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, START + 2, () => 0.5)).resolves.toMatchObject({
      ok: false,
      reason: 'busy',
      game: { game_id: rps.game.game_id },
    })

    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', START + 999, rps.game.game_id)
    expect(await expireRps(db, rps.game.game_id, START + 1_000)).toMatchObject({ result: 'timeout' })

    const blackjack = await startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, START + 1_001, () => 0.5)
    expect(blackjack).toMatchObject({ ok: true, game: { game_type: 'blackjack', status: 'playing' } })
    if (!blackjack.ok) return

    await expect(startRpsPve(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, START + 1_002)).resolves.toMatchObject({
      ok: false,
      reason: 'busy',
      game: { game_id: blackjack.game.game_id },
    })
    await expect(startScratchcard(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, START + 1_002, () => 0.5)).resolves.toMatchObject({
      ok: false,
      reason: 'busy',
      game: { game_id: blackjack.game.game_id },
    })
  })

  it('猜拳冷却按自身快照计算，不与其他游戏互相触发', async () => {
    const { db } = await setup()
    const cfg = {
      ...defaultConfig,
      chips_enabled: false,
      rps_cooldown_seconds: 7,
      blackjack_cooldown_seconds: 30,
      scratchcard_cooldown_seconds: 11,
    }
    const rps = await startPveOk(db, cfg, 'group-a', 'user-a', START)
    expect(rps.game.cooldown_seconds).toBe(7)
    expect(await expireRps(db, rps.game.game_id, DEADLINE)).toMatchObject({ result: 'timeout' })

    const scratch = await startScratchcard(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, DEADLINE + 1, () => 0.5)
    expect(scratch).toMatchObject({ ok: true, game: { cooldown_seconds: 11 } })
    if (!scratch.ok) return
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', DEADLINE + 2, scratch.game.game_id)
    expect(await expireScratchcard(db, scratch.game.game_id, DEADLINE + 2)).toMatchObject({ result: 'timeout' })

    const blackjack = await startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, DEADLINE + 3, () => 0.5)
    expect(blackjack).toMatchObject({ ok: true, game: { cooldown_seconds: 30 } })
    if (!blackjack.ok) return
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', DEADLINE + 4, blackjack.game.game_id)
    expect(await expireGroup(db, 'group-a', DEADLINE + 4)).toMatchObject({ result: 'timeout' })

    const relaxed = {
      ...cfg,
      rps_cooldown_seconds: 0,
      blackjack_cooldown_seconds: 0,
      scratchcard_cooldown_seconds: 0,
    }
    await expect(startRpsPve(db, relaxed, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, DEADLINE + 5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 6_995 })
    await expect(startBlackjack(db, relaxed, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, DEADLINE + 5, () => 0.5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 29_999 })
    await expect(startScratchcard(db, relaxed, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, DEADLINE + 5, () => 0.5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 10_997 })

    const nextRps = await startPveOk(db, relaxed, 'group-a', 'user-a', 128_000)
    expect(nextRps.game.cooldown_seconds).toBe(0)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 128_000, nextRps.game.game_id)
    expect(await expireRps(db, nextRps.game.game_id, 128_000)).toMatchObject({ result: 'timeout' })

    const nextBlackjack = await startBlackjack(db, relaxed, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 151_004, () => 0.5)
    expect(nextBlackjack).toMatchObject({ ok: true, game: { cooldown_seconds: 0 } })
  })

  it('expireActiveGame 将过期猜拳路由到超时退款', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startPveOk(db, defaultConfig, 'group-a', 'user-a', START)

    expect(await expireActiveGame(db, 'group-a', DEADLINE - 1)).toBeNull()
    expect(await getGame(db, started.game.game_id)).toMatchObject({ version: 1, status: 'playing' })
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(1)

    expect(await expireActiveGame(db, 'group-a', DEADLINE)).toMatchObject({
      game_type: 'rps',
      status: 'finished',
      result: 'timeout',
      version: 2,
      payout: 10,
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
        delta: -10, reason: 'rps:bet', created_at: START,
      },
      {
        group_id: 'group-a', user_id: 'user-a', ref_id: `rps:payout:${started.game.game_id}:2:0`,
        delta: 10, reason: 'rps:refund', created_at: DEADLINE,
      },
    ])
    expect(await expireActiveGame(db, 'group-a', DEADLINE + 1)).toBeNull()
  })

  it('PK 对手 debitRef 随状态持久化，并作为对手奖金流水的扣款依据', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const joined = await joinOk(db, started.game, 'user-b', START + 1)
    const opponentDebitRef = joined.game.state.players[1]?.debitRef

    expect(opponentDebitRef?.startsWith(`rps:bet:${started.game.game_id}:`)).toBe(true)
    expect((await ledgerRows(db, 'group-a', 'user-b'))[0]?.ref_id).toBe(opponentDebitRef)

    await chooseOk(db, joined.game, 'user-a', 'rock', 2_000)
    const finished = await chooseOk(db, joined.game, 'user-b', 'paper', 2_001)

    expect(finished).toMatchObject({
      balance: 110,
      game: {
        status: 'finished',
        version: 4,
        result: 'complete',
        payout: 20,
        state: { winnerId: 'user-b', players: [{ payout: 0 }, { payout: 20 }] },
      },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(90)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([{
      group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`,
      delta: -10, reason: 'rps:bet', created_at: START,
    }])
    expect(await ledgerRows(db, 'group-a', 'user-b')).toEqual([
      {
        group_id: 'group-a', user_id: 'user-b', ref_id: opponentDebitRef,
        delta: -10, reason: 'rps:bet', created_at: START + 1,
      },
      {
        group_id: 'group-a', user_id: 'user-b', ref_id: `rps:payout:${started.game.game_id}:4:1`,
        delta: 20, reason: 'rps:payout', created_at: 2_001,
      },
    ])
  })

  it('对手 debitRef 与实际扣款不一致时拒绝推进且不产生结算流水', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100)
    const started = await startPvpOk(db, defaultConfig, 'group-a', 'user-a', START)
    const joined = await joinOk(db, started.game, 'user-b', START + 1)
    await replaceState(db, started.game.game_id, {
      ...joined.game.state,
      players: joined.game.state.players.map((player, index) => (
        index === 1 ? { ...player, debitRef: `rps:bet:${started.game.game_id}:missing` } : player
      )),
    })

    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id, choice: 'rock',
    }, 2_000)).resolves.toMatchObject({ ok: false, reason: 'conflict', game: { version: 2 } })
    await expect(chooseRps(db, {
      groupId: 'group-a', userId: 'user-b', gameId: started.game.game_id, choice: 'paper',
    }, 2_001)).resolves.toMatchObject({ ok: false, reason: 'conflict', game: { version: 2 } })

    expect(await getGame(db, started.game.game_id)).toMatchObject({
      status: 'playing',
      version: 2,
      result: null,
      payout: 0,
      state: {
        phase: 'waiting_choices',
        players: [
          { id: 'user-a', choice: null, payout: 0 },
          { id: 'user-b', choice: null, payout: 0 },
        ],
      },
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(90)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(90)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(1)
    expect(await ledgerRows(db, 'group-a', 'user-b')).toHaveLength(1)
  })
})
