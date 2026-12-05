import type { PluginDB } from '@qqbot/sdk'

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
}

export async function getCachedMemberName(
  db: PluginDB,
  groupId: string,
  userId: string,
): Promise<string | null> {
  const row = await db.first<{ name: string }>(
    'SELECT name FROM {member_names} WHERE group_id = ? AND user_id = ? LIMIT 1',
    groupId,
    userId,
  )
  return row && isUsableMemberName(row.name, userId) ? row.name : null
}
