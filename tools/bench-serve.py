#!/usr/bin/env python3
# Copyright (c) 2026 Brad Root
# SPDX-License-Identifier: MPL-2.0
"""Serve a built benchmark page and collect what it reports.

    python3 tools/bench-serve.py <dir> <port> <results.jsonl>

Static files from <dir>; each POST to /report is appended to the results
file as one line of JSON. Binds 127.0.0.1 only.
"""
import functools
import http.server
import sys


def main() -> None:
    root, port, results = sys.argv[1], int(sys.argv[2]), sys.argv[3]

    class Handler(http.server.SimpleHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            length = self.headers.get("Content-Length", "")
            if self.path != "/report" or not length.isdigit():
                self.send_response(404)
                self.end_headers()
                return
            body = self.rfile.read(int(length))
            with open(results, "ab") as f:
                f.write(body.replace(b"\n", b" ") + b"\n")
            self.send_response(204)
            self.end_headers()

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            # Lets a page sample its own stacks (the JS Self-Profiling API).
            self.send_header("Document-Policy", "js-profiling")
            super().end_headers()

        def log_message(self, *args):
            pass

    handler = functools.partial(Handler, directory=root)
    http.server.ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()


if __name__ == "__main__":
    main()
