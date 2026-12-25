import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import postgres, { type ISql, type Sql } from "postgres";

export type { ISql, Sql };

const MIGRATIONS = join(import.meta.dirname, "../migrations");
const LOCK = 7_420_001;

export function connect(url: string): Sql {
  return postgres(url, {
    max: 5,
    onnotice: () => {},
    connection: { TimeZone: "UTC", DateStyle: "ISO" },
    // A calendar day stays the text YYYY-MM-DD, a Date would add a time zone to it.
    types: { day: { to: 1082, from: [1082], serialize: (day: string) => day, parse: (day: string) => day } },
  }) as unknown as Sql;
}

/** All writes go one after the other: there is one scanner and one user, so nobody waits long. */
export async function write<T>(sql: Sql, work: (tx: ISql) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK})`;
    return work(tx);
  })) as T;
}

export async function migrate(sql: Sql): Promise<void> {
  const files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
  await write(sql, async (tx) => {
    await tx`create table if not exists migrations (name text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await tx<{ name: string }[]>`select name from migrations`).map((row) => row.name));
    for (const name of files) {
      if (done.has(name)) continue;
      await tx.unsafe(await readFile(join(MIGRATIONS, name), "utf8"));
      await tx`insert into migrations (name) values (${name})`;
    }
  });
}
