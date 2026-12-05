import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  applyRoomConfigEntries,
  defaultRoomConfig,
  type RoomConfigState,
} from '@tetrio-selfhost/compatible-api/room-config'
import type { OidcStore } from '@tetrio-selfhost/compatible-api/oidc'
import type { RoomStore } from '@tetrio-selfhost/compatible-api/ribbon'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { createSoloStore } from './solo-store'

const customRooms = sqliteTable('custom_rooms', {
  id: text('id').primaryKey().notNull(),
  settings: text('settings', { mode: 'json' }).notNull(),
})

function settingsEntries(config: RoomConfigState) {
  const defaults = defaultRoomConfig()
  const fields = (state: RoomConfigState) => ({
    ...state.room,
    ...Object.fromEntries(
      Object.entries({ ...state.game, ...state.extras, presets: state.presets }).map(
        ([key, value]) => [`options.${key}`, value],
      ),
    ),
    ...Object.fromEntries(
      Object.entries(state.match).map(([key, value]) => [`match.${key}`, value]),
    ),
  })
  const baseline: Record<string, unknown> = fields(defaults)
  return Object.entries(fields(config))
    .filter(([index, value]) => value !== baseline[index])
    .map(([index, value]) => ({ index, value }))
}

export function openDatabase(path: string) {
  mkdirSync(dirname(path), { recursive: true })
  const sqlite = new Database(path, { strict: true })
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS custom_rooms (
        id TEXT PRIMARY KEY NOT NULL,
        settings TEXT NOT NULL
      )
    `)
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS oidc_accounts (
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        username TEXT NOT NULL,
        PRIMARY KEY (scope, id)
      );
      CREATE TABLE IF NOT EXISTS oidc_sessions (
        scope TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        account_id TEXT NOT NULL,
        PRIMARY KEY (scope, token_hash)
      );
    `)
    const oidc: OidcStore = {
      list(scope) {
        return sqlite
          .query<{ id: string; username: string }, [string]>(
            'SELECT id, username FROM oidc_accounts WHERE scope = ?',
          )
          .all(scope)
      },
      saveSession: sqlite.transaction((scope, account, tokenHash) => {
        sqlite.run(
          'INSERT INTO oidc_accounts VALUES (?, ?, ?) ON CONFLICT(scope, id) DO UPDATE SET username = excluded.username',
          [scope, account.id, account.username],
        )
        sqlite.run('INSERT INTO oidc_sessions VALUES (?, ?, ?)', [scope, tokenHash, account.id])
      }),
      findSession(scope, tokenHash) {
        return (
          sqlite
            .query<{ id: string; username: string }, [string, string]>(`
          SELECT id, username FROM oidc_sessions AS session
          JOIN oidc_accounts AS account ON account.scope = session.scope AND account.id = session.account_id
          WHERE session.scope = ? AND session.token_hash = ?
        `)
            .get(scope, tokenHash) ?? undefined
        )
      },
    }
    const db = drizzle(sqlite)
    const rooms: RoomStore = {
      create(id, config) {
        return (
          db
            .insert(customRooms)
            .values({ id, settings: settingsEntries(config) })
            .onConflictDoNothing({ target: customRooms.id })
            .returning({ id: customRooms.id })
            .get() !== undefined
        )
      },
      get(id) {
        const row = db.select().from(customRooms).where(eq(customRooms.id, id)).get()
        return row && applyRoomConfigEntries(defaultRoomConfig(), row.settings)
      },
      save(id, config) {
        const result = db
          .update(customRooms)
          .set({ settings: settingsEntries(config) })
          .where(eq(customRooms.id, id))
          .returning({ id: customRooms.id })
          .get()
        if (!result) throw new Error(`Room ${id} is missing from the database`)
      },
    }
    return { rooms, oidc, solo: createSoloStore(db), close: () => sqlite.close() }
  } catch (error) {
    sqlite.close()
    throw error
  }
}
