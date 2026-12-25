import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPostgres } from "../examples/embedded-postgres.ts";

let stop = async () => {};

export async function globalSetup() {
  if (process.env.DATABASE_URL) return;
  const postgres = await startPostgres(await mkdtemp(join(tmpdir(), "tracker-test-")));
  process.env.DATABASE_URL = postgres.url;
  stop = postgres.stop;
}

export const globalTeardown = () => stop();
