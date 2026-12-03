import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import { getBalance } from '../src/chips.js'
import { defaultConfig, type Config } from '../src/config.js'
import { expireActiveGame } from '../src/game-lifecycle.js'
import {
  createScratchState,
  SCRATCHCARD_CELL_COUNT,
  type ScratchState,
} from '../src/scratchcard.js'
import {
  expireAllScratchcards,
  expireScratchcard,
  revealScratchcard,
  startScratchcard,
} from '../src/scratchcard-store.js'
import {
  applyBlackjackAction,
  expireGroup,
  getActiveGame,
  getGame,
  initSchema,
  latestGame,
  startBlackjack,
  type ScratchGame,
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
  vi.restoreAllMocks()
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
  random?: () => number,
): Promise<{ game: ScratchGame; balance: number }> {
  const result = await startScratchcard(
    db,
    cfg,
    { groupId, userId, userName: `name-${userId}` },
    now,
    random,
  )
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`开局失败: ${JSON.stringify(result)}`)
  return result
}

async function revealOk(
  db: SqliteTestDB['db'],
  game: ScratchGame,
  cellIndex: number,
  now: number,
): Promise<ScratchGame> {
  const result = await revealScratchcard(db, {
    groupId: game.group_id,
    userId: game.user_id,
    gameId: game.game_id,
    cellIndex,
  }, now)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`刮格失败: ${result.reason}`)
  return result.game
}

async function replaceState(
  db: SqliteTestDB['db'],
  gameId: string,
  state: ScratchState,
): Promise<void> {
  await db.run('UPDATE {games} SET state_json = ? WHERE game_id = ?', JSON.stringify(state), gameId)
}

async function ledgerRows(
  db: SqliteTestDB['db'],
  groupId: string,
  userId: string,
): Promise<Array<{ group_id: string; user_id: string; ref_id: string; delta: number; reason: string }>> {
  return db.all(
    `SELECT group_id, user_id, ref_id, delta, reason FROM {chip_ledger}
     WHERE group_id = ? AND user_id = ? AND reason <> 'test'
     ORDER BY created_at, ref_id`,
    groupId,
    userId,
  )
}

function singlePrizeRandom(): () => number {
  const values = [0, ...Array.from({ length: 8 }, () => 0.5)]
  return () => values.shift()!
}

describe('刮刮卡持久化与资金安全', () => {
  it('按固定成本扣款，并写清群、用户、引用、金额和原因', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)

    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => 0.5)

    expect(started.game).toMatchObject({
      game_type: 'scratchcard',
      bet: 10,
      chips_enabled: true,
      timeout_seconds: 300,
      cooldown_seconds: 10,
      status: 'playing',
      version: 1,
      payout: 0,
      expires_at: 301_000,
    })
    expect(started.game.state.cells).toHaveLength(SCRATCHCARD_CELL_COUNT)
    expect(started.balance).toBe(90)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([{
      group_id: 'group-a',
      user_id: 'user-a',
      ref_id: `bet:${started.game.game_id}`,
      delta: -10,
      reason: 'scratchcard:bet',
    }])
  })

  it('余额不足不建局，免费局不写任何流水', async () => {
    const { db } = await setup()
    await expect(startScratchcard(db, defaultConfig, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 1_000, () => 0.5)).resolves.toMatchObject({ ok: false, reason: 'insufficient', balance: 0 })
    expect(await getActiveGame(db, 'group-a')).toBeNull()

    const free = await startOk(db, { ...defaultConfig, chips_enabled: false }, 'group-a', 'user-a', 1_000, () => 0.5)
    expect(free.game).toMatchObject({ bet: 0, chips_enabled: false })
    expect(free.balance).toBe(0)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
  })

  it('开局扣注冲突时同批次删除未收费牌局', async () => {
    const { db } = await setup()
    const gameId = '11111111-1111-4111-8111-111111111111'
    await seed(db, 'group-a', 'user-a', 100)
    await db.run(
      `INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
       VALUES (?, ?, ?, 0, 'test', 0)`,
      'group-a', 'user-a', `bet:${gameId}`,
    )
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(gameId)

    await expect(startScratchcard(db, defaultConfig, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 1_000, () => 0.5)).resolves.toMatchObject({ ok: false, reason: 'conflict' })
    expect(await getActiveGame(db, 'group-a')).toBeNull()
    expect(await latestGame(db, 'group-a')).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
  })

  it('21 点与刮刮卡共享全群活跃局约束', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, blackjack_cooldown_seconds: 0 }
    await seed(db, 'group-a', 'user-a', 1_000)
    await seed(db, 'group-a', 'user-b', 1_000, 'seed:group-a:user-b')
    const scratch = await startOk(db, cfg, 'group-a', 'user-a', 1_000, () => 0)

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, 1_001, () => 0)).resolves.toMatchObject({ ok: false, reason: 'busy', game: { game_id: scratch.game.game_id } })

    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, scratch.game.game_id)
    await expireScratchcard(db, scratch.game.game_id, 2_000)
    const blackjack = await startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-b', userName: 'B',
    }, 2_001, () => 0.5)
    expect(blackjack.ok).toBe(true)
    if (!blackjack.ok) return
    expect(blackjack.game.status).toBe('playing')

    await expect(startScratchcard(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_002, () => 0.5)).resolves.toMatchObject({ ok: false, reason: 'busy', game: { game_id: blackjack.game.game_id } })
  })

  it('21 点与刮刮卡互不触发冷却，同类型仍按自己的快照冷却', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    const scratch = await startOk(db, cfg, 'group-a', 'user-a', 1_000, () => 0.5)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, scratch.game.game_id)
    await expireScratchcard(db, scratch.game.game_id, 2_000)

    const blackjack = await startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_001, () => 0.5)
    expect(blackjack).toMatchObject({ ok: true, game: { game_type: 'blackjack', cooldown_seconds: 10 } })
    if (!blackjack.ok) return
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 2_001, blackjack.game.game_id)
    await expireGroup(db, 'group-a', 2_002)

    await expect(startScratchcard(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_003, () => 0.5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 9_997 })

    const nextScratch = await startOk(db, cfg, 'group-a', 'user-a', 12_000, () => 0.5)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 11_999, nextScratch.game.game_id)
    await expireScratchcard(db, nextScratch.game.game_id, 12_001)

    await expect(startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 12_002, () => 0.5)).resolves.toMatchObject({ ok: true, game: { game_type: 'blackjack' } })
  })

  it('两种游戏分别读取自己的结束局冷却快照', async () => {
    const { db } = await setup()
    const cfg = {
      ...defaultConfig,
      chips_enabled: false,
      blackjack_cooldown_seconds: 30,
      scratchcard_cooldown_seconds: 7,
    }
    const scratch = await startOk(db, cfg, 'group-a', 'user-a', 1_000, () => 0.5)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, scratch.game.game_id)
    await expireScratchcard(db, scratch.game.game_id, 2_000)

    const blackjack = await startBlackjack(db, cfg, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_001, () => 0.5)
    expect(blackjack.ok).toBe(true)
    if (!blackjack.ok) return
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 2_001, blackjack.game.game_id)
    await expireGroup(db, 'group-a', 2_002)

    const shortened = {
      ...cfg,
      blackjack_cooldown_seconds: 0,
      scratchcard_cooldown_seconds: 0,
    }
    await expect(startScratchcard(db, shortened, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_003, () => 0.5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 6_997 })
    await expect(startBlackjack(db, shortened, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 2_003, () => 0.5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 29_999 })

    const nextScratch = await startOk(db, shortened, 'group-a', 'user-a', 9_000, () => 0.5)
    expect(nextScratch.game.cooldown_seconds).toBe(0)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 8_999, nextScratch.game.game_id)
    await expireScratchcard(db, nextScratch.game.game_id, 9_000)

    const nextBlackjack = await startBlackjack(db, shortened, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, 32_002, () => 0.5)
    expect(nextBlackjack).toMatchObject({ ok: true, game: { cooldown_seconds: 0 } })
  })

  it('冷却预检后若刚产生同类型结束局，原子 INSERT 守卫仍阻止刮刮卡且不扣注', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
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
          ) VALUES (?, ?, ?, ?, 'scratchcard', 'finished', 1, ?, 0, 0, 0, 300, 10, 'timeout', 0, ?, ?, ?, ?)`,
          'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          'group-a', 'user-a', 'A',
          JSON.stringify({ cells: Array.from({ length: 9 }, () => ({ prize: 0, symbol: '🍋', revealed: true })) }),
          now - 3, now - 2, now - 2, now - 2,
        )
        await db.run(
          `INSERT INTO {games} (
            game_id, group_id, user_id, user_name, game_type, status, version, state_json,
            bet, chips_enabled, extra_charged, timeout_seconds, cooldown_seconds, result, payout,
            created_at, updated_at, expires_at, finished_at
          ) VALUES (?, ?, ?, ?, 'blackjack', 'finished', 1, ?, 0, 0, 0, 300, 999, 'loss', 0, ?, ?, ?, ?)`,
          'ffffffff-ffff-4fff-8fff-ffffffffffff',
          'group-a', 'user-a', 'A',
          JSON.stringify({ deck: [], player: [], dealer: [], actions: 0, doubled: false }),
          now - 2, now - 1, now - 1, now - 1,
        )
      }
      return originalBatch(statements)
    }

    await expect(startScratchcard(db, defaultConfig, {
      groupId: 'group-a', userId: 'user-a', userName: 'A',
    }, now, () => 0.5)).resolves.toEqual({ ok: false, reason: 'cooldown', retryAfterMs: 9_998 })
    expect(await getActiveGame(db, 'group-a')).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
  })

  it('并发开局只允许一个赢家且只扣一次', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    await seed(db, 'group-a', 'user-b', 100, 'seed:group-a:user-b')

    const results = await Promise.all([
      startScratchcard(db, defaultConfig, { groupId: 'group-a', userId: 'user-a', userName: 'A' }, 1_000, () => 0.5),
      startScratchcard(db, defaultConfig, { groupId: 'group-a', userId: 'user-b', userName: 'B' }, 1_000, () => 0.5),
    ])

    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok)).toHaveLength(1)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(1)
    expect(await ledgerRows(db, 'group-a', 'user-b')).toHaveLength(0)
  })

  it('缺失、越权和错误游戏类型会被防御性拒绝', async () => {
    const { db } = await setup()
    const started = await startOk(db, { ...defaultConfig, chips_enabled: false }, 'group-a', 'user-a', 1_000, () => 0.5)

    await expect(revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: 'missing', cellIndex: 0,
    }, 2_000)).resolves.toMatchObject({ ok: false, reason: 'not_found' })
    await expect(revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-b', gameId: started.game.game_id, cellIndex: 0,
    }, 2_000)).resolves.toMatchObject({ ok: false, reason: 'forbidden' })
    await expect(applyBlackjackAction(db, defaultConfig, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      expectedVersion: 1, action: 'stand',
    }, 2_000)).resolves.toMatchObject({ ok: false, reason: 'conflict' })
    expect((await getGame(db, started.game.game_id))).toMatchObject({ version: 1, status: 'playing' })
  })

  it('有效刮格重置超时，重复格不修改，旧牌面对象仍可刮其他格', async () => {
    const { db } = await setup()
    const started = await startOk(db, { ...defaultConfig, chips_enabled: false }, 'group-a', 'user-a', 1_000, () => 0.5)
    const revealed = await revealOk(db, started.game, 0, 2_000)
    expect(revealed).toMatchObject({ version: 2, status: 'playing', expires_at: 302_000 })

    const duplicate = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 0,
    }, 2_001)
    expect(duplicate).toMatchObject({ ok: false, reason: 'already_revealed', game: { version: 2 } })

    const second = await revealOk(db, started.game, 1, 2_002)
    expect(second).toMatchObject({ version: 3, status: 'playing', updated_at: 2_002 })
    expect(second.state.cells.filter((cell) => cell.revealed)).toHaveLength(2)

    const invalid = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 9,
    }, 2_003)
    expect(invalid).toMatchObject({ ok: false, reason: 'conflict', game: { version: 3 } })
  })

  it('第 9 格完成结算，单格奖金绑定实际格子且旧按钮不再发奖', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => 0)
    await replaceState(db, started.game.game_id, {
      cells: Array.from({ length: 9 }, (_, index) => ({
        prize: index === 8 ? 30 : 0,
        symbol: index === 8 ? '💎' : '🍋',
        revealed: index < 8,
      })),
    })

    const result = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 8,
    }, 2_000)
    expect(result).toMatchObject({
      ok: true,
      completed: true,
      game: { status: 'finished', result: 'complete', version: 2, payout: 30, finished_at: 2_000 },
    })
    if (!result.ok) return
    const finished = result.game
    expect(finished.state.cells.every((cell) => cell.revealed)).toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(120)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      { group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${finished.game_id}`, delta: -10, reason: 'scratchcard:bet' },
      { group_id: 'group-a', user_id: 'user-a', ref_id: `scratch:payout:${finished.game_id}:2`, delta: 30, reason: 'scratchcard:payout' },
    ])

    const duplicate = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: finished.game_id,
      cellIndex: 8,
    }, 2_001)
    expect(duplicate).toMatchObject({ ok: true, stale: true, game: { version: 2 } })
    expect(duplicate.ok && duplicate.completed).not.toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(120)
  })

  it('并发刮同一格只生效一次', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => 0)

    const results = await Promise.all([0, 1].map(() => revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 0,
    }, 2_000)))

    expect(results.filter((result) => result.ok && !result.stale)).toHaveLength(1)
    expect(results.filter((result) => !result.ok && result.reason === 'already_revealed')).toHaveLength(1)
    expect((await getGame(db, started.game.game_id))).toMatchObject({ version: 2 })
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(2)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(120)
  })

  it('并发刮不同格基于最新状态重试，两格都成功', async () => {
    const { db } = await setup()
    const started = await startOk(db, { ...defaultConfig, chips_enabled: false }, 'group-a', 'user-a', 1_000, () => 0.5)

    const results = await Promise.all([0, 1].map((cellIndex) => revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex,
    }, 2_000)))

    expect(results.filter((result) => result.ok && !result.stale)).toHaveLength(2)
    expect(results.filter((result) => result.ok && result.completed)).toHaveLength(0)
    const game = await getGame(db, started.game.game_id)
    expect(game?.version).toBe(3)
    if (game?.game_type !== 'scratchcard') throw new Error('类型错误')
    expect(game.state.cells.filter((cell) => cell.revealed)).toHaveLength(2)
  })

  it('并发终局只有本次完成牌局的请求返回 completed', async () => {
    const { db } = await setup()
    const started = await startOk(db, { ...defaultConfig, chips_enabled: false }, 'group-a', 'user-a', 1_000, () => 0.5)
    await replaceState(db, started.game.game_id, {
      cells: Array.from({ length: 9 }, (_, index) => ({
        prize: 0,
        symbol: '🍋',
        revealed: index < 7,
      })),
    })

    let gameReads = 0
    let markPostCommitRead!: () => void
    let releasePostCommitRead!: () => void
    const postCommitRead = new Promise<void>((resolve) => { markPostCommitRead = resolve })
    const postCommitGate = new Promise<void>((resolve) => { releasePostCommitRead = resolve })
    const racingDb: PluginDB = {
      ...db,
      async first<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
        if (/FROM \{games\} WHERE game_id = \?/.test(sql)) {
          gameReads += 1
          if (gameReads === 2) {
            markPostCommitRead()
            await postCommitGate
          }
        }
        return db.first<T>(sql, ...params)
      },
    }

    const firstPromise = revealScratchcard(racingDb, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 7,
    }, 2_000)
    await postCommitRead
    const second = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 8,
    }, 2_001)
    releasePostCommitRead()
    const first = await firstPromise

    expect(first).toMatchObject({ ok: true, game: { status: 'finished', version: 3 } })
    expect(first.ok && first.completed).not.toBe(true)
    expect(second).toMatchObject({ ok: true, completed: true, game: { status: 'finished', version: 3 } })
    expect([first, second].filter((result) => result.ok && result.completed === true)).toHaveLength(1)
  })

  it('超时自动刮完，只合并剩余奖金且重复执行幂等', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const values = [0, 0, ...Array.from({ length: 7 }, () => 0.5)]
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => values.shift()!)
    const afterFirst = await revealOk(db, started.game, 0, 2_000)
    expect(afterFirst.payout).toBe(30)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 2_999, started.game.game_id)

    const expired = await expireScratchcard(db, started.game.game_id, 3_000)
    expect(expired).toMatchObject({
      status: 'finished', result: 'timeout', version: 3, payout: 60, finished_at: 3_000,
    })
    expect(expired?.state.cells.every((cell) => cell.revealed)).toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(150)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([
      { group_id: 'group-a', user_id: 'user-a', ref_id: `bet:${started.game.game_id}`, delta: -10, reason: 'scratchcard:bet' },
      { group_id: 'group-a', user_id: 'user-a', ref_id: `scratch:payout:${started.game.game_id}:2`, delta: 30, reason: 'scratchcard:payout' },
      { group_id: 'group-a', user_id: 'user-a', ref_id: `scratch:payout:${started.game.game_id}:3`, delta: 30, reason: 'scratchcard:payout' },
    ])
    expect(await expireScratchcard(db, started.game.game_id, 3_001)).toBeNull()
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(150)
  })

  it('点击撞上超时会调用自动刮完并返回 expired', async () => {
    const { db } = await setup()
    const started = await startOk(db, { ...defaultConfig, chips_enabled: false }, 'group-a', 'user-a', 1_000, () => 0)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, started.game.game_id)

    const result = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 0,
    }, 2_000)

    expect(result).toMatchObject({ ok: false, reason: 'expired', game: { result: 'timeout', version: 2 } })
    if (!result.ok && result.game) expect(result.game.state.cells.every((cell) => cell.revealed)).toBe(true)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
  })

  it('cron 与手动刮格竞争时只有一个最终版本', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, singlePrizeRandom())
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, started.game.game_id)

    const [expired, revealed] = await Promise.all([
      expireScratchcard(db, started.game.game_id, 2_000),
      revealScratchcard(db, {
        groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
        cellIndex: 0,
      }, 2_000),
    ])

    expect([expired, revealed].filter((value) => value !== null)).toHaveLength(2)
    expect((await getGame(db, started.game.game_id))).toMatchObject({ version: 2, result: 'timeout', payout: 30 })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(120)
    expect(await ledgerRows(db, 'group-a', 'user-a')).toHaveLength(2)
  })

  it('expireAllScratchcards 只处理过期刮刮卡并返回实际处理数', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    const first = await startOk(db, cfg, 'group-a', 'user-a', 1_000, () => 0.5)
    const second = await startOk(db, cfg, 'group-b', 'user-a', 1_000, () => 0.5)
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, first.game.game_id)

    expect(await expireAllScratchcards(db, 2_000)).toBe(1)
    expect(await expireAllScratchcards(db, 2_000)).toBe(0)
    expect(await getGame(db, first.game.game_id)).toMatchObject({ result: 'timeout', version: 2 })
    expect(await getGame(db, second.game.game_id)).toMatchObject({ status: 'playing', version: 1 })
  })

  it('实际扣注缺失时，单格奖金失败会恢复原牌局', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => 0)
    await db.run(
      'DELETE FROM {chip_ledger} WHERE group_id = ? AND user_id = ? AND ref_id = ?',
      'group-a', 'user-a', `bet:${started.game.game_id}`,
    )

    const result = await revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 0,
    }, 2_000)

    expect(result).toMatchObject({ ok: false, reason: 'conflict', game: { version: 1, payout: 0, status: 'playing' } })
    expect(await getGame(db, started.game.game_id)).toMatchObject({
      version: 1, payout: 0, status: 'playing', result: null, updated_at: 1_000, expires_at: 301_000,
    })
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
  })

  it('实际扣注缺失时，超时合并奖金失败也会恢复原牌局', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => 0)
    await db.run(
      'DELETE FROM {chip_ledger} WHERE group_id = ? AND user_id = ? AND ref_id = ?',
      'group-a', 'user-a', `bet:${started.game.game_id}`,
    )
    await db.run('UPDATE {games} SET expires_at = ? WHERE game_id = ?', 1_999, started.game.game_id)

    await expect(expireScratchcard(db, started.game.game_id, 2_000)).rejects.toThrow('原牌局已恢复')
    expect(await getGame(db, started.game.game_id)).toMatchObject({
      version: 1, payout: 0, status: 'playing', result: null, updated_at: 1_000, expires_at: 1_999,
    })
    expect(await ledgerRows(db, 'group-a', 'user-a')).toEqual([])
  })

  it('奖金 ref 已存在时补偿不得误回滚，并明确报错', async () => {
    const { db } = await setup()
    await seed(db, 'group-a', 'user-a', 100)
    const started = await startOk(db, defaultConfig, 'group-a', 'user-a', 1_000, () => 0)
    await db.run(
      `INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
       VALUES (?, ?, ?, 0, 'test', 0)`,
      'group-a', 'user-a', `scratch:payout:${started.game.game_id}:2`,
    )

    await expect(revealScratchcard(db, {
      groupId: 'group-a', userId: 'user-a', gameId: started.game.game_id,
      cellIndex: 0,
    }, 2_000)).rejects.toThrow('未能恢复原牌局')
    expect(await getGame(db, started.game.game_id)).toMatchObject({ version: 2, payout: 30, status: 'playing' })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(90)
  })

  it('统一生命周期按类型路由，未过期时不修改', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    const scratch = await startOk(db, cfg, 'group-a', 'user-a', 1_000, () => 0.5)
    expect(await expireActiveGame(db, 'group-a', 1_999)).toBeNull()
    expect(await expireActiveGame(db, 'group-a', 301_000)).toMatchObject({ game_type: 'scratchcard', result: 'timeout' })

    const blackjack = await startBlackjack(db, cfg, {
      groupId: 'group-b', userId: 'user-a', userName: 'A',
    }, 1_000, () => 0.5)
    expect(blackjack.ok).toBe(true)
    if (!blackjack.ok) return
    expect(blackjack.game.status).toBe('playing')
    expect(await expireActiveGame(db, 'group-b', 301_000)).toMatchObject({ game_type: 'blackjack', result: 'timeout' })
  })

  it('latestGame 支持类型过滤，未知类型解析明确报错', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, chips_enabled: false }
    const scratch = await startOk(db, cfg, 'group-a', 'user-a', 1_000, () => 0.5)
    expect(await latestGame(db, 'group-a', 'blackjack')).toBeNull()
    expect(await latestGame(db, 'group-a', 'scratchcard')).toMatchObject({ game_id: scratch.game.game_id })

    await db.run(
      `INSERT INTO {games} (
        game_id, group_id, user_id, user_name, game_type, status, version, state_json,
        bet, chips_enabled, extra_charged, timeout_seconds, cooldown_seconds, result, payout,
        created_at, updated_at, expires_at, finished_at
      ) VALUES (?, ?, ?, ?, 'unknown', 'finished', 1, ?, 0, 0, 0, 300, 10, NULL, 0, ?, ?, ?, ?)`,
      'unknown-game', 'group-a', 'user-a', 'A', '{}', 2_000, 2_000, 2_000, 2_000,
    )
    await expect(getGame(db, 'unknown-game')).rejects.toThrow('未知游戏类型')
  })
})
