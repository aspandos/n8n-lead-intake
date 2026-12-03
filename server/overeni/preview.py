#!/usr/bin/env python3
# Serves the verify page locally the way nginx does on the server (DESIGN-RECEIPTS.md, section 17): the same paths
# (/overeni, /overeni.js, /overeni-core.js, /lang.js, /overeni/data/<allowlisted name>, plus / and /soukromi for the
# links, and the two error pages for a look), the
# same headers (read from server/nginx/*.conf, so the CSP and Trusted Types are the real ones) and 404 for everything
# else. Binds 127.0.0.1 only. Data from a real local seal (demo-seal.py --data ...) or a sample (--sample DIR):
#   python -X utf8 server/overeni/preview.py --data test/out/overeni/sample/data [--port 8099] [--www server/www]
# then open http://127.0.0.1:8099/overeni (crypto.subtle works there: 127.0.0.1 counts as a secure origin).
import argparse
import http.server
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.dirname(HERE)
DATA_NAME = re.compile(r"index\.json|day-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json(?:\.ots)?|receipts-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json",
                       re.ASCII)
HEADER = re.compile(r'^\s*add_header\s+(\S+)\s+(?:"([^"]*)"|(\S+))\s+always;', re.ASCII)


def read_headers(name):
    out = []
    with open(os.path.join(SERVER, "nginx", name), encoding="utf-8") as f:
        for line in f:
            m = HEADER.match(line)
            if m:
                out.append((m.group(1), m.group(2) if m.group(2) is not None else m.group(3)))
    return out


def make_handler(www, data):
    static = read_headers("static-headers.conf")
    page = read_headers("overeni-headers.conf")
    files = read_headers("overeni-data-headers.conf")
    routes = {
        "/": (os.path.join(www, "index.html"), "text/html", static),
        "/soukromi": (os.path.join(www, "soukromi.html"), "text/html", static),
        "/overeni": (os.path.join(www, "overeni.html"), "text/html", page),
        "/overeni.js": (os.path.join(www, "overeni.js"), "application/javascript", page),
        "/overeni-core.js": (os.path.join(www, "overeni-core.js"), "application/javascript", page),
        "/lang.js": (os.path.join(www, "lang.js"), "application/javascript", page),
        # Preview only: nginx serves these two only as error pages (internal), here they can be opened for a look.
        "/offline.html": (os.path.join(www, "offline.html"), "text/html", static),
        "/busy.html": (os.path.join(www, "busy.html"), "text/html", static),
    }

    class Handler(http.server.BaseHTTPRequestHandler):
        server_version = "preview"
        sys_version = ""

        def route(self):
            raw = self.path
            path, _, query = raw.partition("?")
            if path in ("/", "/soukromi", "/overeni", "/offline.html", "/busy.html"):
                return routes[path]
            if raw in ("/overeni.js", "/overeni-core.js", "/lang.js"):
                return routes[raw]
            # Like nginx's data location: an allowlisted name, and the raw request without a query or an escape.
            if re.fullmatch(r"/overeni/data/[a-z0-9.-]+", raw, re.ASCII):
                name = raw[len("/overeni/data/"):]
                if DATA_NAME.fullmatch(name):
                    kind = "application/json" if name.endswith(".json") else "application/octet-stream"
                    return os.path.join(data, name), kind, files
            return None

        def answer(self, body_wanted):
            found = self.route()
            if found is None or not os.path.isfile(found[0]):
                self.send_error(404)
                return
            path, kind, headers = found
            with open(path, "rb") as f:
                body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", kind + ("; charset=utf-8" if kind.startswith("text/") else ""))
            self.send_header("Content-Length", str(len(body)))
            for name, value in headers:
                self.send_header(name, value)
            self.end_headers()
            if body_wanted:
                self.wfile.write(body)

        def do_GET(self):
            self.answer(True)

        def do_HEAD(self):
            self.answer(False)

        def do_POST(self):
            self.send_error(403)

        def log_message(self, fmt, *args):
            sys.stderr.write("preview: %s\n" % (fmt % args))

    return Handler


def main(argv=None):
    p = argparse.ArgumentParser(description="Serve /overeni locally with the server's paths and headers.")
    p.add_argument("--data", required=True, help="the folder demo-seal published (for example a sample's data/)")
    p.add_argument("--www", default=os.path.join(SERVER, "www"), help="the pages (default server/www)")
    p.add_argument("--port", type=int, default=8099)
    args = p.parse_args(argv)
    handler = make_handler(os.path.abspath(args.www), os.path.abspath(args.data))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    print("preview: http://127.0.0.1:%d/overeni (data %s)" % (args.port, os.path.abspath(args.data)), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
