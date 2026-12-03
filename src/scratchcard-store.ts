import type { DBStatement, PluginDB } from '@qqbot/sdk'
import type { RandomSource } from './cards.js'
import { betDebitStatement, getBalance, scratchPrizeStatement } from './chips.js'
import { configProblem, type Config } from './config.js'
import { cooldownRemaining, gameStartGuard } from './game-guard.js'
import {
  createScratchState,
  isScratchComplete,
  remainingScratchPayout,
  revealAllScratchCells,
  revealScratchCell,
  SCRATCHCARD_CELL_COUNT,
  type ScratchOutcome,
  type ScratchState,
} from './scratchcard.js'
import {
  GAME_COLUMNS,
  getActiveGame,
  getGame,
  type ScratchGame,
  type StartResult,
} from './store.js'

export type ScratchRevealResult =
  | { ok: true; game: ScratchGame; balance: number; stale?: boolean; completed?: boolean }
  | {
      ok: false
      reason: 'not_found' | 'forbidden' | 'expired' | 'already_revealed' | 'conflict'
      game?: ScratchGame
      balance?: number
    }

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(error.message)
}

async function getScratchGame(db: PluginDB, gameId: string): Promise<ScratchGame | null> {
  const game = await getGame(db, gameId)
  return game?.game_type === 'scratchcard' ? game : null
}

function payoutRollbackStatement(input: {
  game: ScratchGame
  nextState: ScratchState
  newVersion: number
  expectedResult: ScratchOutcome | null
  expectedPayout: number
}): DBStatement {
  const { game, nextState, newVersion, expectedResult, expectedPayout } = input
  return {
    sql: `
      UPDATE {games}
      SET state_json = ?, version = ?, payout = ?, status = ?, result = ?,
          updated_at = ?, expires_at = ?, finished_at = ?
      WHERE game_id = ?
        AND version = ?
        AND status = ?
        AND result IS ?
        AND payout = ?
        AND state_json = ?
        AND NOT EXISTS (
          SELECT 1 FROM {chip_ledger}
          WHERE group_id = {games}.group_id
            AND user_id = {games}.user_id
            AND ref_id = ?
        )
    `,
    params: [
      JSON.stringify(game.state),
      game.version,
      game.payout,
      game.status,
      game.result,
      game.updated_at,
      game.expires_at,
      game.finished_at,
      game.game_id,
      newVersion,
      expectedResult === null ? 'playing' : 'finished',
      expectedResult,
      expectedPayout,
      JSON.stringify(nextState),
      `scratch:payout:${game.game_id}:${newVersion}`,
    ],
  }
}

export async function startScratchcard(
  db: PluginDB,
  cfg: Config,
  input: { groupId: string; userId: string; userName: string },
  now: number,
  random?: RandomSource,
): Promise<StartResult<ScratchGame>> {
  if (configProblem(cfg)) return { ok: false, reason: 'config' }

  const bet = cfg.chips_enabled ? cfg.scratchcard_cost : 0
  const active = await getActiveGame(db, input.groupId)
  if (active) {
    return {
      ok: false,
      reason: 'busy',
      game: active,
      balance: await getBalance(db, input.groupId, input.userId),
    }
  }

  const retryAfterMs = await cooldownRemaining(db, input.groupId, 'scratchcard', now)
  if (retryAfterMs > 0) return { ok: false, reason: 'cooldown', retryAfterMs }

  const balance = await getBalance(db, input.groupId, input.userId)
  if (cfg.chips_enabled && balance < bet) return { ok: false, reason: 'insufficient', balance }

  const gameId = crypto.randomUUID()
  const state = createScratchState(random)
  const expiresAt = now + cfg.scratchcard_timeout_seconds * 1000
  const chipsEnabled = cfg.chips_enabled ? 1 : 0
  const guard = gameStartGuard({
    groupId: input.groupId,
    userId: input.userId,
    gameType: 'scratchcard',
    now,
    chipsEnabled: cfg.chips_enabled,
    bet,
  })

  const statements: DBStatement[] = [
    {
      sql: `
        INSERT INTO {games} (
          game_id, group_id, user_id, user_name, game_type, status, version, state_json,
          bet, chips_enabled, extra_charged, timeout_seconds, cooldown_seconds, result, payout,
          created_at, updated_at, expires_at, finished_at
        )
        SELECT ?, ?, ?, ?, 'scratchcard', 'playing', 1, ?, ?, ?, 0, ?, ?, NULL, 0, ?, ?, ?, NULL
        WHERE 1 = 1
          ${guard.sql}
      `,
      params: [
        gameId,
        input.groupId,
        input.userId,
        input.userName,
        JSON.stringify(state),
        bet,
        chipsEnabled,
        cfg.scratchcard_timeout_seconds,
        cfg.scratchcard_cooldown_seconds,
        now,
        now,
        expiresAt,
        ...guard.params,
      ],
    },
  ]

  if (cfg.chips_enabled) {
    statements.push(betDebitStatement(gameId, now, 'scratchcard'))
  }

  let cleanupIndex = -1
  if (cfg.chips_enabled) {
    cleanupIndex = statements.length
    statements.push({
      sql: `
        DELETE FROM {games}
        WHERE game_id = ?
          AND game_type = 'scratchcard'
          AND version = 1
          AND status = 'playing'
          AND result IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM {chip_ledger}
            WHERE group_id = {games}.group_id
              AND user_id = {games}.user_id
              AND ref_id = ?
              AND delta = -{games}.bet
          )
      `,
      params: [gameId, `bet:${gameId}`],
    })
  }

  let results
  try {
    results = await db.batch(statements)
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    const current = await getActiveGame(db, input.groupId)
    return {
      ok: false,
      reason: current ? 'busy' : 'conflict',
      game: current ?? undefined,
      balance: await getBalance(db, input.groupId, input.userId),
    }
  }

  if (results[0]?.changes !== 1) {
    const current = await getActiveGame(db, input.groupId)
    const latestBalance = await getBalance(db, input.groupId, input.userId)
    if (!current) {
      const remaining = await cooldownRemaining(db, input.groupId, 'scratchcard', now)
      if (remaining > 0) return { ok: false, reason: 'cooldown', retryAfterMs: remaining }
    }
    return {
      ok: false,
      reason: current
        ? 'busy'
        : cfg.chips_enabled && latestBalance < bet
          ? 'insufficient'
          : 'conflict',
      game: current ?? undefined,
      balance: latestBalance,
    }
  }

  if (cfg.chips_enabled && results[1]?.changes !== 1) {
    // D1 的 changes=0 不会回滚整批；必须确认未扣注的牌局已被同批次清理。
    if (results[cleanupIndex]?.changes !== 1) throw new Error('刮刮卡扣注失败，且未能清理牌局')
    return { ok: false, reason: 'conflict', balance: await getBalance(db, input.groupId, input.userId) }
  }

  const game = await getScratchGame(db, gameId)
  if (!game) throw new Error('开局后未找到刮刮卡牌局')
  return { ok: true, game, balance: await getBalance(db, input.groupId, input.userId) }
}

export async function revealScratchcard(
  db: PluginDB,
  input: {
    groupId: string
    userId: string
    gameId: string
    cellIndex: number
  },
  now: number,
): Promise<ScratchRevealResult> {
  const maxAttempts = SCRATCHCARD_CELL_COUNT + 1

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const loaded = await getGame(db, input.gameId)
    if (!loaded) return { ok: false, reason: 'not_found' }
    if (loaded.game_type !== 'scratchcard') return { ok: false, reason: 'conflict' }
    if (loaded.group_id !== input.groupId || loaded.user_id !== input.userId) {
      return { ok: false, reason: 'forbidden', game: loaded }
    }

    const current = loaded
    const currentBalance = await getBalance(db, input.groupId, input.userId)
    if (current.status === 'playing' && current.expires_at <= now) {
      const expired = await expireScratchcard(db, current.game_id, now)
      const game = expired ?? await getScratchGame(db, current.game_id)
      if (!game) return { ok: false, reason: 'not_found' }
      if (game.result === 'timeout') {
        return { ok: false, reason: 'expired', game, balance: await getBalance(db, input.groupId, input.userId) }
      }
      if (game.status === 'finished') {
        return { ok: true, game, balance: await getBalance(db, input.groupId, input.userId), stale: true }
      }
      if (attempt + 1 < maxAttempts) continue
      return { ok: false, reason: 'conflict', game, balance: await getBalance(db, input.groupId, input.userId) }
    }

    if (current.status === 'finished') {
      return { ok: true, game: current, balance: currentBalance, stale: true }
    }

    const target = current.state.cells[input.cellIndex]
    if (!target) return { ok: false, reason: 'conflict', game: current, balance: currentBalance }
    if (target.revealed) {
      return { ok: false, reason: 'already_revealed', game: current, balance: currentBalance }
    }

    let nextState: ScratchState
    try {
      nextState = revealScratchCell(current.state, input.cellIndex)
    } catch {
      return { ok: false, reason: 'conflict', game: current, balance: currentBalance }
    }

    const newVersion = current.version + 1
    const cellPayout = target.prize
    const newPayout = current.payout + cellPayout
    const finished = isScratchComplete(nextState)
    const result: ScratchOutcome | null = finished ? 'complete' : null
    const expiresAt = now + current.timeout_seconds * 1000
    const nextStateJson = JSON.stringify(nextState)
    const statements: DBStatement[] = [
      {
        sql: `
          UPDATE {games}
          SET state_json = ?, version = ?, payout = ?, status = ?, result = ?,
              updated_at = ?, expires_at = ?, finished_at = ?
          WHERE game_id = ?
            AND group_id = ?
            AND user_id = ?
            AND version = ?
            AND status = 'playing'
            AND result IS NULL
            AND expires_at > ?
            AND state_json = ?
            AND payout = ?
            AND json_extract(state_json, ?) = 0
        `,
        params: [
          nextStateJson,
          newVersion,
          newPayout,
          finished ? 'finished' : 'playing',
          result,
          now,
          expiresAt,
          finished ? now : null,
          input.gameId,
          input.groupId,
          input.userId,
          current.version,
          now,
          JSON.stringify(current.state),
          current.payout,
          `$.cells[${input.cellIndex}].revealed`,
        ],
      },
    ]

    const paidPrize = current.chips_enabled && cellPayout > 0
    let payoutIndex = -1
    let rollbackIndex = -1
    if (paidPrize) {
      payoutIndex = statements.length
      statements.push(scratchPrizeStatement(
        input.gameId,
        newVersion,
        result,
        cellPayout,
        now,
        current.payout,
        { index: input.cellIndex, prize: cellPayout },
      ))
      rollbackIndex = statements.length
      statements.push(payoutRollbackStatement({
        game: current,
        nextState,
        newVersion,
        expectedResult: result,
        expectedPayout: newPayout,
      }))
    }

    const results = await db.batch(statements)
    if (results[0]?.changes !== 1) {
      if (attempt + 1 < maxAttempts) continue

      const game = await getScratchGame(db, input.gameId)
      if (!game) return { ok: false, reason: 'not_found' }
      if (game.group_id !== input.groupId || game.user_id !== input.userId) {
        return { ok: false, reason: 'forbidden', game }
      }
      const balance = await getBalance(db, input.groupId, input.userId)
      if (game.status === 'playing' && game.expires_at <= now) {
        const expired = await expireScratchcard(db, game.game_id, now)
        const latest = expired ?? game
        return {
          ok: false,
          reason: latest.result === 'timeout' ? 'expired' : 'conflict',
          game: latest,
          balance: await getBalance(db, input.groupId, input.userId),
        }
      }
      if (game.status === 'finished') return { ok: true, game, balance, stale: true }
      if (game.state.cells[input.cellIndex]?.revealed) {
        return { ok: false, reason: 'already_revealed', game, balance }
      }
      return { ok: false, reason: 'conflict', game, balance }
    }

    if (paidPrize) {
      if (results[payoutIndex]?.changes !== 1) {
        if (results[rollbackIndex]?.changes !== 1) throw new Error('刮刮卡奖金写入失败，且未能恢复原牌局')
        const game = await getScratchGame(db, input.gameId)
        return {
          ok: false,
          reason: 'conflict',
          game: game ?? undefined,
          balance: await getBalance(db, input.groupId, input.userId),
        }
      }
      if (results[rollbackIndex]?.changes !== 0) throw new Error('刮刮卡奖金补偿误回滚了已入账的牌局')
    }

    const completed = results[0]?.changes === 1 && finished && result === 'complete'
    const game = await getScratchGame(db, input.gameId)
    if (!game) return { ok: false, reason: 'not_found' }
    return {
      ok: true,
      game,
      balance: await getBalance(db, input.groupId, input.userId),
      ...(completed ? { completed: true } : {}),
    }
  }

  return { ok: false, reason: 'conflict' }
}

export async function expireScratchcard(
  db: PluginDB,
  gameId: string,
  now: number,
): Promise<ScratchGame | null> {
  const current = await getScratchGame(db, gameId)
  if (!current || current.status !== 'playing' || current.expires_at > now) return null

  const nextState = revealAllScratchCells(current.state)
  const remainingPayout = remainingScratchPayout(current.state)
  const newVersion = current.version + 1
  const newPayout = current.payout + remainingPayout
  const nextStateJson = JSON.stringify(nextState)
  const statements: DBStatement[] = [
    {
      sql: `
        UPDATE {games}
        SET state_json = ?, version = ?, payout = ?, status = 'finished', result = 'timeout',
            updated_at = ?, finished_at = ?
        WHERE game_id = ?
          AND version = ?
          AND status = 'playing'
          AND result IS NULL
          AND expires_at <= ?
          AND state_json = ?
      `,
      params: [
        nextStateJson,
        newVersion,
        newPayout,
        now,
        now,
        gameId,
        current.version,
        now,
        JSON.stringify(current.state),
      ],
    },
  ]

  const paidPrize = current.chips_enabled && remainingPayout > 0
  let payoutIndex = -1
  let rollbackIndex = -1
  if (paidPrize) {
    payoutIndex = statements.length
    statements.push(scratchPrizeStatement(
      gameId,
      newVersion,
      'timeout',
      remainingPayout,
      now,
      current.payout,
    ))
    rollbackIndex = statements.length
    statements.push(payoutRollbackStatement({
      game: current,
      nextState,
      newVersion,
      expectedResult: 'timeout',
      expectedPayout: newPayout,
    }))
  }

  const results = await db.batch(statements)
  if (results[0]?.changes !== 1) return null

  if (paidPrize) {
    if (results[payoutIndex]?.changes !== 1) {
      if (results[rollbackIndex]?.changes !== 1) throw new Error('刮刮卡超时奖金写入失败，且未能恢复原牌局')
      throw new Error('刮刮卡超时奖金写入失败，原牌局已恢复')
    }
    if (results[rollbackIndex]?.changes !== 0) throw new Error('刮刮卡超时奖金补偿误回滚了已入账的牌局')
  }

  return getScratchGame(db, gameId)
}

export async function expireAllScratchcards(db: PluginDB, now: number): Promise<number> {
  const rows = await db.all<{ game_id: string }>(
    `
      SELECT game_id FROM {games}
      WHERE game_type = 'scratchcard' AND status = 'playing' AND expires_at <= ?
      ORDER BY expires_at, game_id
    `,
    now,
  )

  let expired = 0
  for (const row of rows) {
    if (await expireScratchcard(db, row.game_id, now)) expired += 1
  }
  return expired
}
