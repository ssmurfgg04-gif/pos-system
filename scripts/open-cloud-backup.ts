// Opens a nightly cloud copy on any computer, away from Supabase.
//   BACKUP_KEY=... node scripts/open-cloud-backup.ts FILE.lpb OUT.json
// (Node 22.18+ or: deno run -A scripts/open-cloud-backup.ts ...)
// BACKUP_KEY is cloud_backup_key from Vault; SERVICE_KEY, the project's
// service_role key, works too. See docs/CLOUD-BACKUPS.md. OUT.json holds
// customers' details: keep it private and delete it when done.
import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";
import { unlock } from "../supabase/functions/_shared/backup_lock.ts";

const [from, to] = process.argv.slice(2);
const { BACKUP_KEY, SERVICE_KEY } = process.env;
if (!from || !to || !(BACKUP_KEY || SERVICE_KEY)) {
  console.error("usage: BACKUP_KEY=... node scripts/open-cloud-backup.ts FILE.lpb OUT.json");
  process.exit(2);
}
try {
  const out = await unlock(new Uint8Array(await readFile(from)), {
    vaultHex: BACKUP_KEY?.trim() || undefined,
    service: SERVICE_KEY?.trim() || undefined,
  });
  const doc = JSON.parse(new TextDecoder().decode(out)) as Record<string, unknown[]>;
  await writeFile(to, out, { mode: 0o600 });
  for (const [table, rows] of Object.entries(doc)) if (rows.length) console.log(`${table}: ${rows.length}`);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
