// etims — Edge Function (Deno). KRA eTIMS OSCU for every LedgerPOS store.
//
// Tills call this with their device identity; the store's OSCU credentials
// (cmcKey) live only in etims_devices and never reach a till. Invoice
// numbers come from etims_reserve_invoice (row lock + bound to the sale),
// so several tills in one shop still send KRA one gapless sequence and a
// retry of the same sale reuses its number.
//
// POST /functions/v1/etims  { p_device_id, p_secret_hash, action, ... }
//   connect  { env, tin, bhfId, dvcSrlNo, lastInvcNo?, ownerCapability? }
//   status   {}
//   classes  { q }                       KRA item classification search
//   defaults { defaultClsCd }
//   sale     { kind: 'S'|'R', clientRef, orgClientRef?, sale: {...} }
//   stock    { clientRef, sarTyCd, occurredAt, line: {...}, remainQtyMilli }
//   purchases     { lastReqDt }           supplier invoices KRA lists for this PIN
//   purchase_save { clientRef, decision, purchase: {...}, lines: [...] }
//   imports       { lastReqDt }           customs import items
//   import_update { decision, item: {...}, line?: {...} }
//   notices       { lastReqDt }           KRA notices to the taxpayer
//
// Responses: { ok: true, ... } | { ok: false, error, retry? }
import {
  buildImportUpdate, buildPurchase, buildSale, classifyKra, itemCode, kenyaStamp, lastReqDtOf, qtyUnitFor, receiptQrUrl, TaxType,
} from "./payload.ts";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const KRA = {
  sandbox: (Deno.env.get("ETIMS_SANDBOX_URL") ?? "https://etims-api-sbx.kra.go.ke/etims-api").replace(/\/$/, ""),
  production: (Deno.env.get("ETIMS_PRODUCTION_URL") ?? "https://etims-api.kra.go.ke/etims-api").replace(/\/$/, ""),
};
type Env = keyof typeof KRA;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function db(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

async function rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T | null> {
  const r = await db(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
  if (!r.ok) return null;
  return await r.json().catch(() => null);
}

async function rows<T = any>(path: string): Promise<T[]> {
  const r = await db(path);
  if (!r.ok) return [];
  const j = await r.json().catch(() => []);
  return Array.isArray(j) ? j : [];
}

async function deviceTeam(deviceId: string, secretHash: string): Promise<string> {
  if (!deviceId || !secretHash) return "";
  const r = await rows<{ team_code: string }>(
    `sync_devices?device_id=eq.${encodeURIComponent(deviceId)}&secret_hash=eq.${encodeURIComponent(secretHash)}` +
      `&approved=eq.true&revoked=eq.false&select=team_code`,
  );
  return r.length === 1 ? String(r[0].team_code ?? "") : "";
}

type Device = {
  team_code: string; env: Env; tin: string; bhf_id: string; dvc_srl_no: string; cmc_key: string;
  trade_nm: string; bhf_nm: string; sdc_id: string; mrc_no: string; default_cls_cd: string;
  next_invc_no: number; active: boolean;
};

async function deviceFor(team: string): Promise<Device | null> {
  const r = await rows<Device>(`etims_devices?team_code=eq.${encodeURIComponent(team)}&select=*`);
  const d = r[0] ?? null;
  if (!d) return null;
  // v1.18: KRA's device key is kept in Supabase Vault; the table only holds
  // the word "vault". Swap in the real key for this call only.
  if (d.cmc_key === "vault") {
    const k = await rpc<string>("etims_cmc_key_get", { p_team: team });
    d.cmc_key = typeof k === "string" ? k : "";
  }
  return d;
}

function publicDevice(d: Device | null) {
  if (!d) return { connected: false };
  return {
    connected: !!d.cmc_key && d.active, env: d.env, tin: d.tin, bhfId: d.bhf_id, dvcSrlNo: d.dvc_srl_no,
    tradeName: d.trade_nm, branchName: d.bhf_nm, sdcId: d.sdc_id, mrcNo: d.mrc_no,
    defaultClsCd: d.default_cls_cd, nextInvoiceNo: d.next_invc_no,
  };
}

// One KRA call. Never throws: network trouble comes back as retry=true.
async function kra(env: Env, path: string, body: unknown, d?: Pick<Device, "tin" | "bhf_id" | "cmc_key">) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (d) {
    headers.tin = d.tin;
    headers.bhfId = d.bhf_id;
    headers.cmcKey = d.cmc_key;
  }
  try {
    const r = await fetch(`${KRA[env]}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(25_000) });
    const j = await r.json().catch(() => null);
    if (!j) return { ok: false, retry: true, duplicate: false, code: String(r.status), msg: `KRA answered ${r.status}`, data: null, raw: null };
    const code = String(j.resultCd ?? "");
    // See classifyKra: 000/00/0000/001 ok, 994 duplicate, 89x/999/5xx retry.
    const { ok, retry, duplicate } = classifyKra(r.status, code, j.data);
    return { ok, retry, duplicate, code, msg: String(j.resultMsg ?? ""), data: j.data ?? null, raw: j };
  } catch (e) {
    return { ok: false, retry: true, duplicate: false, code: "net", msg: `KRA unreachable: ${String(e).slice(0, 120)}`, data: null, raw: null };
  }
}

// v1.18: connecting eTIMS always needs the owner's cloud password. Before,
// a shop with no owner cloud login let any till connect (or swap) the KRA
// device, which signs invoices in the owner's tax name.
async function ownerCheck(team: string, capability: string): Promise<string> {
  const owners = await rows(`portal_accounts?team_code=eq.${encodeURIComponent(team)}&select=team_code&limit=1`);
  if (owners.length === 0) return "owner approval required: set the owner cloud password first (Settings → Team)";
  if (!capability) return "owner approval required, confirm with the owner password";
  const ok = await rpc("owner_capability_check", { p_capability: capability, p_action: "etims_connect", p_team: team });
  return ok !== null && ok !== false ? "" : "owner approval required, confirm with the owner password";
}

// ---- actions ---------------------------------------------------------------

async function connect(team: string, b: any) {
  const env: Env = b.env === "production" ? "production" : "sandbox";
  const tin = String(b.tin ?? "").trim().toUpperCase();
  const bhfId = String(b.bhfId ?? "00").trim() || "00";
  const serial = String(b.dvcSrlNo ?? "").trim();
  if (!/^[A-Z]\d{9}[A-Z]$/.test(tin)) return json({ ok: false, error: "KRA PIN looks wrong (e.g. P051234567X)" }, 400);
  if (!/^\d{2}$/.test(bhfId)) return json({ ok: false, error: "branch ID is two digits, usually 00" }, 400);
  if (!serial) return json({ ok: false, error: "enter the OSCU device serial number from the eTIMS portal" }, 400);
  const refused = await ownerCheck(team, String(b.ownerCapability ?? ""));
  if (refused) {
    return json({ ok: false, error: refused, code: "owner_approval_required", ownerSetupNeeded: refused.includes("set the owner") }, 403);
  }
  const prev = await deviceFor(team);
  const r = await kra(env, "/selectInitOsdcInfo", { tin, bhfId, dvcSrlNo: serial });
  let info = r.data?.info ?? null;
  if (!r.ok || !info?.cmcKey) {
    // 902 "device already installed": keep the key we hold for this exact device.
    const same = prev && prev.env === env && prev.tin === tin && prev.bhf_id === bhfId && prev.dvc_srl_no === serial && prev.cmc_key;
    if (!(r.code === "902" && same)) {
      return json({ ok: false, error: `KRA refused the device: ${r.msg || r.code}`, retry: r.retry }, r.retry ? 503 : 422);
    }
    info = { cmcKey: prev!.cmc_key, tradeNm: prev!.trade_nm, bhfNm: prev!.bhf_nm, sdcId: prev!.sdc_id, mrcNo: prev!.mrc_no };
  }
  const sameDevice = prev && prev.tin === tin && prev.bhf_id === bhfId && prev.env === env;
  const lastInvc = Math.max(0, Math.floor(Number(b.lastInvcNo ?? 0)));
  const next = Math.max(sameDevice ? prev!.next_invc_no : 1, lastInvc + 1);
  const row = {
    team_code: team, env, tin, bhf_id: bhfId, dvc_srl_no: serial, cmc_key: "vault",
    trade_nm: String(info.tradeNm ?? ""), bhf_nm: String(info.bhfNm ?? ""), sdc_id: String(info.sdcId ?? ""),
    mrc_no: String(info.mrcNo ?? ""), next_invc_no: next, active: true, updated_at: new Date().toISOString(),
  };
  const w = await db("etims_devices?on_conflict=team_code", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(row),
  });
  if (!w.ok) return json({ ok: false, error: "could not save the eTIMS device" }, 503);
  const put = await rpc("etims_cmc_key_put", { p_team: team, p_key: String(info.cmcKey) });
  if (put !== true) {
    await db(`etims_devices?team_code=eq.${encodeURIComponent(team)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ active: false }),
    });
    return json({ ok: false, error: "could not store the eTIMS key safely, try again" }, 503);
  }
  return json({ ok: true, device: publicDevice({ ...(prev ?? {}), ...row } as Device) });
}

async function classes(team: string, b: any) {
  const d = await deviceFor(team);
  if (!d?.cmc_key) return json({ ok: false, error: "connect eTIMS first" }, 409);
  const have = await rows(`etims_item_classes?env=eq.${d.env}&select=cls_cd&limit=1`);
  if (have.length === 0) {
    const r = await kra(d.env, "/selectItemClsList", { tin: d.tin, bhfId: d.bhf_id, lastReqDt: "20180520000000" }, d);
    const list = Array.isArray(r.data?.itemClsList) ? r.data.itemClsList : [];
    if (!r.ok || list.length === 0) return json({ ok: false, error: `KRA class list unavailable: ${r.msg || r.code}`, retry: true }, 503);
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500).map((c: any) => ({
        env: d.env, cls_cd: String(c.itemClsCd), cls_nm: String(c.itemClsNm ?? ""),
        cls_lvl: Number(c.itemClsLvl ?? 0), tax_ty_cd: String(c.taxTyCd ?? ""),
      }));
      await db("etims_item_classes?on_conflict=env,cls_cd", {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(chunk),
      });
    }
  }
  const q = String(b.q ?? "").trim().replace(/[%*,()]/g, " ").slice(0, 60);
  const filter = q
    ? (/^\d+$/.test(q) ? `&cls_cd=like.${encodeURIComponent(q)}*` : `&cls_nm=ilike.*${encodeURIComponent(q)}*`)
    : "";
  const found = await rows(`etims_item_classes?env=eq.${d.env}${filter}&select=cls_cd,cls_nm,cls_lvl,tax_ty_cd&order=cls_lvl.desc,cls_nm&limit=40`);
  return json({ ok: true, classes: found.map((c: any) => ({ code: c.cls_cd, name: c.cls_nm, level: c.cls_lvl, taxType: c.tax_ty_cd })) });
}

async function setDefaults(team: string, b: any) {
  const cls = String(b.defaultClsCd ?? "").trim();
  if (!/^\d{1,10}$/.test(cls)) return json({ ok: false, error: "pick an item class from KRA's list" }, 400);
  const w = await db(`etims_devices?team_code=eq.${encodeURIComponent(team)}`, {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ default_cls_cd: cls, updated_at: new Date().toISOString() }),
  });
  if (!w.ok) return json({ ok: false, error: "could not save" }, 503);
  return json({ ok: true, device: publicDevice(await deviceFor(team)) });
}

const TAX: TaxType[] = ["A", "B", "C", "D", "E"];

// Make sure every line's product is registered with KRA; returns item codes.
async function ensureItems(d: Device, lines: any[], cashier: { id: string; name: string }) {
  const out: Record<string, { itemCd: string; clsCd: string; taxTy: TaxType; qtyUnitCd: string }> = {};
  for (const l of lines) {
    const key = String(l.itemKey ?? "").slice(0, 120);
    if (!key || out[key]) continue;
    const taxTy = (TAX.includes(l.taxTy) ? l.taxTy : "B") as TaxType;
    const qtyUnitCd = qtyUnitFor(l.unit);
    const clsCd = String(l.clsCd || d.default_cls_cd || "");
    const have = (await rows(`etims_items?team_code=eq.${encodeURIComponent(d.team_code)}&item_key=eq.${encodeURIComponent(key)}&select=*`))[0];
    if (have && have.tax_ty_cd === taxTy && have.item_cls_cd === clsCd) {
      out[key] = { itemCd: have.item_cd, clsCd: have.item_cls_cd, taxTy, qtyUnitCd: have.qty_unit_cd };
      continue;
    }
    if (!clsCd) throw { error: "choose a default KRA item class in Settings → eTIMS", retry: false };
    let itemCd = have?.item_cd as string | undefined;
    if (!itemCd) {
      const seq = await rpc<number>("etims_next_item_seq", { p_team: d.team_code });
      if (!seq) throw { error: "could not number the item", retry: true };
      itemCd = itemCode(seq, { service: !!l.service, qtyUnitCd });
    }
    const r = await kra(d.env, "/saveItem", {
      tin: d.tin, bhfId: d.bhf_id, itemCd, itemClsCd: clsCd, itemTyCd: l.service ? "3" : "2",
      itemNm: String(l.name ?? "Item").slice(0, 200), itemStdNm: null, orgnNatCd: "KE", pkgUnitCd: "NT",
      qtyUnitCd, taxTyCd: taxTy, btchNo: null, bcd: l.barcode ? String(l.barcode).slice(0, 20) : null,
      dftPrc: Math.round(Number(l.unitPriceCents ?? 0)) / 100, grpPrcL1: null, grpPrcL2: null, grpPrcL3: null,
      grpPrcL4: null, grpPrcL5: null, addInfo: null, sftyQty: null, isrcAplcbYn: "N", useYn: "Y",
      regrId: cashier.id, regrNm: cashier.name, modrId: cashier.id, modrNm: cashier.name,
    }, d);
    if (!r.ok) throw { error: `KRA would not register "${l.name}": ${r.msg || r.code}`, retry: r.retry };
    await db("etims_items?on_conflict=team_code,item_key", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ team_code: d.team_code, item_key: key, item_cd: itemCd, item_cls_cd: clsCd, tax_ty_cd: taxTy, qty_unit_cd: qtyUnitCd }),
    });
    out[key] = { itemCd, clsCd, taxTy, qtyUnitCd };
  }
  return out;
}

function stampOf(d: Device, inv: any) {
  return {
    invcNo: Number(inv.invc_no), curRcptNo: Number(inv.cur_rcpt_no ?? 0), totRcptNo: Number(inv.tot_rcpt_no ?? 0),
    intrlData: String(inv.intrl_data ?? ""), rcptSign: String(inv.rcpt_sign ?? ""), sdcDateTime: String(inv.sdc_date_time ?? ""),
    sdcId: d.sdc_id, mrcNo: d.mrc_no, env: d.env, tin: d.tin, bhfId: d.bhf_id,
    qr: receiptQrUrl(d.env, d.tin, d.bhf_id, String(inv.rcpt_sign ?? "")),
  };
}

// ---- strict order ---------------------------------------------------------
// KRA expects invoice numbers in order. Every send holds the store's lease;
// inside it, an earlier invoice still waiting (KRA was unreachable) goes
// first. While that one can't get through, nothing newer is numbered.

async function withLease<T>(team: string, fn: () => Promise<T>): Promise<T | null> {
  const holder = crypto.randomUUID();
  for (let i = 0; i < 6; i++) {
    if (await rpc<boolean>("etims_lease", { p_team: team, p_holder: holder, p_seconds: 120 })) {
      try {
        return await fn();
      } finally {
        await rpc("etims_unlease", { p_team: team, p_holder: holder });
      }
    }
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 600));
  }
  return null; // another till is sending: the caller retries in a few seconds
}

// Returns false when the row could not be written: callers that record a
// KRA signature must fail the response (the till retries) rather than
// report success for a stamp the cloud never stored.
async function patchInvoice(team: string, clientRef: string, kind: string, patch: Record<string, unknown>): Promise<boolean> {
  const r = await db(`etims_invoices?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}&kind=eq.${kind}`, {
    method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }),
  });
  await rpc("etims_bump_attempts", { p_team: team, p_client_ref: clientRef, p_kind: kind });
  return r.ok;
}

// A number whose request already went to KRA at least once may have been
// signed even when we never saw the answer (timeout after acceptance, or
// the "signed" patch failed). Such a number is NEVER handed back: a later
// refusal can be KRA's answer to a duplicate, and releasing would give an
// already-signed invcNo to a different sale. It is parked as rejected with
// a reconcile note instead (a gap is recoverable, a reused number is not).
function unreleasedPatch(r: any) {
  return { status: "rejected", response: { ...(r.raw ?? {}), reconcile: "refused on re-send: may already be signed at KRA, number not reused" } };
}

function signedPatch(r: any) {
  return {
    status: "signed", response: r.raw,
    cur_rcpt_no: Number(r.data?.curRcptNo ?? 0), tot_rcpt_no: Number(r.data?.totRcptNo ?? 0),
    intrl_data: String(r.data?.intrlData ?? ""), rcpt_sign: String(r.data?.rcptSign ?? ""),
    sdc_date_time: String(r.data?.sdcDateTime ?? ""),
  };
}

// Send the oldest invoice still waiting (other than `except`). Returns
// false when it could not get through (queue blocked: retry later).
async function drainHead(d: Device, except: string): Promise<boolean> {
  const head = (await rows(`etims_invoices?team_code=eq.${encodeURIComponent(d.team_code)}&status=eq.pending&request=not.is.null` +
    `&client_ref=neq.${encodeURIComponent(except)}&order=invc_no.asc&limit=1&select=client_ref,kind,request,invc_no`))[0];
  if (!head) return true;
  const r = await kra(d.env, "/saveTrnsSalesOsdc", head.request, d);
  if (r.ok) {
    return await patchInvoice(d.team_code, head.client_ref, head.kind, signedPatch(r));
  }
  if (r.retry) {
    await patchInvoice(d.team_code, head.client_ref, head.kind, { response: r.raw });
    return false;
  }
  // KRA refused it for good. Its request was saved before an earlier send,
  // so it may already be signed (see unreleasedPatch): park it, keep the
  // number, and let the queue move on.
  await patchInvoice(d.team_code, head.client_ref, head.kind, unreleasedPatch(r));
  return true;
}

async function sale(team: string, b: any) {
  const d = await deviceFor(team);
  if (!d?.cmc_key || !d.active) return json({ ok: false, error: "eTIMS is not connected for this shop", retry: false }, 409);
  const kind = b.kind === "R" ? "R" : "S";
  const clientRef = String(b.clientRef ?? "").slice(0, 80);
  const s = b.sale ?? {};
  const lines = Array.isArray(s.lines) ? s.lines : [];
  if (!clientRef || lines.length === 0) return json({ ok: false, error: "nothing to send", retry: false }, 400);

  // Already signed? Hand the stamp back without touching KRA (idempotent).
  const done = (await rows(`etims_invoices?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}&kind=eq.${kind}&status=eq.signed&select=*`))[0];
  if (done) return json({ ok: true, stamp: stampOf(d, done) });

  let orgInvcNo = 0;
  if (kind === "R") {
    const org = (await rows(`etims_invoices?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(String(b.orgClientRef ?? ""))}&kind=eq.S&status=eq.signed&select=invc_no`))[0];
    if (!org) return json({ ok: false, error: "the original sale has no signed eTIMS invoice yet", retry: true }, 409);
    orgInvcNo = Number(org.invc_no);
  }
  const cashier = { id: String(s.cashierId ?? "pos").slice(0, 20), name: String(s.cashierName ?? "POS").slice(0, 60) };

  // Items first (outside the lease): a sale KRA can't accept yet never
  // holds a number.
  let items: Awaited<ReturnType<typeof ensureItems>>;
  try {
    items = await ensureItems(d, lines, cashier);
  } catch (e: any) {
    return json({ ok: false, error: e?.error ?? String(e), retry: !!e?.retry }, e?.retry ? 503 : 422);
  }

  const out = await withLease(team, async () => {
    if (!(await drainHead(d, clientRef))) {
      return { status: 503, body: { ok: false, error: "KRA unreachable: an earlier invoice is waiting, sending in order", retry: true } };
    }
    const res = await rpc<any>("etims_reserve_invoice", { p_team: team, p_client_ref: clientRef, p_kind: kind, p_org_invc_no: orgInvcNo });
    if (!res?.ok) return { status: 503, body: { ok: false, error: res?.error ?? "could not number the invoice", retry: true } };
    if (res.status === "signed") return { status: 200, body: { ok: true, stamp: stampOf(d, res) } };
    if (res.status === "rejected") {
      // Parked after a refused re-send (see unreleasedPatch): never send
      // the same number again; the owner reconciles it with KRA.
      return { status: 409, body: { ok: false, error: `invoice ${res.invc_no} needs reconciling with KRA (it may already be signed)`, retry: false } };
    }
    // A request saved by an earlier run was (or may have been) sent: re-send
    // exactly that request, never a rebuilt one, and never release its number.
    const prior = res.existing
      ? (await rows(`etims_invoices?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}&kind=eq.${kind}&select=request`))[0]
      : null;
    if (prior?.request) {
      const r = await kra(d.env, "/saveTrnsSalesOsdc", prior.request, d);
      if (r.ok && r.data) {
        const patch = signedPatch(r);
        if (!(await patchInvoice(team, clientRef, kind, patch))) {
          return { status: 503, body: { ok: false, error: "signed by KRA but not saved, retrying", retry: true } };
        }
        return { status: 200, body: { ok: true, stamp: stampOf(d, { invc_no: res.invc_no, ...patch }) } };
      }
      if (r.retry) {
        await patchInvoice(team, clientRef, kind, { response: r.raw });
        return { status: 503, body: { ok: false, error: `KRA: ${r.msg || r.code}`, code: r.code, retry: true } };
      }
      await patchInvoice(team, clientRef, kind, unreleasedPatch(r));
      return { status: 409, body: { ok: false, error: `invoice ${res.invc_no} needs reconciling with KRA (it may already be signed)`, code: r.code, retry: false } };
    }
    const confirmedAt = /^\d{14}$/.test(String(s.confirmedAt ?? "")) ? String(s.confirmedAt) : kenyaStamp(new Date());
    let payload;
    try {
      payload = buildSale({
        kind, invcNo: Number(res.invc_no), orgInvcNo, tin: d.tin, bhfId: d.bhf_id,
        traderInvoiceNo: String(s.traderInvoiceNo ?? clientRef), confirmedAt,
        customerPin: s.customerPin, customerName: s.customerName, customerPhone: s.customerPhone,
        payment: String(s.payment ?? "cash"), discountCents: Math.max(0, Math.round(Number(s.discountCents ?? 0))),
        cashierId: cashier.id, cashierName: cashier.name, tradeName: d.trade_nm, refundReason: s.refundReason,
        lines: lines.map((l: any) => {
          const it = items[String(l.itemKey)];
          return {
            itemCd: it.itemCd, itemClsCd: it.clsCd, name: String(l.name ?? "Item"), barcode: l.barcode,
            qtyUnitCd: it.qtyUnitCd, qtyMilli: Math.max(1, Math.round(Number(l.qtyMilli ?? 0))),
            lineTotalCents: Math.max(0, Math.round(Number(l.lineTotalCents ?? 0))), taxTy: it.taxTy,
            discountCents: l.discountCents === undefined ? undefined : Math.max(0, Math.round(Number(l.discountCents))),
            taxCents: l.taxCents === undefined ? undefined : Math.round(Number(l.taxCents)),
          };
        }),
      });
    } catch (e) {
      await rpc("etims_release_invoice", { p_team: team, p_client_ref: clientRef, p_kind: kind });
      return { status: 400, body: { ok: false, error: String(e), retry: false } };
    }
    // Saved BEFORE sending: if this run dies mid-call, the next send
    // re-sends exactly this invoice first (same number, same content).
    if (!(await patchInvoice(team, clientRef, kind, { request: payload, status: "pending" }))) {
      // Not saved means not sent: hand the (newest) number back.
      await rpc("etims_release_invoice", { p_team: team, p_client_ref: clientRef, p_kind: kind });
      return { status: 503, body: { ok: false, error: "could not save the invoice before sending, retrying", retry: true } };
    }
    const r = await kra(d.env, "/saveTrnsSalesOsdc", payload, d);
    if (r.ok && r.data) {
      const patch = signedPatch(r);
      if (!(await patchInvoice(team, clientRef, kind, patch))) {
        // KRA signed it but the cloud row still says pending: fail so the
        // till retries; the re-send path above reconciles it.
        return { status: 503, body: { ok: false, error: "signed by KRA but not saved, retrying", retry: true } };
      }
      return { status: 200, body: { ok: true, stamp: stampOf(d, { invc_no: res.invc_no, ...patch }) } };
    }
    if (r.retry) {
      await patchInvoice(team, clientRef, kind, { response: r.raw });
      return { status: 503, body: { ok: false, error: `KRA: ${r.msg || r.code}`, code: r.code, retry: true } };
    }
    if (r.duplicate) {
      // KRA says it already has this number but sent no signature back:
      // the number is spent at KRA, so it is never handed to another sale.
      await patchInvoice(team, clientRef, kind, {
        status: "rejected", response: { ...(r.raw ?? {}), reconcile: "KRA already has this invoice number (994): fetch its signature from KRA, number not reused" },
      });
      return { status: 409, body: { ok: false, error: `invoice ${res.invc_no} is already at KRA and needs reconciling`, code: r.code, retry: false } };
    }
    await patchInvoice(team, clientRef, kind, { status: "rejected", response: r.raw });
    await rpc("etims_release_invoice", { p_team: team, p_client_ref: clientRef, p_kind: kind });
    return { status: 422, body: { ok: false, error: `KRA: ${r.msg || r.code}`, code: r.code, retry: false } };
  });
  if (!out) return json({ ok: false, error: "another till is sending to KRA, retrying", retry: true }, 503);
  return json(out.body, out.status);
}

// ---- stock (stored and released) --------------------------------------------
// One stock movement from the till's ledger → /insertStockIO, then the
// item's remaining quantity → /saveStockMaster. Idempotent per clientRef;
// sarNo gapless per store under the same lease as invoices.
const SAR_TYPES = new Set(["01", "02", "03", "04", "05", "06", "11", "12", "13", "14", "15", "16"]);

async function stock(team: string, b: any) {
  const d = await deviceFor(team);
  if (!d?.cmc_key || !d.active) return json({ ok: false, error: "eTIMS is not connected for this shop", retry: false }, 409);
  const clientRef = String(b.clientRef ?? "").slice(0, 80);
  const sarTy = String(b.sarTyCd ?? "");
  const l = b.line ?? {};
  if (!clientRef || !SAR_TYPES.has(sarTy) || !l.itemKey) return json({ ok: false, error: "bad stock movement", retry: false }, 400);
  const have = (await rows(`etims_stock?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}&select=status`))[0];
  if (have?.status === "done") return json({ ok: true, status: "done" });
  const cashier = { id: String(b.userId ?? "pos").slice(0, 20), name: String(b.userName ?? "POS").slice(0, 60) };
  let items: Awaited<ReturnType<typeof ensureItems>>;
  try {
    items = await ensureItems(d, [l], cashier);
  } catch (e: any) {
    return json({ ok: false, error: e?.error ?? String(e), retry: !!e?.retry }, e?.retry ? 503 : 422);
  }
  const it = items[String(l.itemKey)];
  const out = await withLease(team, async () => {
    const res = await rpc<any>("etims_reserve_sar", { p_team: team, p_client_ref: clientRef, p_sar_ty: sarTy });
    if (!res?.ok) return { status: 503, body: { ok: false, error: res?.error ?? "could not number the movement", retry: true } };
    const qty = Math.round(Math.abs(Number(l.qtyMilli ?? 0)) / 10) / 100; // KRA: 2 decimals
    const prc = Math.max(0, Math.round(Number(l.unitPriceCents ?? 0))) / 100;
    const amt = Math.round(qty * prc * 100);
    const rate = it.taxTy === "B" ? 16 : it.taxTy === "E" ? 8 : 0;
    const tax = rate > 0 ? Math.floor((2 * amt * rate + 100 + rate) / (2 * (100 + rate))) : 0;
    const patch = (p: Record<string, unknown>) => db(`etims_stock?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...p, item_cd: it.itemCd, updated_at: new Date().toISOString() }),
    });
    if (res.status === "pending") {
      const ocrn = /^\d{8}/.test(String(b.occurredAt ?? "")) ? String(b.occurredAt).slice(0, 8) : kenyaStamp(new Date()).slice(0, 8);
      const io = {
        tin: d.tin, bhfId: d.bhf_id, sarNo: Number(res.sar_no), orgSarNo: 0, regTyCd: "M",
        custTin: null, custNm: null, custBhfId: null, sarTyCd: sarTy, ocrnDt: ocrn, totItemCnt: 1,
        totTaxblAmt: amt / 100, totTaxAmt: tax / 100, totAmt: amt / 100,
        remark: String(b.remark ?? "").slice(0, 400) || null,
        regrId: cashier.id, regrNm: cashier.name, modrId: cashier.id, modrNm: cashier.name,
        itemList: [{
          itemSeq: 1, itemCd: it.itemCd, itemClsCd: it.clsCd, itemNm: String(l.name ?? "Item").slice(0, 200),
          bcd: l.barcode ? String(l.barcode).slice(0, 20) : null, pkgUnitCd: "NT", pkg: qty, qtyUnitCd: it.qtyUnitCd, qty,
          itemExprDt: /^\d{8}$/.test(String(l.expiry ?? "")) ? String(l.expiry) : null,
          prc, splyAmt: amt / 100, totDcAmt: 0, taxblAmt: amt / 100, taxTyCd: it.taxTy, taxAmt: tax / 100, totAmt: amt / 100,
        }],
      };
      await patch({ request: io });
      const r = await kra(d.env, "/insertStockIO", io, d);
      if (!r.ok) {
        if (r.retry) {
          await patch({ response: r.raw });
          return { status: 503, body: { ok: false, error: `KRA: ${r.msg || r.code}`, retry: true } };
        }
        await patch({ status: "rejected", response: r.raw });
        await rpc("etims_release_sar", { p_team: team, p_client_ref: clientRef });
        return { status: 422, body: { ok: false, error: `KRA: ${r.msg || r.code}`, retry: false } };
      }
      await patch({ status: "io_done", response: r.raw });
    }
    const rsd = Math.round(Math.max(0, Number(b.remainQtyMilli ?? 0)) / 10) / 100;
    const m = await kra(d.env, "/saveStockMaster", {
      tin: d.tin, bhfId: d.bhf_id, itemCd: it.itemCd, rsdQty: rsd,
      regrId: cashier.id, regrNm: cashier.name, modrId: cashier.id, modrNm: cashier.name,
    }, d);
    if (!m.ok) return { status: m.retry ? 503 : 422, body: { ok: false, error: `KRA stock level: ${m.msg || m.code}`, retry: true } };
    await patch({ status: "done" });
    return { status: 200, body: { ok: true, status: "done", sarNo: Number(res.sar_no) } };
  });
  if (!out) return json({ ok: false, error: "another till is sending to KRA, retrying", retry: true }, 503);
  return json(out.body, out.status);
}

// ---- supplier purchases, imports and notices (v1.15) ------------------------
// Lookups pass KRA's lists straight back to the till, which keeps its own
// copy and cursor. Decisions go to KRA once per supplier invoice / import
// line; a purchase number is reserved per supplier invoice (gapless,
// reused on retry) like sales invoices.

async function connected(team: string) {
  const d = await deviceFor(team);
  return d?.cmc_key && d.active ? d : null;
}

async function lookup(team: string, path: string, listKey: string, b: any) {
  const d = await connected(team);
  if (!d) return json({ ok: false, error: "eTIMS is not connected for this shop", retry: false }, 409);
  const r = await kra(d.env, path, { tin: d.tin, bhfId: d.bhf_id, lastReqDt: lastReqDtOf(b.lastReqDt) }, d);
  if (!r.ok) return json({ ok: false, error: `KRA: ${r.msg || r.code}`, retry: r.retry }, r.retry ? 503 : 422);
  const list = Array.isArray(r.data?.[listKey]) ? r.data[listKey] : [];
  return json({ ok: true, list: list.slice(0, 500), more: list.length > 500, asOf: kenyaStamp(new Date()) });
}

async function purchaseSave(team: string, b: any) {
  const d = await connected(team);
  if (!d) return json({ ok: false, error: "eTIMS is not connected for this shop", retry: false }, 409);
  const clientRef = String(b.clientRef ?? "").slice(0, 120);
  const decision = b.decision === "reject" ? "reject" : b.decision === "accept" ? "accept" : "";
  const pur = b.purchase ?? {};
  const lines = Array.isArray(b.lines) ? b.lines : [];
  if (!clientRef || !decision || lines.length === 0) return json({ ok: false, error: "nothing to send", retry: false }, 400);
  const done = (await rows(`etims_purchases?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}&status=eq.done&select=pchs_no`))[0];
  if (done) return json({ ok: true, pchsNo: Number(done.pchs_no), already: true });
  const user = { id: String(b.userId ?? "pos").slice(0, 20), name: String(b.userName ?? "POS").slice(0, 60) };
  let items: Awaited<ReturnType<typeof ensureItems>>;
  try {
    items = await ensureItems(d, lines.map((l: any) => l.product ?? {}), user);
  } catch (e: any) {
    return json({ ok: false, error: e?.error ?? String(e), retry: !!e?.retry }, e?.retry ? 503 : 422);
  }
  const out = await withLease(team, async () => {
    const res = await rpc<any>("etims_reserve_purchase", { p_team: team, p_client_ref: clientRef });
    if (!res?.ok) return { status: 503, body: { ok: false, error: res?.error ?? "could not number the purchase (run the v1.15 cloud SQL)", retry: true } };
    if (res.status === "done") return { status: 200, body: { ok: true, pchsNo: Number(res.pchs_no), already: true } };
    const patch = (p: Record<string, unknown>) => db(`etims_purchases?team_code=eq.${encodeURIComponent(team)}&client_ref=eq.${encodeURIComponent(clientRef)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...p, updated_at: new Date().toISOString() }),
    });
    let payload;
    try {
      payload = buildPurchase({
        pchsNo: Number(res.pchs_no), tin: d.tin, bhfId: d.bhf_id, decision,
        supplierTin: pur.spplrTin, supplierBhfId: pur.spplrBhfId, supplierName: pur.spplrNm,
        supplierInvcNo: pur.spplrInvcNo === undefined || pur.spplrInvcNo === null ? null : Number(pur.spplrInvcNo),
        pmtTyCd: pur.pmtTyCd, confirmedAt: kenyaStamp(new Date()),
        purchaseDate: /^\d{8}$/.test(String(pur.salesDt ?? "")) ? String(pur.salesDt) : kenyaStamp(new Date()).slice(0, 8),
        remark: b.remark, userId: user.id, userName: user.name,
        lines: lines.map((l: any) => {
          const it = items[String(l.product?.itemKey ?? "")];
          const s = l.supplier ?? {};
          return {
            itemCd: it?.itemCd ?? "", itemClsCd: it?.clsCd ?? "", name: String(l.product?.name ?? s.itemNm ?? "Item"),
            barcode: l.product?.barcode, qtyUnitCd: it?.qtyUnitCd ?? "U",
            supplierItemCd: s.itemCd, supplierItemClsCd: s.itemClsCd, supplierItemNm: s.itemNm,
            pkgUnitCd: s.pkgUnitCd, pkg: s.pkg, qty: Number(s.qty ?? 0), prc: Number(s.prc ?? 0),
            splyAmt: Number(s.splyAmt ?? 0), dcRt: Number(s.dcRt ?? 0), dcAmt: Number(s.dcAmt ?? 0),
            taxTy: (TAX.includes(s.taxTyCd) ? s.taxTyCd : it?.taxTy ?? "B") as TaxType,
            taxblAmt: Number(s.taxblAmt ?? 0), taxAmt: Number(s.taxAmt ?? 0), totAmt: Number(s.totAmt ?? 0),
            expiry: s.itemExprDt,
          };
        }),
      });
    } catch (e) {
      await rpc("etims_release_purchase", { p_team: team, p_client_ref: clientRef });
      return { status: 400, body: { ok: false, error: String((e as Error)?.message ?? e), retry: false } };
    }
    await patch({ request: payload });
    const r = await kra(d.env, "/insertTrnsPurchase", payload, d);
    if (r.ok || r.duplicate) {
      await patch({ status: "done", response: r.raw });
      return { status: 200, body: { ok: true, pchsNo: Number(res.pchs_no) } };
    }
    if (r.retry) {
      await patch({ response: r.raw });
      return { status: 503, body: { ok: false, error: `KRA: ${r.msg || r.code}`, retry: true } };
    }
    await patch({ status: "rejected", response: r.raw });
    await rpc("etims_release_purchase", { p_team: team, p_client_ref: clientRef });
    return { status: 422, body: { ok: false, error: `KRA: ${r.msg || r.code}`, code: r.code, retry: false } };
  });
  if (!out) return json({ ok: false, error: "another till is sending to KRA, retrying", retry: true }, 503);
  return json(out.body, out.status);
}

async function importUpdate(team: string, b: any) {
  const d = await connected(team);
  if (!d) return json({ ok: false, error: "eTIMS is not connected for this shop", retry: false }, 409);
  const decision = b.decision === "reject" ? "reject" : b.decision === "accept" ? "accept" : "";
  const it = b.item ?? {};
  if (!decision) return json({ ok: false, error: "accept or reject", retry: false }, 400);
  const user = { id: String(b.userId ?? "pos").slice(0, 20), name: String(b.userName ?? "POS").slice(0, 60) };
  let mapped = { itemCd: "", clsCd: "" };
  if (b.product?.itemKey) {
    try {
      const items = await ensureItems(d, [b.product], user);
      const m = items[String(b.product.itemKey)];
      mapped = { itemCd: m.itemCd, clsCd: m.clsCd };
    } catch (e: any) {
      return json({ ok: false, error: e?.error ?? String(e), retry: !!e?.retry }, e?.retry ? 503 : 422);
    }
  }
  let payload;
  try {
    payload = buildImportUpdate({
      tin: d.tin, bhfId: d.bhf_id, taskCd: String(it.taskCd ?? ""), dclDe: String(it.dclDe ?? ""),
      itemSeq: Number(it.itemSeq ?? 0), hsCd: String(it.hsCd ?? ""), itemClsCd: mapped.clsCd, itemCd: mapped.itemCd,
      decision, userId: user.id, userName: user.name, remark: b.remark,
    });
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message ?? e), retry: false }, 400);
  }
  const r = await kra(d.env, "/updateImportItem", payload, d);
  if (!r.ok) return json({ ok: false, error: `KRA: ${r.msg || r.code}`, retry: r.retry }, r.retry ? 503 : 422);
  return json({ ok: true });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  let b: any;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const team = await deviceTeam(String(b.p_device_id ?? ""), String(b.p_secret_hash ?? ""));
  if (!team) return json({ ok: false, error: "device not recognized" }, 401);
  switch (String(b.action ?? "")) {
    case "connect": return await connect(team, b);
    case "status": return json({ ok: true, device: publicDevice(await deviceFor(team)) });
    case "classes": return await classes(team, b);
    case "defaults": return await setDefaults(team, b);
    case "sale": return await sale(team, b);
    case "stock": return await stock(team, b);
    case "purchases": return await lookup(team, "/selectTrnsPurchaseSalesList", "saleList", b);
    case "purchase_save": return await purchaseSave(team, b);
    case "imports": return await lookup(team, "/selectImportItemList", "itemList", b);
    case "import_update": return await importUpdate(team, b);
    case "notices": return await lookup(team, "/selectNoticeList", "noticeList", b);
    default: return json({ ok: false, error: "unknown action" }, 400);
  }
});
