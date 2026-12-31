"""100 products with stock from a spreadsheet, on the updated till."""
import json, time, urllib.request
def run(base, tok):
    rows = "sku,barcode,name,category,price,cost,stock,track_stock,active\n" + "".join(f"IMP-{i:03},,Import item {i},Dry goods,100,60,{10+i},true,true\n" for i in range(100))
    b = ("--XX\r\nContent-Disposition: form-data; name=\"file\"; filename=\"p.csv\"\r\nContent-Type: text/csv\r\n\r\n" + rows + "\r\n--XX--\r\n").encode()
    r = urllib.request.Request(base + "/api/v1/products/import", method="POST", data=b, headers={"Authorization": "Bearer " + tok, "Content-Type": "multipart/form-data; boundary=XX"})
    t = time.time()
    with urllib.request.urlopen(r, timeout=120) as x: out = json.loads(x.read())["data"]
    took = time.time() - t
    assert out["created"] == 100 and took < 20, (out, took)
    print("   imported 100 products in %.1f s" % took)
