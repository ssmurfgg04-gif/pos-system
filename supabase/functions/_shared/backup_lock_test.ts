import { lock, unlock } from "./backup_lock.ts";

const V = "ab".repeat(32);
const S = "service-role-key-for-the-test";
const doc = new TextEncoder().encode(JSON.stringify({ sync_stores: [{ name: "Kiosk é", n: 1 }], big: "x".repeat(200000) }));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const fails = async (p: Promise<unknown>) => await p.then(() => false, () => true);
const must = (ok: boolean, what: string) => {
  if (!ok) throw new Error(what);
};

Deno.test("a locked copy opens with either key and nothing else", async () => {
  const file = await lock(doc, V, S);
  must(file.length < 2000, "packed");
  must(same(await unlock(file, { vaultHex: V }), doc), "opens with the Vault key");
  must(same(await unlock(file, { service: S }), doc), "opens with the service key");
  must(same(await unlock(file, { vaultHex: "00".repeat(32), service: S }), doc), "falls back to the service key");
  must(await fails(unlock(file, { vaultHex: "00".repeat(32), service: "no" })), "wrong keys refused");
  must(!new TextDecoder("latin1").decode(file).includes("sync_stores"), "nothing readable in the file");
});

Deno.test("a damaged or foreign file is refused", async () => {
  const file = await lock(doc, V, S);
  file[file.length - 5] ^= 1;
  must(await fails(unlock(file, { vaultHex: V })), "damaged file refused");
  must(await fails(unlock(new Uint8Array(500), { vaultHex: V })), "foreign file refused");
});
