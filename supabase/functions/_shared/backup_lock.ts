// Packing and locking of the nightly cloud copy (cloud-backup function), and
// the opener used by scripts/open-cloud-backup.ts. Web standard APIs only, so
// it runs the same in Deno and Node.
//
// File: "LPB1" | vault-wrapped file key (60) | service-wrapped file key (60)
//       | iv (12) | AES-256-GCM(gzip(JSON))
// Each file has its own random key, stored twice: wrapped with the key in
// Vault (cloud_backup_key), and with one derived from the project's
// service_role key, so losing the Vault row alone does not lose the backups.

const MAGIC = new TextEncoder().encode("LPB1");
const WRAPPED = 12 + 32 + 16;
const enc = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

const rand = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));
const aes = (raw: Bytes, use: KeyUsage[]) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, use);

async function seal(key: Bytes, data: Bytes): Promise<Bytes> {
  const iv = rand(12);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(key, ["encrypt"]), data));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}
async function unseal(key: Bytes, sealed: Bytes): Promise<Bytes> {
  const iv = sealed.subarray(0, 12);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await aes(key, ["decrypt"]), sealed.subarray(12)),
  );
}

function vaultKey(hex: string): Bytes {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("the backup key must be 64 letters and digits (0-9, a-f)");
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}
async function serviceKey(secret: string): Promise<Bytes> {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: enc.encode("ledgerpos-cloud-backup"), info: enc.encode("wrap-v1") },
      base,
      256,
    ),
  );
}

async function pipe(data: Bytes, through: CompressionStream | DecompressionStream): Promise<Bytes> {
  const stream = new Blob([data]).stream().pipeThrough(through as unknown as ReadableWritablePair<Bytes, Bytes>);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function lock(json: Bytes, vaultHex: string, service: string): Promise<Bytes> {
  const fileKey = rand(32);
  const parts = [
    MAGIC,
    await seal(vaultKey(vaultHex), fileKey),
    await seal(await serviceKey(service), fileKey),
    await seal(fileKey, await pipe(json, new CompressionStream("gzip"))),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export async function unlock(file: Bytes, keys: { vaultHex?: string; service?: string }): Promise<Bytes> {
  const head = MAGIC.length;
  if (file.length < head + 2 * WRAPPED + 28 || MAGIC.some((b, i) => file[i] !== b)) {
    throw new Error("this is not a LedgerPOS cloud backup");
  }
  const wrapped = [file.subarray(head, head + WRAPPED), file.subarray(head + WRAPPED, head + 2 * WRAPPED)];
  let fileKey: Bytes | null = null;
  if (keys.vaultHex) fileKey = await unseal(vaultKey(keys.vaultHex), wrapped[0]).catch(() => null);
  if (!fileKey && keys.service) fileKey = await unseal(await serviceKey(keys.service), wrapped[1]).catch(() => null);
  if (!fileKey) throw new Error("that key does not open this backup");
  return await pipe(await unseal(fileKey, file.subarray(head + 2 * WRAPPED)), new DecompressionStream("gzip"));
}
