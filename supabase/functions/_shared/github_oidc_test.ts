import { AUDIENCE, type Claims, OWNER_ID, refusal, REPOSITORY_ID, verify } from "./github_oidc.ts";

const now = 1_800_000_000;
const good: Claims = {
  iss: "https://token.actions.githubusercontent.com",
  aud: AUDIENCE,
  exp: now + 300,
  nbf: now - 5,
  repository: "someone/pos",
  repository_id: REPOSITORY_ID,
  repository_owner_id: OWNER_ID,
  event_name: "push",
  ref: "refs/tags/v1.19.0",
  workflow_ref: "someone/pos/.github/workflows/release.yml@refs/tags/v1.19.0",
};

function eq(got: unknown, want: unknown, what: string) {
  if (got !== want) throw new Error(`${what}: got ${got}, want ${want}`);
}

Deno.test("only this repository's release workflows may publish", () => {
  eq(refusal(good, now), "", "a release");
  const main = "refs/heads/main";
  eq(refusal({ ...good, ref: main, event_name: "workflow_dispatch", workflow_ref: `someone/pos/.github/workflows/rehost-release.yml@${main}` }, now), "", "re-host");
  const bad: Array<[Claims, string]> = [
    [{ iss: "https://example.com" }, "issuer"],
    [{ aud: "sts.amazonaws.com" }, "audience"],
    [{ exp: now }, "expired"],
    [{ exp: undefined }, "expired"],
    [{ nbf: now + 600 }, "not valid yet"],
    [{ repository_id: "1" }, "repository"],
    [{ repository_owner_id: "1" }, "repository"],
    [{ event_name: "pull_request" }, "event"],
    [{ event_name: "pull_request_target" }, "event"],
    [{ ref: "refs/heads/feature" }, "branch or tag"],
    [{ ref: "refs/pull/3/merge" }, "branch or tag"],
    [{ workflow_ref: "someone/pos/.github/workflows/ci.yml@refs/tags/v1.19.0" }, "workflow"],
    [{ workflow_ref: "someone/pos/.github/workflows/release.yml@refs/heads/feature" }, "workflow"],
  ];
  for (const [change, why] of bad) eq(refusal({ ...good, ...change }, now), why, JSON.stringify(change));
});

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (o: unknown) => b64(new TextEncoder().encode(JSON.stringify(o)));

Deno.test("a token counts only with GitHub's signature", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" };
  const keys = () => Promise.resolve([jwk]);
  const body = `${enc({ alg: "RS256", kid: "k1" })}.${enc(good)}`;
  const sig = b64(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(body))));
  eq((await verify(`${body}.${sig}`, keys))?.ref, good.ref, "signed");
  const forged = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ ...good, ref: "refs/heads/main" })}`;
  eq(await verify(`${forged}.${sig}`, keys), null, "changed after signing");
  eq(await verify(`${enc({ alg: "none", kid: "k1" })}.${enc(good)}.`, keys), null, "no signature");
  eq(await verify(`${enc({ alg: "RS256", kid: "k2" })}.${enc(good)}.${sig}`, keys), null, "unknown key");
  eq(await verify("nonsense", keys), null, "nonsense");
});
