import type { PluginDB } from '@qqbot/sdk'

export async function cooldownRemaining(
  db: PluginDB,
  groupId: string,
  gameType: string,
  now: number,
): Promise<number> {
  const latest = await db.first<{ finished_at: number; cooldown_seconds: number }>(
    `
      SELECT finished_at, cooldown_seconds FROM {games}
      WHERE group_id = ? AND game_type = ? AND status = 'finished' AND finished_at IS NOT NULL
      ORDER BY finished_at DESC, game_id DESC
      LIMIT 1
    `,
    groupId,
    gameType,
  )
  if (!latest || latest.cooldown_seconds === 0) return 0
  return Math.max(0, latest.finished_at + latest.cooldown_seconds * 1000 - now)
}

/** 所有游戏共用的原子开局守卫：活跃局全群互斥，冷却按游戏类型独立计算。 */
export function gameStartGuard(input: {
  groupId: string
  userId: string
  gameType: string
  now: number
  chipsEnabled: boolean
  bet: number
}): { sql: string; params: unknown[] } {
  return {
    sql: `
      AND NOT EXISTS (
        SELECT 1 FROM {games} WHERE group_id = ? AND status = 'playing'
      )
      AND NOT EXISTS (
        SELECT 1 FROM {games} AS latest_finished
        WHERE latest_finished.group_id = ?
          AND latest_finished.game_type = ?
          AND latest_finished.status = 'finished'
          AND latest_finished.game_id = (
            SELECT recent.game_id FROM {games} AS recent
            WHERE recent.group_id = latest_finished.group_id
              AND recent.game_type = latest_finished.game_type
              AND recent.status = 'finished'
            ORDER BY recent.finished_at DESC, recent.game_id DESC
            LIMIT 1
          )
          AND latest_finished.finished_at IS NOT NULL
          AND latest_finished.cooldown_seconds > 0
          AND latest_finished.finished_at + latest_finished.cooldown_seconds * 1000 > ?
      )
      AND (
        ? = 0
        OR COALESCE((
          SELECT SUM(delta) FROM {chip_ledger}
          WHERE group_id = ? AND user_id = ?
        ), 0) >= ?
      )
    `,
    params: [
      input.groupId,
      input.groupId,
      input.gameType,
      input.now,
      input.chipsEnabled ? 1 : 0,
      input.groupId,
      input.userId,
      input.bet,
    ],
  }
}
