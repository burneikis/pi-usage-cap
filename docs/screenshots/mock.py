"""Fake Anthropic Messages API for the screenshot demos.

usage: mock.py PORT STATE_JSON

Each request bumps the 5h/7d utilization in STATE_JSON (u5 += step5, u7 += step7),
replies with the next entry of state["script"] ({"text": ..., "bash": ...}) and
sends anthropic-ratelimit-unified-* headers like a subscription response.
"""
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
PORT, STATE = int(sys.argv[1]), sys.argv[2]
def state():
    try: return json.load(open(STATE))
    except Exception: return {}
class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        st = state()
        # bump utilization per request
        st["n"] = st.get("n", 0) + 1
        st["u5"] = min(100, st.get("u5", 40) + st.get("step5", 2))
        st["u7"] = min(100, st.get("u7", 20) + st.get("step7", 0.5))
        json.dump(st, open(STATE, "w"))
        script = st.get("script", [])
        step = st.get("turn", 0)
        reply = script[step % len(script)] if script else {"text": "ok"}
        st["turn"] = step + 1
        json.dump(st, open(STATE, "w"))
        now = int(time.time())
        r5 = st.setdefault("reset5", now + 2*3600 + 13*60)
        r7 = st.setdefault("reset7", now + 3*86400)
        json.dump(st, open(STATE, "w"))
        self.send_response(200)
        for k, v in {
            "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "close",
            "anthropic-ratelimit-unified-5h-utilization": f"{st['u5']/100:.2f}",
            "anthropic-ratelimit-unified-5h-reset": str(r5),
            "anthropic-ratelimit-unified-7d-utilization": f"{st['u7']/100:.2f}",
            "anthropic-ratelimit-unified-7d-reset": str(r7),
        }.items(): self.send_header(k, v)
        self.end_headers()
        def ev(name, data):
            self.wfile.write(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode()); self.wfile.flush()
        usage = {"input_tokens": st.get("in", 3000), "output_tokens": 0, "cache_read_input_tokens": st.get("cache", 40000), "cache_creation_input_tokens": st.get("cw", 2000)}
        ev("message_start", {"type": "message_start", "message": {"id": f"msg_{st['n']}", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "usage": usage}})
        i = 0
        if reply.get("text"):
            ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}})
            for chunk in reply["text"].split(" "):
                ev("content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": chunk + " "}})
                time.sleep(0.01)
            ev("content_block_stop", {"type": "content_block_stop", "index": i}); i += 1
        stop = "end_turn"
        if reply.get("bash"):
            ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "tool_use", "id": f"toolu_{st['n']}", "name": "bash", "input": {}}})
            ev("content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"command": reply["bash"]})}})
            ev("content_block_stop", {"type": "content_block_stop", "index": i}); stop = "tool_use"
        ev("message_delta", {"type": "message_delta", "delta": {"stop_reason": stop}, "usage": {"output_tokens": st.get("out", 1500)}})
        ev("message_stop", {"type": "message_stop"})
        self.close_connection = True
ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
