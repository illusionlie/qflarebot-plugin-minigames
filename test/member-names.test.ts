import { afterEach, describe, expect, it } from 'vitest'
import {
  cacheMemberName,
  fallbackMemberName,
  getCachedMemberName,
} from '../src/member-names.js'
import { initSchema } from '../src/store.js'
import { createSqliteDb, type SqliteTestDB } from './sqlite.js'

const handles: SqliteTestDB[] = []

async function setup(): Promise<SqliteTestDB> {
  const handle = createSqliteDb()
  handles.push(handle)
  await initSchema(handle.db)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close()
})

describe('群成员昵称缓存', () => {
  it('按群和用户保存、读取并更新昵称', async () => {
    const { db } = await setup()
    await cacheMemberName(db, 'G1', 'U1', '旧昵称', 1)
    await cacheMemberName(db, 'G1', 'U1', '新昵称', 2)
    expect(await getCachedMemberName(db, 'G1', 'U1')).toBe('新昵称')
    expect(await getCachedMemberName(db, 'G2', 'U1')).toBeNull()
    expect(await getCachedMemberName(db, 'G1', 'U2')).toBeNull()
  })

  it('忽略空名、裸 OpenID 和提及标记', async () => {
    const { db } = await setup()
    await cacheMemberName(db, 'G1', 'U1', '', 1)
    await cacheMemberName(db, 'G1', 'U1', 'U1', 2)
    await cacheMemberName(db, 'G1', 'U1', '<@U1>', 3)
    expect(await getCachedMemberName(db, 'G1', 'U1')).toBeNull()
  })

  it('回退名只保留 OpenID 后四位', () => {
    expect(fallbackMemberName('member-openid-1234')).toBe('群友1234')
    expect(fallbackMemberName('ABCD')).toBe('群友ABCD')
  })

  it('表缺失时懒创建并恢复昵称缓存', async () => {
    const { db } = await setup()
    await db.exec('DROP TABLE {member_names}')
    await expect(cacheMemberName(db, 'G1', 'U1', '懒创建昵称', 1)).resolves.toBeUndefined()
    expect(await getCachedMemberName(db, 'G1', 'U1')).toBe('懒创建昵称')
  })
})
