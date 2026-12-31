"""Real Windows till: old official installer -> update through the live notice
-> 1.19.1 -> back to the old installer. SEED_DEMO=true keeps it from
registering with the live service; it only reads the public update notice."""
import json, os, subprocess, sys, time, urllib.request, urllib.error
old = sys.argv[1]; exe = sys.argv[2]
D = os.path.join(os.environ["APPDATA"], "LedgerPOS")
def base(): return "http://127.0.0.1:" + open(os.path.join(D, "app.port")).read().strip()
def req(m, p, tok=None, body=None):
    h = {"Content-Type": "application/json"}
    if tok: h["Authorization"] = "Bearer " + tok
    r = urllib.request.Request(base() + "/api/v1" + p, method=m, headers=h, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(r, timeout=300) as x: return x.status, json.loads(x.read() or b"{}")
    except urllib.error.HTTPError as e:
        b = e.read()
        try: return e.code, json.loads(b)
        except ValueError: return e.code, {"raw": b[:300].decode("utf8", "replace")}
def data(b): return b.get("data", b)
def wait(version, secs=150):
    end = time.time() + secs; seen = None
    while time.time() < end:
        try:
            seen = data(req("GET", "/system/desktop")[1]).get("version")
            if seen == version: return
        except Exception as e: seen = repr(e)[:120]
        time.sleep(2)
    log(); raise SystemExit(f"expected version {version}, saw {seen}")
def log():
    p = os.path.join(D, "logs")
    for f in sorted(os.listdir(p)) if os.path.isdir(p) else []:
        print("==", f); print(open(os.path.join(p, f), errors="replace").read()[-3000:])
def login(pw):
    st, b = req("POST", "/auth/login", body={"username": "admin", "password": pw}); assert st == 200, (st, b); return data(b)["token"]
def sell(tok, uid):
    ps = [x for x in data(req("GET", "/products", tok)[1]) if x["stockQtyMilli"] > 3000]
    st, b = req("POST", "/orders/checkout", tok, {"items": [{"productId": ps[0]["id"], "qtyMilli": 1000}], "paymentMethod": "cash", "clientUuid": uid})
    assert st == 201 and data(b)["status"] == "PAID", (st, b); return data(b)["id"], data(b)["totalCents"]
def has(tok, sales):
    for i, cents in sales:
        st, b = req("GET", f"/orders/{i}", tok); assert st == 200 and data(b)["totalCents"] == cents and data(b)["status"] == "PAID", (i, st, b)

print("1. install", old); subprocess.run([exe, "/S"], check=True, timeout=180); wait(old)
tok = login("admin123"); me = data(req("GET", "/me", tok)[1])["id"]
req("PUT", f"/users/{me}/password", tok, {"password": "upgrade-test-1"}); tok = login("upgrade-test-1")
sales = [sell(tok, "ut-1"), sell(tok, "ut-2")]; print("   sales on the old version:", sales)
print("2. ask for the update"); st, b = req("POST", "/system/update/refresh", tok, {}); s = data(req("GET", "/system/update", tok)[1])
print("  ", {k: s.get(k) for k in ("current", "latest", "url", "updateAvailable", "lastError")})
assert s["latest"] == "v1.19.1" and s["updateAvailable"] and "/public/downloads/v1.19.1/" in s["url"], s
st, b = req("POST", "/system/update/download", tok, {}); assert st == 200, (st, b); print("   downloaded and checked")
print("3. install it from inside the app"); st, b = req("POST", "/system/update/install", tok, {}); assert st == 200, (st, b)
wait("1.19.1", 240); tok = login("upgrade-test-1"); has(tok, sales); sales.append(sell(tok, "ut-3")); print("   1.19.1 running, old sales kept, new sale made")
r = data(req("GET", "/debt-reminders", tok)[1]); assert r["auto"] == "off", r["auto"]; print("   automatic reminders:", r["auto"])
import csv_import; csv_import.run(base(), tok)
print("4. go back with the old installer"); subprocess.run([exe, "/S"], check=True, timeout=180); wait(old, 240)
tok = login("upgrade-test-1"); has(tok, sales); sales.append(sell(tok, "ut-4")); print("   back on", old, "with all", len(sales), "sales")
