// Stand-in for retired edge functions (v1.18): paystack-init, paystack-charge,
// paystack-verify and paystack-webhook. LedgerPOS stopped using Paystack in
// v1.13; the old code still ran in the cloud and could not be downloaded or
// checked. Deploy this file under each old name so they answer "gone" and
// touch nothing. Folders starting with "_" are skipped by `supabase
// functions deploy`, so this is only ever deployed by name, on purpose.
Deno.serve(() =>
  new Response(JSON.stringify({ ok: false, error: "this payment service is no longer used by LedgerPOS" }), {
    status: 410,
    headers: { "Content-Type": "application/json" },
  })
);
