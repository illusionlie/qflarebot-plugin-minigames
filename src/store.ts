import type { DBStatement, PluginDB } from '@qqbot/sdk'
import {
  applyBlackjackAction as applyBlackjackActionToState,
  canDouble,
  dealBlackjack,
  initialOutcome,
  payoutForOutcome,
  type BlackjackAction,
  type BlackjackOutcome,
  type BlackjackState,
} from './blackjack.js'
import type { RandomSource } from './cards.js'
import { configProblem, type Config } from './config.js'
import { cooldownRemaining, gameStartGuard } from './game-guard.js'
import type { RpsOutcome, RpsState } from './rps.js'
import type { ScratchOutcome, ScratchState } from './scratchcard.js'
import {
  betDebitStatement,
  doubleDebitStatement,
  getBalance,
  payoutStatement,
} from './chips.js'

export interface GameRow {
  game_id: string
  group_id: string
  user_id: string
  user_name: string
  game_type: string
  status: 'playing' | 'finished'
  version: number
  state_json: string
  bet: number
  chips_enabled: number
  extra_charged: number
  timeout_seconds: number
  cooldown_seconds: number
  result: string | null
  payout: number
  created_at: number
  updated_at: number
  expires_at: number
  finished_at: number | null
}

type GameColumns = Omit<GameRow, 'chips_enabled' | 'extra_charged' | 'state_json' | 'result'>

export type BlackjackGame = Omit<GameColumns, 'result'> & {
  game_type: 'blackjack'
  chips_enabled: boolean
  extra_charged: boolean
  state: BlackjackState
  result: BlackjackOutcome | null
}

export type ScratchGame = Omit<GameColumns, 'result'> & {
  game_type: 'scratchcard'
  chips_enabled: boolean
  extra_charged: boolean
  state: ScratchState
  result: ScratchOutcome | null
}

export type RpsGame = Omit<GameColumns, 'result'> & {
  game_type: 'rps'
  chips_enabled: boolean
  extra_charged: boolean
  state: RpsState
  result: RpsOutcome | null
}

export type Game = BlackjackGame | ScratchGame | RpsGame

export type StartResult<T extends Game = Game> =
  | { ok: true; game: T; balance: number }
  | { ok: false; reason: 'cooldown'; retryAfterMs: number }
  | {
      ok: false
      reason: 'busy' | 'insufficient' | 'invalid_bet' | 'config' | 'conflict'
      game?: Game
      balance?: number
    }

export type ActionResult<T extends Game = BlackjackGame> =
  | { ok: true; game: T; stale?: boolean }
  | {
      ok: false
      reason:
        | 'not_found'
        | 'forbidden'
        | 'expired'
        | 'insufficient'
        | 'cannot_double'
        | 'conflict'
      game?: Game
      balance?: number
    }

export const GAME_COLUMNS = `
  game_id, group_id, user_id, user_name, game_type, status, version, state_json,
  bet, chips_enabled, extra_charged, timeout_seconds, cooldown_seconds, result, payout,
  created_at, updated_at, expires_at, finished_at
`

export function toGame(row: GameRow): Game {
  const {
    state_json,
    result,
    chips_enabled,
    extra_charged,
    ...columns
  } = row
  const common = {
    ...columns,
    chips_enabled: chips_enabled === 1,
    extra_charged: extra_charged === 1,
  }

  switch (row.game_type) {
    case 'blackjack':
      return {
        ...common,
        game_type: 'blackjack',
        state: JSON.parse(state_json) as BlackjackState,
        result: result as BlackjackOutcome | null,
      }
    case 'scratchcard':
      return {
        ...common,
        game_type: 'scratchcard',
        state: JSON.parse(state_json) as ScratchState,
        result: result as ScratchOutcome | null,
      }
    case 'rps':
      return {
        ...common,
        game_type: 'rps',
        state: JSON.parse(state_json) as RpsState,
        result: result as RpsOutcome | null,
      }
    default:
      throw new Error(`未知游戏类型: ${row.game_type}`)
  }
}

function isBlackjackGame(game: Game): game is BlackjackGame {
  return game.game_type === 'blackjack'
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(error.message)
}

function isDuplicateColumnError(error: unknown): boolean {
  return error instanceof Error && /duplicate column name/i.test(error.message)
}

export async function initSchema(db: PluginDB): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS {games} (
      game_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      game_type TEXT NOT NULL,
      status TEXT NOT NULL,
      version INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      bet INTEGER NOT NULL,
      chips_enabled INTEGER NOT NULL,
      extra_charged INTEGER NOT NULL DEFAULT 0,
      timeout_seconds INTEGER NOT NULL,
      cooldown_seconds INTEGER NOT NULL DEFAULT 10,
      result TEXT,
      payout INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      finished_at INTEGER
    ) WITHOUT ROWID;

    CREATE UNIQUE INDEX IF NOT EXISTS {games_one_active_per_group}
      ON {games}(group_id) WHERE status = 'playing';

    CREATE INDEX IF NOT EXISTS {games_playing_expiry}
      ON {games}(expires_at) WHERE status = 'playing';

    CREATE INDEX IF NOT EXISTS {games_group_finished_recent}
      ON {games}(group_id, finished_at DESC) WHERE status = 'finished';

    CREATE INDEX IF NOT EXISTS {games_group_type_finished_recent}
      ON {games}(group_id, game_type, finished_at DESC, game_id DESC) WHERE status = 'finished';

    CREATE TABLE IF NOT EXISTS {chip_ledger} (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(group_id, user_id, ref_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS {checkins} (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      last_checkin_at INTEGER NOT NULL,
      PRIMARY KEY(group_id, user_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS {member_names} (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(group_id, user_id)
    ) WITHOUT ROWID;
  `)

  try {
    await db.exec('ALTER TABLE {games} ADD COLUMN cooldown_seconds INTEGER NOT NULL DEFAULT 10')
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error
  }
}

export async function startBlackjack(
  db: PluginDB,
  cfg: Config,
  input: { groupId: string; userId: string; userName: string; bet?: number },
  now: number,
  random?: RandomSource,
): Promise<StartResult<BlackjackGame>> {
  if (configProblem(cfg)) return { ok: false, reason: 'config' }

  const bet = cfg.chips_enabled ? input.bet ?? cfg.blackjack_default_bet : 0
  if (
    cfg.chips_enabled
    && (!Number.isSafeInteger(bet) || bet < cfg.blackjack_min_bet || bet > cfg.blackjack_max_bet)
  ) {
    return { ok: false, reason: 'invalid_bet' }
  }

  const active = await getActiveGame(db, input.groupId)
  if (active) {
    return {
      ok: false,
      reason: 'busy',
      game: active,
      balance: await getBalance(db, input.groupId, input.userId),
    }
  }

  const retryAfterMs = await cooldownRemaining(db, input.groupId, 'blackjack', now)
  if (retryAfterMs > 0) return { ok: false, reason: 'cooldown', retryAfterMs }

  const balance = await getBalance(db, input.groupId, input.userId)
  if (cfg.chips_enabled && balance < bet) return { ok: false, reason: 'insufficient', balance }

  const gameId = crypto.randomUUID()
  const state = dealBlackjack(random)
  const outcome = initialOutcome(state)
  const timeoutMs = cfg.blackjack_timeout_seconds * 1000
  const expiresAt = now + timeoutMs
  const payout = outcome && cfg.chips_enabled ? payoutForOutcome(outcome, bet) : 0
  const chipsEnabled = cfg.chips_enabled ? 1 : 0
  const guard = gameStartGuard({
    groupId: input.groupId,
    userId: input.userId,
    gameType: 'blackjack',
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
        SELECT ?, ?, ?, ?, 'blackjack', 'playing', 1, ?, ?, ?, 0, ?, ?, NULL, 0, ?, ?, ?, NULL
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
        cfg.blackjack_timeout_seconds,
        cfg.blackjack_cooldown_seconds,
        now,
        now,
        expiresAt,
        ...guard.params,
      ],
    },
  ]

  if (cfg.chips_enabled) statements.push(betDebitStatement(gameId, now))

  let cleanupIndex = -1
  if (cfg.chips_enabled) {
    cleanupIndex = statements.length
    statements.push({
      sql: `
        DELETE FROM {games}
        WHERE game_id = ?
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

  let finishIndex = -1
  if (outcome) {
    finishIndex = statements.length
    statements.push({
      sql: `
        UPDATE {games}
        SET status = 'finished', result = ?, payout = ?, updated_at = ?, finished_at = ?
        WHERE game_id = ?
          AND version = 1
          AND status = 'playing'
          AND result IS NULL
          AND (
            ? = 0
            OR EXISTS (
              SELECT 1 FROM {chip_ledger}
              WHERE group_id = {games}.group_id
                AND user_id = {games}.user_id
                AND ref_id = ?
                AND delta = -{games}.bet
            )
          )
      `,
      params: [outcome, payout, now, now, gameId, chipsEnabled, `bet:${gameId}`],
    })
    if (cfg.chips_enabled && payout > 0) {
      statements.push(payoutStatement(gameId, 1, outcome, payout, now))
    }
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
      const retryAfterMs = await cooldownRemaining(db, input.groupId, 'blackjack', now)
      if (retryAfterMs > 0) return { ok: false, reason: 'cooldown', retryAfterMs }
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
    // D1 的 changes=0 不会回滚整批；清理语句与开局同批次提交，避免出现未扣注的可见牌局。
    if (results[cleanupIndex]?.changes !== 1) throw new Error('开局扣注失败，且未能清理牌局')
    return { ok: false, reason: 'conflict', balance: await getBalance(db, input.groupId, input.userId) }
  }

  if (outcome) {
    if (results[finishIndex]?.changes !== 1) throw new Error('开局结算未能更新牌局状态')
    if (cfg.chips_enabled && payout > 0 && results[finishIndex + 1]?.changes !== 1) {
      throw new Error('开局结算未能写入返还流水')
    }
  }

  const game = await getGame(db, gameId)
  if (!game) throw new Error('开局后未找到牌局')
  if (game.game_type !== 'blackjack') throw new Error('开局后牌局类型不正确')
  return { ok: true, game, balance: await getBalance(db, input.groupId, input.userId) }
}

export async function getActiveGame(
  db: PluginDB,
  groupId: string,
  gameType?: string,
): Promise<Game | null> {
  const row = gameType
    ? await db.first<GameRow>(
      `SELECT ${GAME_COLUMNS} FROM {games} WHERE group_id = ? AND status = 'playing' AND game_type = ? LIMIT 1`,
      groupId,
      gameType,
    )
    : await db.first<GameRow>(
      `SELECT ${GAME_COLUMNS} FROM {games} WHERE group_id = ? AND status = 'playing' LIMIT 1`,
      groupId,
    )
  return row ? toGame(row) : null
}

export async function latestGame(
  db: PluginDB,
  groupId: string,
  gameType?: string,
): Promise<Game | null> {
  const row = gameType
    ? await db.first<GameRow>(
      `SELECT ${GAME_COLUMNS} FROM {games} WHERE group_id = ? AND game_type = ? ORDER BY created_at DESC, game_id DESC LIMIT 1`,
      groupId,
      gameType,
    )
    : await db.first<GameRow>(
      `SELECT ${GAME_COLUMNS} FROM {games} WHERE group_id = ? ORDER BY created_at DESC, game_id DESC LIMIT 1`,
      groupId,
    )
  return row ? toGame(row) : null
}

export async function getGame(db: PluginDB, gameId: string): Promise<Game | null> {
  const row = await db.first<GameRow>(
    `SELECT ${GAME_COLUMNS} FROM {games} WHERE game_id = ?`,
    gameId,
  )
  return row ? toGame(row) : null
}

/** 21 点专用超时结算；跨游戏生命周期请使用 game-lifecycle.ts。 */
export async function expireGroup(db: PluginDB, groupId: string, now: number): Promise<BlackjackGame | null> {
  const row = await db.first<GameRow>(
    `
      UPDATE {games}
      SET status = 'finished', result = 'timeout', payout = 0,
          version = version + 1, updated_at = ?, finished_at = ?
      WHERE group_id = ?
        AND game_type = 'blackjack'
        AND status = 'playing'
        AND expires_at <= ?
      RETURNING ${GAME_COLUMNS}
    `,
    now,
    now,
    groupId,
    now,
  )
  if (!row) return null
  const game = toGame(row)
  if (game.game_type !== 'blackjack') throw new Error('21 点超时结算返回了错误类型')
  return game
}

export async function expireAllBlackjack(db: PluginDB, now: number): Promise<number> {
  const result = await db.run(
    `
      UPDATE {games}
      SET status = 'finished', result = 'timeout', payout = 0,
          version = version + 1, updated_at = ?, finished_at = ?
      WHERE game_type = 'blackjack'
        AND status = 'playing'
        AND expires_at <= ?
    `,
    now,
    now,
    now,
  )
  return result.changes
}

export async function applyBlackjackAction(
  db: PluginDB,
  _cfg: Config,
  input: {
    groupId: string
    userId: string
    gameId: string
    expectedVersion: number
    action: BlackjackAction
  },
  now: number,
): Promise<ActionResult<BlackjackGame>> {
  const current = await getGame(db, input.gameId)
  if (!current) return { ok: false, reason: 'not_found' }
  if (current.group_id !== input.groupId || current.user_id !== input.userId) {
    return { ok: false, reason: 'forbidden', game: current }
  }
  if (!isBlackjackGame(current)) return { ok: false, reason: 'conflict', game: current }

  const currentBalance = await getBalance(db, input.groupId, input.userId)
  if (current.status === 'playing' && current.expires_at <= now) {
    const expired = await expireGroup(db, input.groupId, now)
    const game = expired ?? await getGame(db, input.gameId)
    return {
      ok: false,
      reason: game?.result === 'timeout' ? 'expired' : 'conflict',
      game: game ?? current,
      balance: await getBalance(db, input.groupId, input.userId),
    }
  }

  if (current.status === 'finished' || current.version !== input.expectedVersion) {
    return { ok: true, game: current, stale: true }
  }

  if (input.action === 'double' && !canDouble(current.state)) {
    return { ok: false, reason: 'cannot_double', game: current, balance: currentBalance }
  }

  let next: { state: BlackjackState; outcome: BlackjackOutcome | null }
  try {
    next = applyBlackjackActionToState(current.state, input.action)
  } catch {
    return { ok: false, reason: 'conflict', game: current, balance: currentBalance }
  }

  const newVersion = current.version + 1
  const newBet = input.action === 'double' ? current.bet * 2 : current.bet
  const extraBet = newBet - current.bet
  const finished = next.outcome !== null
  const payout = next.outcome && current.chips_enabled ? payoutForOutcome(next.outcome, newBet) : 0
  const expiresAt = now + current.timeout_seconds * 1000
  const isDouble = input.action === 'double'
  const chargeDouble = isDouble && current.chips_enabled

  const statements: DBStatement[] = [
    {
      sql: `
        UPDATE {games}
        SET state_json = ?, version = ?, bet = ?, extra_charged = ?,
            status = ?, result = ?, payout = ?, updated_at = ?, expires_at = ?, finished_at = ?
        WHERE game_id = ?
          AND group_id = ?
          AND user_id = ?
          AND version = ?
          AND status = 'playing'
          AND result IS NULL
          AND expires_at > ?
          AND bet = ?
          AND (
            ? = 0
            OR COALESCE((
              SELECT SUM(delta) FROM {chip_ledger}
              WHERE group_id = ? AND user_id = ?
            ), 0) >= ?
          )
          AND (
            ? = 0
            OR (
              json_extract(state_json, '$.doubled') = 0
              AND json_extract(state_json, '$.actions') = 0
              AND json_array_length(json_extract(state_json, '$.player')) = 2
            )
          )
      `,
      params: [
        JSON.stringify(next.state),
        newVersion,
        newBet,
        chargeDouble || current.extra_charged ? 1 : 0,
        finished ? 'finished' : 'playing',
        next.outcome,
        payout,
        now,
        expiresAt,
        finished ? now : null,
        input.gameId,
        input.groupId,
        input.userId,
        input.expectedVersion,
        now,
        current.bet,
        current.chips_enabled ? 1 : 0,
        input.groupId,
        input.userId,
        extraBet,
        isDouble ? 1 : 0,
      ],
    },
  ]

  if (chargeDouble) {
    statements.push(
      doubleDebitStatement(input.gameId, newVersion, newBet, next.outcome, now),
      {
        sql: `
          UPDATE {games}
          SET version = ?, state_json = ?, bet = ?, status = 'playing', result = NULL,
              payout = 0, extra_charged = ?, updated_at = ?, expires_at = ?, finished_at = ?
          WHERE game_id = ?
            AND version = ?
            AND status = ?
            AND result IS ?
            AND NOT EXISTS (
              SELECT 1 FROM {chip_ledger}
              WHERE group_id = {games}.group_id
                AND user_id = {games}.user_id
                AND ref_id = ?
                AND delta = -{games}.bet / 2
            )
        `,
        params: [
          current.version,
          JSON.stringify(current.state),
          current.bet,
          current.extra_charged ? 1 : 0,
          current.updated_at,
          current.expires_at,
          current.finished_at,
          input.gameId,
          newVersion,
          finished ? 'finished' : 'playing',
          next.outcome,
          `double:${input.gameId}:${newVersion}`,
        ],
      },
    )
  }

  if (finished && current.chips_enabled && payout > 0) {
    statements.push(payoutStatement(input.gameId, newVersion, next.outcome!, payout, now))
  }

  let results
  try {
    results = await db.batch(statements)
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    return { ok: false, reason: 'conflict', game: await getGame(db, input.gameId) ?? current }
  }

  if (results[0]?.changes !== 1) {
    const game = await getGame(db, input.gameId)
    if (!game) return { ok: false, reason: 'not_found' }
    if (game.group_id !== input.groupId || game.user_id !== input.userId) {
      return { ok: false, reason: 'forbidden', game }
    }

    const balance = await getBalance(db, input.groupId, input.userId)
    if (game.status === 'playing' && game.expires_at <= now) {
      const expired = await expireGroup(db, input.groupId, now)
      return {
        ok: false,
        reason: 'expired',
        game: expired ?? game,
        balance: await getBalance(db, input.groupId, input.userId),
      }
    }
    if (chargeDouble && balance < extraBet) {
      return { ok: false, reason: 'insufficient', game, balance }
    }
    if (!isBlackjackGame(game)) return { ok: false, reason: 'conflict', game, balance }
    if (game.status === 'finished' || game.version !== input.expectedVersion) {
      return { ok: true, game, stale: true }
    }
    if (isDouble && !canDouble(game.state)) return { ok: false, reason: 'cannot_double', game, balance }
    return { ok: false, reason: 'conflict', game, balance }
  }

  if (chargeDouble) {
    if (results[1]?.changes !== 1) {
      if (results[2]?.changes !== 1) throw new Error('加倍扣款失败，且未能恢复原牌局')
      const game = await getGame(db, input.gameId)
      return {
        ok: false,
        reason: 'conflict',
        game: game ?? current,
        balance: await getBalance(db, input.groupId, input.userId),
      }
    }
    if (results[2]?.changes !== 0) throw new Error('加倍补偿误回滚了已扣款的牌局')
  }

  if (finished && current.chips_enabled && payout > 0) {
    const payoutIndex = chargeDouble ? 3 : 1
    if (results[payoutIndex]?.changes !== 1) throw new Error('牌局结算未能写入返还流水')
  }

  const game = await getGame(db, input.gameId)
  if (!game) return { ok: false, reason: 'not_found' }
  if (!isBlackjackGame(game)) return { ok: false, reason: 'conflict', game }
  return { ok: true, game }
}

export interface BlackjackStats {
  total: number
  wins: number
  losses: number
  pushes: number
}

export async function getBlackjackStats(
  db: PluginDB,
  groupId: string,
  userId: string,
): Promise<BlackjackStats> {
  const row = await db.first<{
    total: number | null
    wins: number | null
    losses: number | null
    pushes: number | null
  }>(
    `
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN result IN ('blackjack', 'win') THEN 1 ELSE 0 END), 0) AS wins,
        COALESCE(SUM(CASE WHEN result IN ('loss', 'timeout') THEN 1 ELSE 0 END), 0) AS losses,
        COALESCE(SUM(CASE WHEN result = 'push' THEN 1 ELSE 0 END), 0) AS pushes
      FROM {games}
      WHERE group_id = ? AND user_id = ? AND game_type = 'blackjack' AND status = 'finished'
    `,
    groupId,
    userId,
  )
  return {
    total: Number(row?.total ?? 0),
    wins: Number(row?.wins ?? 0),
    losses: Number(row?.losses ?? 0),
    pushes: Number(row?.pushes ?? 0),
  }
}
