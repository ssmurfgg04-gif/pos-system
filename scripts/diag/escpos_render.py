"""Turn captured ESC/POS jobs into readable text and a picture of the paper.

For each job-NNNN.bin: job-NNNN.txt (text with [markers] for commands) and
job-NNNN.png (approximate thermal print: 576 dots for 48 cols, 384 for 32).
Also writes index.jsonl with the receipt number, width and odd commands seen.
"""
import json, os, re, sys
from PIL import Image, ImageDraw, ImageFont

src = sys.argv[1]
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONTB = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"

def parse(b):
    i, ops, text = 0, [], bytearray()
    def flush():
        if text:
            ops.append(("text", bytes(text)))
            text.clear()
    while i < len(b):
        c = b[i]
        if c == 0x1B and i + 1 < len(b):
            flush(); k = b[i + 1]
            if k == ord('@'): ops.append(("init",)); i += 2
            elif k in (ord('E'), ord('-'), ord('V'), ord('{'), ord('a'), ord('t'), ord('2'), ord('3'), ord('d'), ord('M'), ord('!'), ord('G')):
                ops.append(("esc", chr(k), b[i + 2] if i + 2 < len(b) else 0)); i += 3
                if k == ord('2'): i -= 1
            elif k == ord('p'): ops.append(("kick",)); i += 5
            else: ops.append(("esc?", k)); i += 2
        elif c == 0x1D and i + 1 < len(b):
            flush(); k = b[i + 1]
            if k == ord('!'): ops.append(("size", b[i + 2])); i += 3
            elif k == ord('B'): ops.append(("rev", b[i + 2])); i += 3
            elif k == ord('v') and b[i + 2] == 48:
                xL, xH, yL, yH = b[i + 4], b[i + 5], b[i + 6], b[i + 7]
                wbytes = xL + 256 * xH; h = yL + 256 * yH
                data = b[i + 8:i + 8 + wbytes * h]
                ops.append(("img", wbytes, h, data)); i += 8 + wbytes * h
            elif k == ord('('):
                pL, pH = b[i + 3], b[i + 4]
                ln = pL + 256 * pH
                ops.append(("gs(", chr(b[i + 2]), b[i + 5:i + 5 + ln])); i += 5 + ln
            elif k == ord('V'):
                ops.append(("cut",)); i += 4 if b[i + 2] in (65, 66) else 3
            else: ops.append(("gs?", k)); i += 2
        elif c == 0x10 and i + 1 < len(b) and b[i + 1] == 0x14:
            flush(); ops.append(("kick",)); i += 5
        else:
            text.append(c); i += 1
    flush()
    return ops

def render(ops, cols):
    dots = 576 if cols >= 40 else 384
    cw = dots // cols  # 12 dots per char
    font = ImageFont.truetype(FONT, 20); fontb = ImageFont.truetype(FONTB, 20)
    lines = []  # (kind, payload, justify, bold, wmul, hmul)
    just, bold, size = 0, False, 0
    cur = []
    odd = set(); qr_native = 0; nonascii = []; sizes = set()
    def endline():
        lines.append(("text", list(cur), just))
        cur.clear()
    for op in ops:
        if op[0] == "text":
            for ch in op[1]:
                if ch == 10:
                    endline()
                else:
                    if ch >= 0x80: nonascii.append(ch)
                    cur.append((ch, bold, size))
        elif op[0] == "esc":
            if op[1] == 'a': just = op[2] & 0x0F if op[2] < 48 else op[2] - 48
            elif op[1] == 'E': bold = bool(op[2] & 1)
        elif op[0] == "size":
            size = op[1]; sizes.add(op[1])
        elif op[0] == "img":
            if cur: endline()
            lines.append(("img", op, just))
        elif op[0] == "gs(":
            qr_native += 1
            if op[1] == 'k' and len(op[2]) > 3 and op[2][1] == 80:
                lines.append(("qrn", op[2][3:].decode('latin-1'), just))
        elif op[0] in ("esc?", "gs?"):
            odd.add(str(op))
    if cur: endline()
    # draw
    H = 40
    for l in lines:
        if l[0] == "text": H += 30
        elif l[0] == "img": H += l[1][2] + 4
        elif l[0] == "qrn": H += 220
    im = Image.new("L", (dots + 40, H + 40), 255)
    d = ImageDraw.Draw(im)
    y = 20
    txt = []
    for l in lines:
        if l[0] == "text":
            chars = l[1]
            s = bytes(c for c, _, _ in chars).decode('latin-1')
            txt.append(s)
            wpx = len(chars) * cw
            x0 = 20 + (0 if l[2] == 0 else (dots - wpx) // 2 if l[2] == 1 else dots - wpx)
            x = x0
            for c, b, sz in chars:
                ch = bytes([c]).decode('cp437')
                d.text((x, y), ch, fill=0, font=fontb if b else font)
                x += cw
            y += 30
        elif l[0] == "img":
            _, wb, h, data = l[1]
            w = wb * 8
            img = Image.new("L", (w, h), 255)
            px = img.load()
            for yy in range(h):
                for xb in range(wb):
                    v = data[yy * wb + xb] if yy * wb + xb < len(data) else 0
                    for bit in range(8):
                        if v & (0x80 >> bit): px[xb * 8 + bit, yy] = 0
            x0 = 20 + (0 if l[2] == 0 else (dots - w) // 2 if l[2] == 1 else dots - w)
            im.paste(img, (x0, y)); y += h + 4
            txt.append(f"[picture {w}x{h} dots]")
        elif l[0] == "qrn":
            d.rectangle((20 + dots // 2 - 100, y, 20 + dots // 2 + 100, y + 200), outline=0)
            d.text((20 + dots // 2 - 90, y + 90), "printer's own QR", fill=0, font=font)
            y += 220; txt.append("[printer's own QR: " + l[1][:60] + "]")
    d.rectangle((19, 0, 20 + dots, im.height - 1), outline=180)
    return im, "\n".join(txt), {"odd": sorted(odd), "qr_native": qr_native, "nonascii": sorted(set(nonascii)), "sizes": sorted(sizes), "dots": dots}

def guess_cols(ops):
    # widest dashed rule tells the width
    for op in ops:
        if op[0] == "text":
            m = re.search(rb"-{30,}", op[1])
            if m: return 32 if len(m.group(0)) <= 32 else 48
    return 48

idx = open(os.path.join(src, "index.jsonl"), "w")
for f in sorted(os.listdir(src)):
    if not f.endswith(".bin"): continue
    b = open(os.path.join(src, f), "rb").read()
    ops = parse(b)
    cols = guess_cols(ops)
    im, txt, meta = render(ops, cols)
    base = f[:-4]
    im.save(os.path.join(src, base + ".png"))
    open(os.path.join(src, base + ".txt"), "w").write(txt)
    m = re.search(r"Receipt:\s+(\S+)", txt)
    meta.update({"job": base, "cols": cols, "receipt": m.group(1) if m else ("TEST" if "TEST" in txt else ""), "bytes": len(b), "kick": any(o[0] == "kick" for o in ops)})
    idx.write(json.dumps(meta) + "\n")
idx.close()
