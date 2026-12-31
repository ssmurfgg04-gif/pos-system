// Checks the short-lived identity token GitHub gives a workflow run, so a
// release can put its files online without a stored key. The token says which
// repository, branch or tag and workflow file is running, signed by GitHub.

const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS_URL = `${ISSUER}/.well-known/jwks`;

export const AUDIENCE = "ledgerpos-release-files";
// Numbers, not names: a renamed or re-created repository can't pass as this one.
export const REPOSITORY_ID = "1365356275";
export const OWNER_ID = "232103099";
const WORKFLOWS = ["release.yml", "rehost-release.yml"];
const REF = /^refs\/(heads\/main|tags\/v\d+\.\d+\.\d+)$/;

export type Claims = Record<string, unknown>;
type Jwk = JsonWebKey & { kid?: string };

/** Why these claims may not publish files; "" when they may. */
export function refusal(c: Claims, now = Math.floor(Date.now() / 1000)): string {
  if (c.iss !== ISSUER) return "issuer";
  if (c.aud !== AUDIENCE) return "audience";
  if (!(typeof c.exp === "number" && c.exp > now)) return "expired";
  if (typeof c.nbf === "number" && c.nbf > now + 60) return "not valid yet";
  if (String(c.repository_id) !== REPOSITORY_ID || String(c.repository_owner_id) !== OWNER_ID) return "repository";
  if (c.event_name !== "push" && c.event_name !== "workflow_dispatch") return "event";
  const ref = String(c.ref ?? "");
  if (!REF.test(ref)) return "branch or tag";
  const repo = String(c.repository ?? "");
  if (!WORKFLOWS.some((w) => c.workflow_ref === `${repo}/.github/workflows/${w}@${ref}`)) return "workflow";
  return "";
}

function bytes(b64url: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64url.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function githubKeys(): Promise<Jwk[]> {
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new Error(`keys ${r.status}`);
  return (await r.json()).keys ?? [];
}

/** The token's claims when GitHub signed it, otherwise null. */
export async function verify(token: string, keys: () => Promise<Jwk[]> = githubKeys): Promise<Claims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(bytes(parts[0])));
    if (head.alg !== "RS256" || typeof head.kid !== "string") return null;
    const jwk = (await keys()).find((k) => k.kid === head.kid && k.kty === "RSA");
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      bytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    return ok ? JSON.parse(new TextDecoder().decode(bytes(parts[1]))) : null;
  } catch {
    return null;
  }
}
