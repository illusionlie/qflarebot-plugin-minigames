import type { PluginDB } from '@qqbot/sdk'

const initializedDatabases = new WeakSet<PluginDB>()

async function ensureMemberNamesTable(db: PluginDB): Promise<void> {
  if (initializedDatabases.has(db)) return
  await db.exec(`
    CREATE TABLE IF NOT EXISTS {member_names} (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(group_id, user_id)
    ) WITHOUT ROWID;
  `)
  initializedDatabases.add(db)
}

export function isUsableMemberName(name: string | undefined, userId: string): name is string {
  const value = name?.trim()
  return Boolean(value && value !== userId && !value.startsWith('<@'))
}

export function fallbackMemberName(userId: string): string {
  return `群友${userId.slice(-4)}`
}

export async function cacheMemberName(
  db: PluginDB,
  groupId: string,
  userId: string,
  name: string | undefined,
  now = Date.now(),
): Promise<void> {
  if (!isUsableMemberName(name, userId)) return
  try {
    await ensureMemberNamesTable(db)
    await db.run(
      `
        INSERT INTO {member_names} (group_id, user_id, name, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(group_id, user_id) DO UPDATE SET
          name = excluded.name,
          updated_at = excluded.updated_at
        WHERE {member_names}.name <> excluded.name
      `,
      groupId,
      userId,
      name.trim(),
      now,
    )
  } catch {
    // 昵称缓存是辅助能力，建表或写入失败不能阻断游戏命令。
  }
}

export async function getCachedMemberName(
  db: PluginDB,
  groupId: string,
  userId: string,
): Promise<string | null> {
  try {
    await ensureMemberNamesTable(db)
    const row = await db.first<{ name: string }>(
      'SELECT name FROM {member_names} WHERE group_id = ? AND user_id = ? LIMIT 1',
      groupId,
      userId,
    )
    return row && isUsableMemberName(row.name, userId) ? row.name : null
  } catch {
    return null
  }
}
