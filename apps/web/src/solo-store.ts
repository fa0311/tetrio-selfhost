import { and, asc, desc, eq, sql } from 'drizzle-orm'
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import {
  parseZen,
  type SoloRecord,
  type SoloStore,
  type ZenProgress,
} from '@tetrio-selfhost/compatible-api/solo'

const zenProgress = sqliteTable('zen_progress', {
  userId: text('user_id').primaryKey().notNull(),
  cycle: integer('cycle').notNull(),
  progress: text('progress', { mode: 'json' }).$type<ZenProgress>().notNull(),
})

const soloRecords = sqliteTable('solo_records', {
  id: text('id').primaryKey().notNull(),
  userId: text('user_id').notNull(),
  mode: text('mode', { enum: ['40l', 'blitz'] }).notNull(),
  ts: text('ts').notNull(),
  sortValue: real('sort_value').notNull(),
  record: text('record', { mode: 'json' }).$type<SoloRecord>().notNull(),
  replay: text('replay', { mode: 'json' }).notNull(),
})

export function createSoloStore(db: BunSQLiteDatabase): SoloStore {
  db.run(sql`CREATE TABLE IF NOT EXISTS zen_progress (
    user_id TEXT PRIMARY KEY NOT NULL,
    cycle INTEGER NOT NULL,
    progress TEXT NOT NULL
  )`)
  db.run(sql`CREATE TABLE IF NOT EXISTS solo_records (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    ts TEXT NOT NULL,
    sort_value REAL NOT NULL,
    record TEXT NOT NULL,
    replay TEXT NOT NULL
  )`)
  db.run(sql`CREATE INDEX IF NOT EXISTS solo_records_recent ON solo_records (user_id, ts DESC)`)
  db.run(
    sql`CREATE INDEX IF NOT EXISTS solo_records_best ON solo_records (user_id, mode, sort_value, ts)`,
  )
  return {
    zen(userId) {
      const row = db.select().from(zenProgress).where(eq(zenProgress.userId, userId)).get()
      return row && parseZen(row.progress)
    },
    saveZen(userId, progress) {
      db.insert(zenProgress)
        .values({ userId, cycle: progress.cycle, progress })
        .onConflictDoUpdate({
          target: zenProgress.userId,
          set: { cycle: progress.cycle, progress },
          setWhere: sql`${zenProgress.cycle} <= excluded.cycle`,
        })
        .run()
    },
    saveRecord(userId, record, replay) {
      const { id, mode, ts, results } = record
      const sortValue = mode === '40l' ? results.stats.finaltime : -results.stats.score
      const saved = db
        .insert(soloRecords)
        .values({ id, userId, mode, ts, sortValue, record, replay })
        .onConflictDoUpdate({
          target: soloRecords.id,
          set: { id: sql`excluded.id` },
          setWhere: eq(soloRecords.userId, userId),
        })
        .returning({ record: soloRecords.record })
        .get()
      if (!saved) throw new Error('Conflicting solo record ID')
      return saved.record
    },
    best(userId, mode) {
      return db
        .select({ record: soloRecords.record })
        .from(soloRecords)
        .where(and(eq(soloRecords.userId, userId), eq(soloRecords.mode, mode)))
        .orderBy(asc(soloRecords.sortValue), asc(soloRecords.ts))
        .limit(1)
        .get()?.record
    },
    recent(userId) {
      return db
        .select({ record: soloRecords.record })
        .from(soloRecords)
        .where(eq(soloRecords.userId, userId))
        .orderBy(desc(soloRecords.ts))
        .limit(100)
        .all()
        .map(({ record }) => record)
    },
    replay(userId, id) {
      return db
        .select({ record: soloRecords.record, replay: soloRecords.replay })
        .from(soloRecords)
        .where(and(eq(soloRecords.userId, userId), eq(soloRecords.id, id)))
        .get()
    },
  }
}
