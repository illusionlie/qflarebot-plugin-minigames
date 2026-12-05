import type { PluginDB } from '@qqbot/sdk'
import { expireRps } from './rps-store.js'
import { expireScratchcard } from './scratchcard-store.js'
import { expireGroup, getActiveGame, type Game } from './store.js'

/** 跨游戏过期入口放在独立模块，避免 store 与 scratchcard-store 形成运行时循环。 */
export async function expireActiveGame(
  db: PluginDB,
  groupId: string,
  now: number,
): Promise<Game | null> {
  const active = await getActiveGame(db, groupId)
  if (!active || active.expires_at > now) return null

  switch (active.game_type) {
    case 'blackjack':
      return expireGroup(db, groupId, now)
    case 'scratchcard':
      return expireScratchcard(db, active.game_id, now)
    case 'rps':
      return expireRps(db, active.game_id, now)
  }
}
