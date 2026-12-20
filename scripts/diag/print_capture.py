"""Fake network receipt printer for diagnosis runs.

Listens on 127.0.0.1:9100 (the usual raw-print port) and saves every
connection's bytes to OUT/job-NNNN.bin. Used only by .github/workflows/diag.yml.
"""
import os, socket, sys, threading

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
n = 0
lock = threading.Lock()

def handle(conn):
    global n
    with lock:
        n += 1
        k = n
    chunks = []
    conn.settimeout(10)
    try:
        while True:
            b = conn.recv(65536)
            if not b:
                break
            chunks.append(b)
    except Exception:
        pass
    finally:
        conn.close()
    with open(os.path.join(out, f"job-{k:04d}.bin"), "wb") as f:
        f.write(b"".join(chunks))

s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 9100))
s.listen(16)
while True:
    c, _ = s.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()
