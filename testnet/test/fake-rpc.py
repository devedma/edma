#!/usr/bin/env python3
"""A stand-in JSON-RPC for testnet/test/launch.sh (standard library only; loopback only).

    python3 fake-rpc.py <scenarios.json> <ports file>

scenarios.json: { "<name>": { "chainId": 7410, "code": {"0x…": "0x60…"}, "balance": {"0x…": "0x…"},
                              "call": {"0x<to>:0x<selector>": "0x…"} }, … }
Each scenario gets its own port on 127.0.0.1 (chosen by the system); "<name> <port>" lines are
written to the ports file once every port listens. Answers eth_chainId, eth_blockNumber,
eth_getCode, eth_getBalance and eth_call (by address and the first four bytes of the data)
from the scenario; anything unknown is 0x (no code, no answer) or 0x0 (no balance). It never
talks to a network and keeps no state. Stops when its parent goes away or on SIGTERM.
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def answer(scenario, method, params):
    if method == "eth_chainId":
        return hex(scenario["chainId"])
    if method == "eth_blockNumber":
        return "0x10"
    if method == "eth_getCode":
        return scenario.get("code", {}).get(params[0].lower(), "0x")
    if method == "eth_getBalance":
        return scenario.get("balance", {}).get(params[0].lower(), "0x0")
    if method == "eth_call":
        key = "%s:%s" % (params[0]["to"].lower(), params[0].get("data", "0x")[:10].lower())
        return scenario.get("call", {}).get(key, "0x")
    return None


def handler_for(scenario):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))))
            result = answer(scenario, request.get("method"), request.get("params") or [])
            body = {"jsonrpc": "2.0", "id": request.get("id")}
            if result is None:
                body["error"] = {"code": -32601, "message": "the stand-in RPC does not know this method"}
            else:
                body["result"] = result
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    return Handler


def main():
    scenarios = json.load(open(sys.argv[1]))
    lines = []
    for name, scenario in scenarios.items():
        scenario = {
            "chainId": scenario["chainId"],
            "code": {k.lower(): v for k, v in scenario.get("code", {}).items()},
            "balance": {k.lower(): v for k, v in scenario.get("balance", {}).items()},
            "call": {k.lower(): v for k, v in scenario.get("call", {}).items()},
        }
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(scenario))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        lines.append("%s %d" % (name, server.server_address[1]))
    with open(sys.argv[2] + ".tmp", "w") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(sys.argv[2] + ".tmp", sys.argv[2])
    parent = os.getppid()
    stop = threading.Event()
    while not stop.wait(1.0):
        if os.getppid() != parent:
            break


if __name__ == "__main__":
    main()
