# Add-ons: webhooks and the owner assistant (v1.15.0)

Settings → Add-ons. Owners only (the *settings.manage* permission).

## Webhooks

LedgerPOS can tell another system when something happens at the till.
Add a URL (https, or plain http only for an add-on on the shop's own
network) and pick events:

| Event | Sent when |
|---|---|
| `sale.completed` | a sale is paid |
| `sale.voided` | a sale is voided |
| `sale.refunded` | a return is made |
| `stock.low` | a product falls to the low-stock level |

Each delivery is a JSON POST with these headers:

- `LedgerPOS-Event`: the event name
- `LedgerPOS-Delivery`: a delivery id (the same on every retry)
- `LedgerPOS-Signature`: `t=<unix time>,v1=<hex HMAC-SHA256>`, computed
  over `"<t>." + body` with the webhook's secret (`whsec_…`, shown once
  when the webhook is made)

Check the signature and reject stamps more than five minutes old. A
delivery that doesn't get a 2xx answer is retried with growing gaps (30
seconds, doubling, up to 6 hours) for 10 attempts, then marked failed.
The Add-ons tab shows recent deliveries and can send a test.

## Owner assistant (MCP)

An owner can make an assistant key (`lpk_…`, shown once) and give it to
an AI assistant that speaks MCP. The endpoint is `POST /api/mcp` on the
till's address, with `Authorization: Bearer lpk_…`.

The key can only read. Tools:

- `low_stock`: products at or below their low-stock level
- `find_product`: search products by name, SKU or barcode
- `search_sales`: recent sales, filtered by date, customer or method
- `get_sale`: one sale with its lines and payments
- `sales_summary`: totals by day range and payment method

Revoke a key in Settings → Add-ons at any time; it stops working at once.
