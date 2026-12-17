"""Convert `tmux capture-pane -e -p -N` output to an HTML terminal window.

usage: ansi2html.py IN.ansi OUT.html TITLE
"""
import sys, re, html
BG = "#1e1e2e"; FG = "#cdd6f4"
BASE = ["#45475a","#f38ba8","#a6e3a1","#f9e2af","#89b4fa","#f5c2e7","#94e2d5","#bac2de",
        "#585b70","#f38ba8","#a6e3a1","#f9e2af","#89b4fa","#f5c2e7","#94e2d5","#a6adc8"]
def c256(n):
    if n < 16: return BASE[n]
    if n < 232:
        n -= 16; v = [0,95,135,175,215,255]
        return "#%02x%02x%02x" % (v[n//36], v[(n//6)%6], v[n%6])
    g = 8 + (n-232)*10; return "#%02x%02x%02x" % (g,g,g)
def conv(text, title):
    st = {}
    out = []
    for line in text.rstrip("\n").split("\n"):
        parts = re.split(r"(\x1b\[[0-9;:]*m)", line)
        buf = []
        for p in parts:
            m = re.fullmatch(r"\x1b\[([0-9;:]*)m", p)
            if m:
                codes = [int(x) if x else 0 for x in re.split("[;:]", m.group(1))] or [0]
                i = 0
                while i < len(codes):
                    c = codes[i]
                    if c == 0: st = {}
                    elif c == 1: st["b"] = 1
                    elif c == 2: st["dim"] = 1
                    elif c == 3: st["i"] = 1
                    elif c == 4: st["u"] = 1
                    elif c == 7: st["rev"] = 1
                    elif c == 22: st.pop("b", None); st.pop("dim", None)
                    elif c == 23: st.pop("i", None)
                    elif c == 24: st.pop("u", None)
                    elif c == 27: st.pop("rev", None)
                    elif c in (38, 48):
                        k = "fg" if c == 38 else "bg"
                        if codes[i+1] == 2: st[k] = "#%02x%02x%02x" % tuple(codes[i+2:i+5]); i += 4
                        else: st[k] = c256(codes[i+2]); i += 2
                    elif c == 39: st.pop("fg", None)
                    elif c == 49: st.pop("bg", None)
                    elif 30 <= c <= 37: st["fg"] = BASE[c-30]
                    elif 90 <= c <= 97: st["fg"] = BASE[c-90+8]
                    elif 40 <= c <= 47: st["bg"] = BASE[c-40]
                    elif 100 <= c <= 107: st["bg"] = BASE[c-100+8]
                    i += 1
                continue
            if not p: continue
            # strip other escapes
            p = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", p)
            p = re.sub(r"\x1b[\[\(][0-9;?]*[A-Za-z]", "", p)
            fg, bg = st.get("fg"), st.get("bg")
            if st.get("rev"): fg, bg = (bg or BG), (fg or FG)
            css = []
            if fg: css.append(f"color:{fg}")
            if bg: css.append(f"background:{bg}")
            if st.get("b"): css.append("font-weight:bold")
            if st.get("dim"): css.append("opacity:.6")
            if st.get("i"): css.append("font-style:italic")
            if st.get("u"): css.append("text-decoration:underline")
            t = html.escape(p)
            buf.append(f'<span style="{";".join(css)}">{t}</span>' if css else t)
        out.append("".join(buf) or " ")
    body = "\n".join(out)
    return f"""<!doctype html><html><head><meta charset=utf-8><style>
body{{margin:0;background:#11111b;padding:28px;display:inline-block}}
.win{{background:{BG};border-radius:10px;box-shadow:0 10px 30px #0008;overflow:hidden;display:inline-block}}
.bar{{height:30px;background:#181825;display:flex;align-items:center;padding:0 12px;gap:8px;font:13px sans-serif;color:#7f849c}}
.dot{{width:12px;height:12px;border-radius:50%}}
pre{{margin:0;padding:14px 16px;font-family:'JetBrainsMonoNL Nerd Font Mono','JetBrains Mono',monospace;font-size:14px;line-height:1.35;color:{FG};white-space:pre}}
pre span{{display:inline-block;height:1.35em;vertical-align:top}}
.t{{flex:1;text-align:center;margin-right:52px}}
</style></head><body><div class=win><div class=bar><div class=dot style="background:#f38ba8"></div><div class=dot style="background:#f9e2af"></div><div class=dot style="background:#a6e3a1"></div><div class=t>{html.escape(title)}</div></div><pre>{body}</pre></div></body></html>"""
src, dst, title = sys.argv[1], sys.argv[2], sys.argv[3]
open(dst, "w").write(conv(open(src, encoding="utf-8", errors="replace").read(), title))
