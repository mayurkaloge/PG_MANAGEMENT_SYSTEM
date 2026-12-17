"""Run PG Manager on this PC for testing: http://localhost:8090

Serves the project folder as it is on disk (reload the page to see a change),
with the real Supabase settings taken from a config.js kept OUTSIDE the repo
(default: C:/Users/Admin/pg-netlify/config.js), so the key never lands in git.
The service worker is switched off here, so the browser never shows a stale
copy while testing.

Usage:  python scripts/serve_local.py [port] [path-to-config.js]
"""
import http.server, os, sys, webbrowser, threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8090
CONFIG = sys.argv[2] if len(sys.argv) > 2 else r"C:/Users/Admin/pg-netlify/config.js"


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/sw.js":  # no offline cache while testing
            self.send_error(404, "service worker disabled for local testing")
            return
        if path == "/config.js":
            try:
                body = open(CONFIG, "rb").read()
            except OSError:
                self.send_error(500, "config.js not found at " + CONFIG)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, fmt, *args):
        pass  # keep the window quiet


if __name__ == "__main__":
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = "http://localhost:%d/" % PORT
    print("PG Manager is running at " + url)
    print("Leave this window open while testing. Close it to stop.")
    threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    srv.serve_forever()
