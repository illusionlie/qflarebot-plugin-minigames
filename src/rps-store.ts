import type { DBStatement, PluginDB } from '@qqbot/sdk'
import type { RandomSource } from './cards.js'
import {
  betDebitStatement,
  getBalance,
  rpsJoinDebitStatement,
  rpsJoinRefundStatement,
  rpsSettlementStatement,
} from './chips.js'
import { configProblem, type Config } from './config.js'
import { cooldownRemaining, gameStartGuard } from './game-guard.js'
import {
  createRpsState,
  finishRps,
  joinRpsState,
  randomRpsChoice,
  selectRpsChoice,
  timeoutRpsState,
  type RpsChoice,
  type RpsOutcome,
  type RpsState,
} from './rps.js'
import {
  getActiveGame,
  getGame,
  type RpsGame,
  type StartResult,
} from './store.js'

export type RpsJoinResult =
  | { ok: true; game: RpsGame; balance: number }
  | {
      ok: false
      reason:
        | 'not_found'
        | 'forbidden'
        | 'expired'
        | 'insufficient'
        | 'self'
        | 'already_joined'
        | 'finished'
        | 'conflict'
      game?: RpsGame
      balance?: number
    }

export type RpsChoiceResult =
  | { ok: true; game: RpsGame; balance: number; completed: boolean; stale?: boolean }
  | {
      ok: false
      reason: 'not_found' | 'forbidden' | 'expired' | 'already_chosen' | 'finished' | 'conflict'
      game?: RpsGame
      balance?: number
    }

interface StartRpsInput {
  groupId: string
  userId: string
  userName: string
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(error.message)
}

async function getRpsGame(db: PluginDB, gameId: string): Promise<RpsGame | null> {
  const game = await getGame(db, gameId)
  return game?.game_type === 'rps' ? game : null
}

function totalPayout(state: RpsState): number {
  return state.players.reduce((sum, player) => sum + player.payout, 0)
}

function debitRef(gameId: string, state: RpsState, playerIndex: number): string {
  if (playerIndex === 0) return `bet:${gameId}`
  const ref = state.players[playerIndex]?.debitRef
  if (!ref) throw new Error('猜拳对手缺少扣款引用')
  return ref
}

function rpsDebitGuard(game: RpsGame): { sql: string; params: unknown[] } {
  const conditions = game.state.players.map((player, index) => {
    const userCondition = index === 0
      ? 'user_id = {games}.user_id'
      : "user_id = json_extract({games}.state_json, '$.players[1].id')"
    return `
      EXISTS (
        SELECT 1 FROM {chip_ledger}
        WHERE group_id = {games}.group_id
          AND ${userCondition}
          AND ref_id = ?
          AND delta = -{games}.bet
      )
    `
  })
  return {
    sql: `AND (? = 0 OR (${conditions.join(' AND ')}))`,
    params: [
      game.chips_enabled ? 1 : 0,
      ...game.state.players.map((_, index) => debitRef(game.game_id, game.state, index)),
    ],
  }
}

function settlementStatements(input: {
  gameId: string
  newVersion: number
  result: RpsOutcome
  state: RpsState
  now: number
}): DBStatement[] {
  const { gameId, newVersion, result, state, now } = input
  const payout = totalPayout(state)
  const statements: DBStatement[] = []
  state.players.forEach((player, index) => {
    if (player.payout <= 0) return
    statements.push(rpsSettlementStatement({
      gameId,
      newVersion,
      expectedResult: result,
      expectedTotalPayout: payout,
      playerIndex: index,
      playerId: player.id,
      expectedPayout: player.payout,
      debitRef: debitRef(gameId, state, index),
      now,
    }))
  })
  return statements
}

function insertRpsStatement(input: {
  gameId: string
  groupId: string
  userId: string
  userName: string
  state: RpsState
  bet: number
  chipsEnabled: boolean
  timeoutSeconds: number
  cooldownSeconds: number
  now: number
  expiresAt: number
  guard: ReturnType<typeof gameStartGuard>
}): DBStatement {
  return {
    sql: `
      INSERT INTO {games} (
        game_id, group_id, user_id, user_name, game_type, status, version, state_json,
        bet, chips_enabled, extra_charged, timeout_seconds, cooldown_seconds, result, payout,
        created_at, updated_at, expires_at, finished_at
      )
      SELECT ?, ?, ?, ?, 'rps', 'playing', 1, ?, ?, ?, 0, ?, ?, NULL, 0, ?, ?, ?, NULL
      WHERE 1 = 1
        ${input.guard.sql}
    `,
    params: [
      input.gameId,
      input.groupId,
      input.userId,
      input.userName,
      JSON.stringify(input.state),
      input.bet,
      input.chipsEnabled ? 1 : 0,
      input.timeoutSeconds,
      input.cooldownSeconds,
      input.now,
      input.now,
      input.expiresAt,
      ...input.guard.params,
    ],
  }
}

function cleanupUnpaidStatement(gameId: string): DBStatement {
  return {
    sql: `
      DELETE FROM {games}
      WHERE game_id = ?
        AND game_type = 'rps'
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
  }
}

async function startRpsGame(
  db: PluginDB,
  cfg: Config,
  input: StartRpsInput,
  now: number,
  options: { mode: 'pve' | 'pvp'; choice?: RpsChoice; random?: RandomSource },
): Promise<StartResult<RpsGame>> {
  if (configProblem(cfg)) return { ok: false, reason: 'config' }
  if (options.mode === 'pvp' && options.choice) return { ok: false, reason: 'conflict' }

  const bet = cfg.chips_enabled ? cfg.rps_cost : 0
  const active = await getActiveGame(db, input.groupId)
  if (active) {
    return {
      ok: false,
      reason: 'busy',
      game: active,
      balance: await getBalance(db, input.groupId, input.userId),
    }
  }

  const retryAfterMs = await cooldownRemaining(db, input.groupId, 'rps', now)
  if (retryAfterMs > 0) return { ok: false, reason: 'cooldown', retryAfterMs }

  const balance = await getBalance(db, input.groupId, input.userId)
  if (cfg.chips_enabled && balance < bet) return { ok: false, reason: 'insufficient', balance }

  const gameId = crypto.randomUUID()
  const initialState = createRpsState(options.mode, { id: input.userId, name: input.userName })
  const expiresAt = now + cfg.rps_timeout_seconds * 1000
  const guard = gameStartGuard({
    groupId: input.groupId,
    userId: input.userId,
    gameType: 'rps',
    now,
    chipsEnabled: cfg.chips_enabled,
    bet,
  })
  const statements: DBStatement[] = [insertRpsStatement({
    gameId,
    groupId: input.groupId,
    userId: input.userId,
    userName: input.userName,
    state: initialState,
    bet,
    chipsEnabled: cfg.chips_enabled,
    timeoutSeconds: cfg.rps_timeout_seconds,
    cooldownSeconds: cfg.rps_cooldown_seconds,
    now,
    expiresAt,
    guard,
  })]

  let debitIndex = -1
  let cleanupIndex = -1
  if (cfg.chips_enabled) {
    debitIndex = statements.length
    statements.push(betDebitStatement(gameId, now, 'rps'))
    cleanupIndex = statements.length
    statements.push(cleanupUnpaidStatement(gameId))
  }

  let finalState: RpsState | null = null
  if (options.choice) {
    finalState = selectRpsChoice(initialState, input.userId, options.choice)
    finalState = { ...finalState, botChoice: randomRpsChoice(options.random) }
    finalState = finishRps(finalState, bet, cfg.chips_enabled)
  }

  let finishIndex = -1
  if (finalState) {
    const provisional: RpsGame = {
      game_id: gameId,
      group_id: input.groupId,
      user_id: input.userId,
      user_name: input.userName,
      game_type: 'rps',
      status: 'playing',
      version: 1,
      state: initialState,
      bet,
      chips_enabled: cfg.chips_enabled,
      extra_charged: false,
      timeout_seconds: cfg.rps_timeout_seconds,
      cooldown_seconds: cfg.rps_cooldown_seconds,
      result: null,
      payout: 0,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      finished_at: null,
    }
    const debitGuard = rpsDebitGuard(provisional)
    finishIndex = statements.length
    statements.push({
      sql: `
        UPDATE {games}
        SET state_json = ?, version = 2, status = 'finished', result = 'complete',
            payout = ?, updated_at = ?, finished_at = ?
        WHERE game_id = ?
          AND group_id = ?
          AND version = 1
          AND status = 'playing'
          AND result IS NULL
          AND state_json = ?
          ${debitGuard.sql}
      `,
      params: [
        JSON.stringify(finalState),
        totalPayout(finalState),
        now,
        now,
        gameId,
        input.groupId,
        JSON.stringify(initialState),
        ...debitGuard.params,
      ],
    })
    statements.push(...settlementStatements({
      gameId,
      newVersion: 2,
      result: 'complete',
      state: finalState,
      now,
    }))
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
      const remaining = await cooldownRemaining(db, input.groupId, 'rps', now)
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

  if (cfg.chips_enabled && results[debitIndex]?.changes !== 1) {
    if (results[cleanupIndex]?.changes !== 1) throw new Error('猜拳开局扣款失败，且未能清理牌局')
    return { ok: false, reason: 'conflict', balance: await getBalance(db, input.groupId, input.userId) }
  }

  if (finalState) {
    if (results[finishIndex]?.changes !== 1) throw new Error('猜拳直选结算未能更新牌局状态')
    for (let index = finishIndex + 1; index < statements.length; index += 1) {
      if (results[index]?.changes !== 1) throw new Error('猜拳直选结算未能写入返还流水')
    }
  }

  const game = await getRpsGame(db, gameId)
  if (!game) throw new Error('开局后未找到猜拳牌局')
  return { ok: true, game, balance: await getBalance(db, input.groupId, input.userId) }
}

export function startRpsPve(
  db: PluginDB,
  cfg: Config,
  input: StartRpsInput,
  now: number,
  choice?: RpsChoice,
  random?: RandomSource,
): Promise<StartResult<RpsGame>> {
  return startRpsGame(db, cfg, input, now, { mode: 'pve', choice, random })
}

export function startRpsPvp(
  db: PluginDB,
  cfg: Config,
  input: StartRpsInput,
  now: number,
): Promise<StartResult<RpsGame>> {
  return startRpsGame(db, cfg, input, now, { mode: 'pvp' })
}

export async function joinRps(
  db: PluginDB,
  input: { groupId: string; userId: string; userName: string; gameId: string },
  now: number,
): Promise<RpsJoinResult> {
  const current = await getRpsGame(db, input.gameId)
  if (!current) return { ok: false, reason: 'not_found' }
  if (current.group_id !== input.groupId) return { ok: false, reason: 'forbidden', game: current }
  if (current.user_id === input.userId) return { ok: false, reason: 'self', game: current }

  const balance = await getBalance(db, input.groupId, input.userId)
  if (current.status === 'playing' && current.expires_at <= now) {
    const expired = await expireRps(db, current.game_id, now)
    return {
      ok: false,
      reason: 'expired',
      game: expired ?? current,
      balance: await getBalance(db, input.groupId, input.userId),
    }
  }
  if (current.status === 'finished') return { ok: false, reason: 'finished', game: current, balance }
  if (current.state.phase !== 'waiting_accept') {
    const participant = current.state.players.some((player) => player.id === input.userId)
    return {
      ok: false,
      reason: participant ? 'already_joined' : 'forbidden',
      game: current,
      balance,
    }
  }
  if (current.chips_enabled && balance < current.bet) {
    return { ok: false, reason: 'insufficient', game: current, balance }
  }

  const joinDebitRef = `rps:bet:${current.game_id}:${crypto.randomUUID()}`
  let nextState: RpsState
  try {
    nextState = joinRpsState(current.state, {
      id: input.userId,
      name: input.userName,
      debitRef: joinDebitRef,
    })
  } catch {
    return { ok: false, reason: 'conflict', game: current, balance }
  }

  const newVersion = current.version + 1
  const statements: DBStatement[] = []
  let debitIndex = -1
  let updateIndex = -1
  let refundIndex = -1
  if (current.chips_enabled) {
    debitIndex = statements.length
    statements.push(rpsJoinDebitStatement(
      current.game_id,
      current.version,
      input.userId,
      joinDebitRef,
      now,
    ))
  }
  updateIndex = statements.length
  statements.push({
    sql: `
      UPDATE {games}
      SET state_json = ?, version = ?, updated_at = ?
      WHERE game_id = ?
        AND group_id = ?
        AND version = ?
        AND status = 'playing'
        AND result IS NULL
        AND expires_at > ?
        AND state_json = ?
        AND json_extract(state_json, '$.phase') = 'waiting_accept'
        AND (
          ? = 0
          OR EXISTS (
            SELECT 1 FROM {chip_ledger}
            WHERE group_id = {games}.group_id
              AND user_id = ?
              AND ref_id = ?
              AND delta = -{games}.bet
          )
        )
    `,
    params: [
      JSON.stringify(nextState),
      newVersion,
      now,
      current.game_id,
      input.groupId,
      current.version,
      now,
      JSON.stringify(current.state),
      current.chips_enabled ? 1 : 0,
      input.userId,
      joinDebitRef,
    ],
  })
  if (current.chips_enabled) {
    refundIndex = statements.length
    statements.push(rpsJoinRefundStatement(
      current.game_id,
      current.version,
      newVersion,
      input.userId,
      joinDebitRef,
      now,
    ))
  }

  let results
  try {
    results = await db.batch(statements)
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    return { ok: false, reason: 'conflict', game: await getRpsGame(db, current.game_id) ?? current }
  }

  if (results[updateIndex]?.changes === 1) {
    if (current.chips_enabled && results[debitIndex]?.changes !== 1) {
      throw new Error('猜拳加入状态已更新，但对手扣款未写入')
    }
    const game = await getRpsGame(db, current.game_id)
    if (!game) return { ok: false, reason: 'not_found' }
    return { ok: true, game, balance: await getBalance(db, input.groupId, input.userId) }
  }

  if (current.chips_enabled && results[debitIndex]?.changes === 1) {
    if (results[refundIndex]?.changes === 1) {
      // 误扣已在同批次退还，按最新牌局状态返回。
    } else {
      const latest = await getRpsGame(db, current.game_id)
      const joined = latest?.state.phase === 'waiting_choices'
        && latest.state.players[1]?.id === input.userId
      if (!joined) throw new Error('猜拳加入扣款失败，且未能退还误扣筹码')
      return { ok: false, reason: 'already_joined', game: latest, balance: await getBalance(db, input.groupId, input.userId) }
    }
  } else if (current.chips_enabled && results[refundIndex]?.changes !== 0) {
    throw new Error('猜拳加入补偿误退还了未扣款项')
  }

  const latest = await getRpsGame(db, current.game_id)
  if (!latest) return { ok: false, reason: 'not_found' }
  const latestBalance = await getBalance(db, input.groupId, input.userId)
  if (latest.status === 'playing' && latest.expires_at <= now) {
    const expired = await expireRps(db, latest.game_id, now)
    return { ok: false, reason: 'expired', game: expired ?? latest, balance: latestBalance }
  }
  if (latest.status === 'finished') return { ok: false, reason: 'finished', game: latest, balance: latestBalance }
  if (latest.state.phase === 'waiting_choices') {
    const participant = latest.state.players.some((player) => player.id === input.userId)
    return {
      ok: false,
      reason: participant ? 'already_joined' : 'forbidden',
      game: latest,
      balance: latestBalance,
    }
  }
  if (latest.chips_enabled && latestBalance < latest.bet) {
    return { ok: false, reason: 'insufficient', game: latest, balance: latestBalance }
  }
  return { ok: false, reason: 'conflict', game: latest, balance: latestBalance }
}

export async function chooseRps(
  db: PluginDB,
  input: { groupId: string; userId: string; gameId: string; choice: RpsChoice },
  now: number,
  random?: RandomSource,
): Promise<RpsChoiceResult> {
  const maxAttempts = 5
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = await getRpsGame(db, input.gameId)
    if (!current) return { ok: false, reason: 'not_found' }
    if (current.group_id !== input.groupId) return { ok: false, reason: 'forbidden', game: current }
    const playerIndex = current.state.players.findIndex((player) => player.id === input.userId)
    if (playerIndex < 0) return { ok: false, reason: 'forbidden', game: current }

    const balance = await getBalance(db, input.groupId, input.userId)
    if (current.status === 'playing' && current.expires_at <= now) {
      const expired = await expireRps(db, current.game_id, now)
      return {
        ok: false,
        reason: 'expired',
        game: expired ?? current,
        balance: await getBalance(db, input.groupId, input.userId),
      }
    }
    if (current.status === 'finished') return { ok: false, reason: 'finished', game: current, balance }
    if (current.state.phase !== 'waiting_choices') {
      return { ok: false, reason: 'conflict', game: current, balance }
    }
    if (current.state.players[playerIndex]?.choice) {
      return { ok: false, reason: 'already_chosen', game: current, balance }
    }

    let nextState: RpsState
    try {
      nextState = selectRpsChoice(current.state, input.userId, input.choice)
    } catch {
      return { ok: false, reason: 'conflict', game: current, balance }
    }

    const completed = nextState.players.every((player) => player.choice !== null)
    if (completed) {
      if (nextState.mode === 'pve') {
        nextState = { ...nextState, botChoice: randomRpsChoice(random) }
      }
      nextState = finishRps(nextState, current.bet, current.chips_enabled)
    }

    const newVersion = current.version + 1
    const result: RpsOutcome | null = completed ? 'complete' : null
    const payout = completed ? totalPayout(nextState) : 0
    const debitGuard = rpsDebitGuard(current)
    const statements: DBStatement[] = [{
      sql: `
        UPDATE {games}
        SET state_json = ?, version = ?, status = ?, result = ?, payout = ?,
            updated_at = ?, finished_at = ?
        WHERE game_id = ?
          AND group_id = ?
          AND version = ?
          AND status = 'playing'
          AND result IS NULL
          AND expires_at > ?
          AND state_json = ?
          AND json_extract(state_json, '$.phase') = 'waiting_choices'
          AND json_extract(state_json, ?) IS NULL
          ${debitGuard.sql}
      `,
      params: [
        JSON.stringify(nextState),
        newVersion,
        completed ? 'finished' : 'playing',
        result,
        payout,
        now,
        completed ? now : null,
        current.game_id,
        input.groupId,
        current.version,
        now,
        JSON.stringify(current.state),
        `$.players[${playerIndex}].choice`,
        ...debitGuard.params,
      ],
    }]

    if (completed) {
      statements.push(...settlementStatements({
        gameId: current.game_id,
        newVersion,
        result: 'complete',
        state: nextState,
        now,
      }))
    }

    let results
    try {
      results = await db.batch(statements)
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error
      if (attempt + 1 < maxAttempts) continue
      return { ok: false, reason: 'conflict', game: await getRpsGame(db, current.game_id) ?? current }
    }

    if (results[0]?.changes !== 1) {
      if (attempt + 1 < maxAttempts) continue
      const latest = await getRpsGame(db, current.game_id)
      if (!latest) return { ok: false, reason: 'not_found' }
      const latestBalance = await getBalance(db, input.groupId, input.userId)
      if (latest.status === 'playing' && latest.expires_at <= now) {
        const expired = await expireRps(db, latest.game_id, now)
        return { ok: false, reason: 'expired', game: expired ?? latest, balance: latestBalance }
      }
      if (latest.status === 'finished') return { ok: false, reason: 'finished', game: latest, balance: latestBalance }
      if (latest.state.players[playerIndex]?.choice) {
        return { ok: false, reason: 'already_chosen', game: latest, balance: latestBalance }
      }
      return { ok: false, reason: 'conflict', game: latest, balance: latestBalance }
    }

    for (let index = 1; index < statements.length; index += 1) {
      if (results[index]?.changes !== 1) throw new Error('猜拳结算未能写入返还流水')
    }

    const game = await getRpsGame(db, current.game_id)
    if (!game) return { ok: false, reason: 'not_found' }
    return {
      ok: true,
      game,
      balance: await getBalance(db, input.groupId, input.userId),
      completed: completed && game.status === 'finished',
    }
  }
  return { ok: false, reason: 'conflict' }
}

export async function expireRps(
  db: PluginDB,
  gameId: string,
  now: number,
): Promise<RpsGame | null> {
  const current = await getRpsGame(db, gameId)
  if (!current || current.status !== 'playing' || current.expires_at > now) return null

  const nextState = timeoutRpsState(current.state, current.bet, current.chips_enabled)
  const newVersion = current.version + 1
  const payout = totalPayout(nextState)
  const debitGuard = rpsDebitGuard(current)
  const statements: DBStatement[] = [{
    sql: `
      UPDATE {games}
      SET state_json = ?, version = ?, status = 'finished', result = 'timeout',
          payout = ?, updated_at = ?, finished_at = ?
      WHERE game_id = ?
        AND version = ?
        AND status = 'playing'
        AND result IS NULL
        AND expires_at <= ?
        AND state_json = ?
        ${debitGuard.sql}
    `,
    params: [
      JSON.stringify(nextState),
      newVersion,
      payout,
      now,
      now,
      gameId,
      current.version,
      now,
      JSON.stringify(current.state),
      ...debitGuard.params,
    ],
  }]
  statements.push(...settlementStatements({
    gameId,
    newVersion,
    result: 'timeout',
    state: nextState,
    now,
  }))

  let results
  try {
    results = await db.batch(statements)
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    return null
  }
  if (results[0]?.changes !== 1) return null
  for (let index = 1; index < statements.length; index += 1) {
    if (results[index]?.changes !== 1) throw new Error('猜拳超时退款未能写入返还流水')
  }
  return getRpsGame(db, gameId)
}

export async function expireAllRps(db: PluginDB, now: number): Promise<number> {
  const rows = await db.all<{ game_id: string }>(
    `
      SELECT game_id FROM {games}
      WHERE game_type = 'rps' AND status = 'playing' AND expires_at <= ?
      ORDER BY expires_at, game_id
    `,
    now,
  )
  let expired = 0
  for (const row of rows) {
    if (await expireRps(db, row.game_id, now)) expired += 1
  }
  return expired
}
