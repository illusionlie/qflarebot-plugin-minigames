import { afterEach, describe, expect, it } from 'vitest'
import { checkIn, getBalance, getLastCheckin } from '../src/chips.js'
import { defaultConfig } from '../src/config.js'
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

describe('筹码账本与签到', () => {
  it('余额按群和用户隔离，空余额为 0', async () => {
    const { db } = await setup()
    await db.run(
      `INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, user_id, ref_id) DO NOTHING`,
      'group-a', 'user-a', 'seed:a', 120, 'test', 1,
    )

    expect(await getBalance(db, 'group-a', 'user-a')).toBe(120)
    expect(await getBalance(db, 'group-a', 'user-b')).toBe(0)
    expect(await getBalance(db, 'group-b', 'user-a')).toBe(0)
    expect(await getLastCheckin(db, 'group-a', 'user-a')).toBeNull()
  })

  it('签到发奖并严格执行冷却边界', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, checkin_reward: 100, checkin_cooldown_seconds: 60 }
    const now = 10_000

    await expect(checkIn(db, cfg, 'group-a', 'user-a', now)).resolves.toEqual({
      ok: true,
      reward: 100,
      balance: 100,
      lastCheckinAt: now,
    })

    await expect(checkIn(db, cfg, 'group-a', 'user-a', now + 59_999)).resolves.toMatchObject({
      ok: false,
      retryAfterMs: 1,
      lastCheckinAt: now,
    })
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)

    await expect(checkIn(db, cfg, 'group-a', 'user-a', now + 60_000)).resolves.toEqual({
      ok: true,
      reward: 100,
      balance: 200,
      lastCheckinAt: now + 60_000,
    })
  })

  it('零冷却仍然要求时间严格前进', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, checkin_reward: 7, checkin_cooldown_seconds: 0 }

    expect((await checkIn(db, cfg, 'group-a', 'user-a', 500)).ok).toBe(true)
    await expect(checkIn(db, cfg, 'group-a', 'user-a', 500)).resolves.toMatchObject({
      ok: false,
      retryAfterMs: 0,
      lastCheckinAt: 500,
    })
    expect((await checkIn(db, cfg, 'group-a', 'user-a', 501)).ok).toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(14)
  })

  it('同一时刻并发签到只发一次奖', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, checkin_reward: 100, checkin_cooldown_seconds: 86_400 }
    const now = 100_000

    const results = await Promise.all(
      Array.from({ length: 20 }, () => checkIn(db, cfg, 'group-a', 'user-a', now)),
    )

    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok)).toHaveLength(19)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(100)
    expect(await getLastCheckin(db, 'group-a', 'user-a')).toBe(now)

    const ledger = await db.all<{ ref_id: string }>(
      'SELECT ref_id FROM {chip_ledger} WHERE group_id = ? AND user_id = ?',
      'group-a',
      'user-a',
    )
    expect(ledger).toEqual([{ ref_id: `checkin:${now}` }])
  })

  it('batch 支持 RETURNING，失败时真实回滚，并校验 SQL 作用域', async () => {
    const { db } = await setup()
    const returned = await db.batch<{ last_checkin_at: number }>([
      {
        sql: `INSERT INTO {checkins} (group_id, user_id, last_checkin_at)
              VALUES (?, ?, ?) RETURNING last_checkin_at`,
        params: ['group-a', 'user-a', 123],
      },
    ])
    expect(returned).toEqual([{ changes: 1, results: [{ last_checkin_at: 123 }] }])

    await expect(db.batch([
      {
        sql: 'INSERT INTO {checkins} (group_id, user_id, last_checkin_at) VALUES (?, ?, ?)',
        params: ['group-b', 'user-b', 456],
      },
      {
        sql: `INSERT INTO {chip_ledger} (group_id, user_id, ref_id, delta, reason, created_at)
              VALUES (?, ?, ?, NULL, ?, ?)`,
        params: ['group-b', 'user-b', 'bad', 'test', 456],
      },
    ])).rejects.toThrow(/NOT NULL/)
    expect(await getLastCheckin(db, 'group-b', 'user-b')).toBeNull()

    await expect(db.exec('SELECT * FROM sqlite_master')).rejects.toThrow(/不属于本插件/)
  })

  it('不同群的签到互不占用冷却', async () => {
    const { db } = await setup()
    const cfg = { ...defaultConfig, checkin_reward: 30, checkin_cooldown_seconds: 100 }

    expect((await checkIn(db, cfg, 'group-a', 'user-a', 1_000)).ok).toBe(true)
    expect((await checkIn(db, cfg, 'group-b', 'user-a', 1_000)).ok).toBe(true)
    expect(await getBalance(db, 'group-a', 'user-a')).toBe(30)
    expect(await getBalance(db, 'group-b', 'user-a')).toBe(30)
  })
})
