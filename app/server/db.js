// Server-only database access (apps-database skill pattern).
// Postgres via DATABASE_URL when published (the platform sets it, plus
// CURSOR_APP_ID); local PGlite in .pglite/ otherwise (this VM / dev).
// The published server REFUSES to run without DATABASE_URL rather than
// silently keeping data in an ephemeral local database. Never import this
// from browser code. Parameterized queries only — never interpolate values.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const published = (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";
// On globalThis, not module variables: dev servers may load this module
// more than once and each copy must share one database/pool.
const cache = globalThis;

export async function sql(text, params = []) {
  if (databaseUrl !== "") {
    cache.dbPool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
    return (await cache.dbPool.query(text, params)).rows;
  }
  const building =
    process.env.npm_lifecycle_event === "build" || process.env.NEXT_PHASE === "phase-production-build";
  if (published && !building) {
    throw new Error("DATABASE_URL is not set: declare the database in cursor-app.json and publish again");
  }
  cache.dbLocal ??= startLocal().catch((error) => {
    cache.dbLocal = undefined;
    throw error;
  });
  return (await (await cache.dbLocal).query(text, params)).rows;
}

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

async function startLocal() {
  // Two processes writing one PGlite folder corrupt it, and production
  // builds run several workers, so production builds/servers get a fresh
  // in-memory database. BLURAY_PGLITE_DIR overrides the folder (tests).
  const dir = process.env.BLURAY_PGLITE_DIR || ".pglite";
  const db = new PGlite(process.env.NODE_ENV === "production" ? undefined : dir);
  try {
    await db.exec("create table if not exists schema_migrations (name text primary key)");
    const done = new Set(
      (await db.query("select name from schema_migrations")).rows.map((r) => r.name),
    );
    const files = (await readdir(MIGRATIONS_DIR).catch(() => [])).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files.filter((f) => !done.has(f))) {
      const migration = await readFile(MIGRATIONS_DIR + file, "utf8");
      await db.transaction(async (tx) => {
        await tx.exec(migration);
        await tx.query("insert into schema_migrations (name) values ($1)", [file]);
      });
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}
