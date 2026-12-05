import type { DBStatement, PluginDB } from '@qqbot/sdk'
import type { BlackjackOutcome } from './blackjack.js'
import type { Config } from './config.js'
import type { ScratchOutcome } from './scratchcard.js'

const LEDGER_CONFLICT = 'ON CONFLICT(group_id,user_id,ref_id) DO NOTHING'

export async function getBalance(
  db: PluginDB,
  groupId: string,
  userId: string,
): Promise<number> {
  const row = await db.first<{ balance: number | null }>(
    'SELECT SUM(delta) AS balance FROM {chip_ledger} WHERE group_id = ? AND user_id = ?',
    groupId,
    userId,
  )
  return Number(row?.balance ?? 0)
}

export async function getLastCheckin(
  db: PluginDB,
  groupId: string,
  userId: string,
): Promise<number | null> {
  const row = await db.first<{ last_checkin_at: number }>(
    'SELECT last_checkin_at FROM {checkins} WHERE group_id = ? AND user_id = ?',
    groupId,
    userId,
  )
  return row?.last_checkin_at ?? null
}

export type CheckinResult =
  | { ok: true; reward: number; balance: number; lastCheckinAt: number }
  | { ok: false; retryAfterMs: number; lastCheckinAt: number }

export async function checkIn(
  db: PluginDB,
  cfg: Config,
  groupId: string,
  userId: string,
  now: number,
): Promise<CheckinResult> {
  const cooldownMs = cfg.checkin_cooldown_seconds * 1000
  const refId = `checkin:${now}`

  const [checkinResult, ledgerResult] = await db.batch([
    {
      sql: `
        INSERT INTO {checkins} (group_id, user_id, last_checkin_at)
        VALUES (?, ?, ?)
        ON CONFLICT(group_id, user_id) DO UPDATE SET last_checkin_at = excluded.last_checkin_at
        WHERE {checkins}.last_checkin_at < ?
          AND ? >= {checkins}.last_checkin_at + ?
      `,
      params: [groupId, userId, now, now, now, cooldownMs],
    },
    {
      sql: `
        INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
        SELECT ?, ?, ?, ?, 'checkin', ?
        WHERE EXISTS (
          SELECT 1 FROM {checkins}
          WHERE group_id = ? AND user_id = ? AND last_checkin_at = ?
        )
        ${LEDGER_CONFLICT}
      `,
      params: [groupId, userId, refId, cfg.checkin_reward, now, groupId, userId, now],
    },
  ])

  if (checkinResult?.changes === 1 && ledgerResult?.changes === 1) {
    return {
      ok: true,
      reward: cfg.checkin_reward,
      balance: await getBalance(db, groupId, userId),
      lastCheckinAt: now,
    }
  }

  // UPSERT 没抢到冷却窗口时，上面的 SELECT 守卫也不会写流水。
  // 若 UPSERT 成功但流水没写入，说明唯一键与签到状态已被外部破坏，不能假装成功。
  if (checkinResult?.changes === 1 && ledgerResult?.changes !== 1) {
    throw new Error('签到状态已更新，但筹码流水未写入')
  }

  const lastCheckinAt = await getLastCheckin(db, groupId, userId)
  if (lastCheckinAt === null) throw new Error('签到失败，且未找到签到状态')

  return {
    ok: false,
    retryAfterMs: Math.max(0, lastCheckinAt + cooldownMs - now),
    lastCheckinAt,
  }
}

/** 开局扣注语句：只读取刚刚插入、尚未收费的 version 1 牌局。 */
export function betDebitStatement(
  gameId: string,
  now: number,
  gameType: 'blackjack' | 'scratchcard' | 'rps' = 'blackjack',
  reason: string = `${gameType}:bet`,
): DBStatement {
  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, user_id, ?, -bet, ?, ?
      FROM {games}
      WHERE game_id = ?
        AND game_type = ?
        AND version = 1
        AND status = 'playing'
        AND result IS NULL
        AND chips_enabled = 1
        AND extra_charged = 0
      ${LEDGER_CONFLICT}
    `,
    params: [`bet:${gameId}`, reason, now, gameId, gameType],
  }
}

/** 加倍只补收增加的那一半注额，并绑定动作更新后的新版本与牌面。 */
export function doubleDebitStatement(
  gameId: string,
  newVersion: number,
  newBet: number,
  expectedResult: BlackjackOutcome | null,
  now: number,
): DBStatement {
  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, user_id, ?, -? / 2, 'blackjack:double', ?
      FROM {games}
      WHERE game_id = ?
        AND version = ?
        AND status IN ('playing', 'finished')
        AND result IS ?
        AND chips_enabled = 1
        AND extra_charged = 1
        AND json_extract(state_json, '$.doubled') = 1
        AND bet = ?
      ${LEDGER_CONFLICT}
    `,
    params: [
      `double:${gameId}:${newVersion}`,
      newBet,
      now,
      gameId,
      newVersion,
      expectedResult,
      newBet,
    ],
  }
}

/** 返还总额，而不是净收益；finished、版本、结果和金额必须全部匹配。 */
export function payoutStatement(
  gameId: string,
  newVersion: number,
  expectedResult: BlackjackOutcome,
  expectedPayout: number,
  now: number,
): DBStatement {
  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, user_id, ?, ?, 'blackjack:payout', ?
      FROM {games}
      WHERE game_id = ?
        AND version = ?
        AND status = 'finished'
        AND result IS ?
        AND payout = ?
        AND EXISTS (
          SELECT 1 FROM {chip_ledger}
          WHERE group_id = {games}.group_id
            AND user_id = {games}.user_id
            AND ref_id = ?
            AND delta = CASE
              WHEN json_extract(state_json, '$.doubled') = 1 THEN -{games}.bet / 2
              ELSE -{games}.bet
            END
        )
        AND (
          json_extract(state_json, '$.doubled') = 0
          OR EXISTS (
            SELECT 1 FROM {chip_ledger}
            WHERE group_id = {games}.group_id
              AND user_id = {games}.user_id
              AND ref_id = ?
              AND delta = -{games}.bet / 2
          )
        )
      ${LEDGER_CONFLICT}
    `,
    params: [
      `payout:${gameId}:${newVersion}`,
      expectedPayout,
      now,
      gameId,
      newVersion,
      expectedResult,
      expectedPayout,
      `bet:${gameId}`,
      `double:${gameId}:${newVersion}`,
    ],
  }
}

/** 单格或超时合并奖金；必须匹配最终版本、结果、累计返还和实际扣注流水。 */
export function scratchPrizeStatement(
  gameId: string,
  newVersion: number,
  expectedResult: ScratchOutcome | null,
  expectedPayout: number,
  now: number,
  expectedPreviousPayout = 0,
  cell?: { index: number; prize: number },
): DBStatement {
  if (!Number.isSafeInteger(expectedPayout) || expectedPayout < 0) {
    throw new Error('刮刮卡奖金必须是非负安全整数')
  }
  if (!Number.isSafeInteger(expectedPreviousPayout) || expectedPreviousPayout < 0) {
    throw new Error('刮刮卡已有奖金必须是非负安全整数')
  }
  if (!Number.isSafeInteger(expectedPayout + expectedPreviousPayout)) {
    throw new Error('刮刮卡累计奖金必须是安全整数')
  }
  if (cell && (!Number.isInteger(cell.index) || cell.index < 0 || !Number.isSafeInteger(cell.prize) || cell.prize < 0)) {
    throw new Error('刮刮卡格子奖金必须是非负安全整数')
  }

  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, user_id, ?, ?, 'scratchcard:payout', ?
      FROM {games}
      WHERE game_id = ?
        AND game_type = 'scratchcard'
        AND version = ?
        AND status = CASE WHEN ? IS NULL THEN 'playing' ELSE 'finished' END
        AND result IS ?
        AND payout = ?
        AND chips_enabled = 1
        AND bet > 0
        AND ? > 0
        AND EXISTS (
          SELECT 1 FROM {chip_ledger}
          WHERE group_id = {games}.group_id
            AND user_id = {games}.user_id
            AND ref_id = ?
            AND delta = -{games}.bet
        )
        AND (
          ? = 0
          OR (
            json_extract(state_json, ?) = 1
            AND json_extract(state_json, ?) = ?
          )
        )
      ${LEDGER_CONFLICT}
    `,
    params: [
      `scratch:payout:${gameId}:${newVersion}`,
      expectedPayout,
      now,
      gameId,
      newVersion,
      expectedResult,
      expectedResult,
      expectedPayout + expectedPreviousPayout,
      expectedPayout,
      `bet:${gameId}`,
      cell ? 1 : 0,
      cell ? `$.cells[${cell.index}].revealed` : null,
      cell ? `$.cells[${cell.index}].prize` : null,
      cell?.prize ?? null,
    ],
  }
}

/** PK 加入者扣款；只读取仍处于 waiting_accept 的猜拳局，并在同一语句内检查余额。 */
export function rpsJoinDebitStatement(
  gameId: string,
  expectedVersion: number,
  opponentId: string,
  debitRef: string,
  now: number,
): DBStatement {
  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, ?, ?, -bet, 'rps:bet', ?
      FROM {games}
      WHERE game_id = ?
        AND game_type = 'rps'
        AND version = ?
        AND status = 'playing'
        AND chips_enabled = 1
        AND json_extract(state_json, '$.phase') = 'waiting_accept'
        AND COALESCE((
          SELECT SUM(delta) FROM {chip_ledger}
          WHERE group_id = {games}.group_id AND user_id = ?
        ), 0) >= bet
      ${LEDGER_CONFLICT}
    `,
    params: [
      opponentId,
      debitRef,
      now,
      gameId,
      expectedVersion,
      opponentId,
    ],
  }
}

/** 加入状态未成功推进时，退还同批次误扣的对手筹码。 */
export function rpsJoinRefundStatement(
  gameId: string,
  expectedVersion: number,
  newVersion: number,
  opponentId: string,
  debitRef: string,
  now: number,
): DBStatement {
  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, ?, ?, bet, 'rps:refund', ?
      FROM {games}
      WHERE game_id = ?
        AND game_type = 'rps'
        AND chips_enabled = 1
        AND EXISTS (
          SELECT 1 FROM {chip_ledger}
          WHERE group_id = {games}.group_id
            AND user_id = ?
            AND ref_id = ?
            AND delta = -{games}.bet
        )
        AND NOT EXISTS (
          SELECT 1 FROM {games} AS joined
          WHERE joined.game_id = {games}.game_id
            AND joined.version = ?
            AND json_extract(joined.state_json, '$.players[1].id') = ?
        )
      ${LEDGER_CONFLICT}
    `,
    params: [
      opponentId,
      `rps:join-refund:${gameId}:${expectedVersion}:${opponentId}:${debitRef}`,
      now,
      gameId,
      opponentId,
      debitRef,
      newVersion,
      opponentId,
    ],
  }
}

/** 猜拳结算或超时退款；绑定最终版本、结果、总返还、玩家返还和实际扣款记录。 */
export function rpsSettlementStatement(input: {
  gameId: string
  newVersion: number
  expectedResult: 'complete' | 'timeout'
  expectedTotalPayout: number
  playerIndex: number
  playerId: string
  expectedPayout: number
  debitRef: string
  now: number
}): DBStatement {
  const {
    gameId,
    newVersion,
    expectedResult,
    expectedTotalPayout,
    playerIndex,
    playerId,
    expectedPayout,
    debitRef,
    now,
  } = input
  if (!Number.isInteger(playerIndex) || playerIndex < 0 || playerIndex > 1) {
    throw new Error('猜拳结算玩家序号无效')
  }
  if (!Number.isSafeInteger(expectedPayout) || expectedPayout <= 0) {
    throw new Error('猜拳结算返还必须是正安全整数')
  }
  if (!Number.isSafeInteger(expectedTotalPayout) || expectedTotalPayout < expectedPayout) {
    throw new Error('猜拳结算总返还无效')
  }

  const playerPath = `$.players[${playerIndex}]`
  return {
    sql: `
      INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
      SELECT group_id, ?, ?, ?, ?, ?
      FROM {games}
      WHERE game_id = ?
        AND game_type = 'rps'
        AND version = ?
        AND status = 'finished'
        AND result IS ?
        AND payout = ?
        AND chips_enabled = 1
        AND json_extract(state_json, '$.phase') = 'finished'
        AND json_extract(state_json, ?) = ?
        AND json_extract(state_json, ?) = ?
        AND EXISTS (
          SELECT 1 FROM {chip_ledger}
          WHERE group_id = {games}.group_id
            AND user_id = ?
            AND ref_id = ?
            AND delta = -{games}.bet
        )
    `,
    params: [
      playerId,
      `rps:payout:${gameId}:${newVersion}:${playerIndex}`,
      expectedPayout,
      expectedResult === 'timeout' ? 'rps:refund' : 'rps:payout',
      now,
      gameId,
      newVersion,
      expectedResult,
      expectedTotalPayout,
      `${playerPath}.id`,
      playerId,
      `${playerPath}.payout`,
      expectedPayout,
      playerId,
      debitRef,
    ],
  }
}
