#!/usr/bin/env python3
"""espoff: delayed, cancellable power-off on a signed LAN command.

The ESP8266 relay sends one UDP packet per command:
    v1|SHUT|<id>|<force 0/1>|<unix ts>|<hmac>     schedule power-off in DELAY seconds
    v1|CANC|<id>|0|<unix ts>|<hmac>               cancel a scheduled power-off
HMAC = SHA-256 over everything before the last '|', keyed with SECRET.
Replies are signed the same way:  v1|R|<id>|<kind>|<detail>|<ts>|<hmac>
    kind: scheduled(detail=seconds) busy(n sessions) cancelled none abort(n) failed

Safety rules:
  * only packets from ALLOW_FROM are looked at; bad/stale/forged packets are dropped silently
  * a packet id is acted on once (duplicates get the cached reply)
  * without force, any logged-in user session (desktop or ssh) refuses the shutdown,
    and is checked again when the delay runs out
  * if the session check itself fails we assume "busy"
"""
import hashlib
import hmac
import logging
import os
import re
import socket
import subprocess
import threading
import time

CONF_PATH = os.environ.get("ESPOFF_CONF", "/etc/espoff.conf")
log = logging.getLogger("espoff")


def load_conf(path):
    conf = {}
    with open(path) as fh:
        for line in fh:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                conf[k.strip()] = v.strip()
    return conf


def sign(secret, text):
    return hmac.new(secret.encode(), text.encode(), hashlib.sha256).hexdigest()


class Agent:
    def __init__(self, conf):
        self.secret = conf.get("SECRET", "")
        self.port = int(conf.get("PORT", "40010"))
        self.delay = int(conf.get("DELAY", "60"))
        self.skew = int(conf.get("SKEW", "30"))
        self.allow = {a.strip() for a in conf.get("ALLOW_FROM", "").split(",") if a.strip()}
        self.dry = conf.get("DRY_RUN") == "1"            # testing only: log instead of power off
        self.fake = conf.get("FAKE_SESSIONS")            # testing only: pretend N sessions
        if len(self.secret) < 24 or not self.allow:
            raise SystemExit("config error: SECRET (>= 24 chars) and ALLOW_FROM are required")
        self.lock = threading.Lock()
        self.pending = None
        self.seen = {}
        self.sock = None

    # ---- helpers ----
    def sessions(self):
        if self.fake is not None:
            return int(self.fake)
        try:
            out = subprocess.run(["loginctl", "list-sessions", "--no-legend"],
                                 capture_output=True, text=True, timeout=5, check=True).stdout
            n = 0
            for line in out.splitlines():
                sid = line.split()[0]
                show = subprocess.run(["loginctl", "show-session", sid, "-p", "Class", "-p", "State"],
                                      capture_output=True, text=True, timeout=5).stdout
                props = dict(l.split("=", 1) for l in show.splitlines() if "=" in l)
                if props.get("Class") == "user" and props.get("State") in ("active", "online"):
                    n += 1
            return n
        except Exception as e:                           # fail safe: treat as busy
            log.error("session check failed (%s), assuming busy", e)
            return 99

    def reply(self, id_, kind, detail, addr):
        body = "v1|R|%s|%s|%s|%d" % (id_, kind, detail, int(time.time()))
        pkt = body + "|" + sign(self.secret, body)
        self.sock.sendto(pkt.encode(), addr)
        return pkt

    # ---- command handling ----
    def handle(self, data, addr):
        if addr[0] not in self.allow:
            return
        try:
            parts = data.decode("ascii").split("|")
        except UnicodeDecodeError:
            return
        if len(parts) != 6 or parts[0] != "v1" or parts[1] not in ("SHUT", "CANC"):
            return
        _, op, id_, force, ts, sig = parts
        if not re.fullmatch(r"[0-9a-f]{8}", id_) or force not in ("0", "1") or not ts.isdigit():
            return
        if abs(time.time() - int(ts)) > self.skew:
            log.warning("dropped packet from %s: clock skew too large", addr[0])
            return
        if not hmac.compare_digest(sign(self.secret, "|".join(parts[:5])), sig):
            log.warning("dropped packet from %s: bad signature", addr[0])
            return
        with self.lock:
            now = time.time()
            for k in [k for k, (t, _) in self.seen.items() if now - t > self.skew * 2]:
                del self.seen[k]
            if id_ in self.seen:                          # retry / replay: never act twice
                self.sock.sendto(self.seen[id_][1].encode(), addr)
                return
            kind, detail = self._shutdown(id_, force == "1", addr) if op == "SHUT" else self._cancel()
            self.seen[id_] = (now, self.reply(id_, kind, detail, addr))

    def _shutdown(self, id_, force, addr):
        n = self.sessions()
        if n > 0 and not force:
            log.info("refused: %d login session(s) active", n)
            return "busy", str(n)
        if self.pending:
            return "scheduled", str(max(1, int(self.pending["deadline"] - time.time())))
        t = threading.Timer(self.delay, self.fire, args=(id_,))
        t.daemon = True
        self.pending = {"id": id_, "force": force, "addr": addr, "timer": t,
                        "deadline": time.time() + self.delay}
        t.start()
        log.warning("power-off scheduled in %ds (force=%s)", self.delay, force)
        return "scheduled", str(self.delay)

    def _cancel(self):
        if not self.pending:
            return "none", "0"
        self.pending["timer"].cancel()
        self.pending = None
        log.warning("scheduled power-off cancelled")
        return "cancelled", "0"

    def fire(self, id_):
        with self.lock:
            p = self.pending
            if not p or p["id"] != id_:
                return
            self.pending = None
        n = self.sessions()
        if n > 0 and not p["force"]:
            log.warning("aborting power-off: %d login session(s) appeared", n)
            self.reply(id_, "abort", str(n), p["addr"])
            return
        log.warning("powering off now")
        if self.dry:
            log.warning("DRY_RUN: would power off")
            return
        r = subprocess.run(["/usr/bin/systemctl", "poweroff"], capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            log.error("poweroff failed: %s", r.stderr.strip())
            self.reply(id_, "failed", "poweroff", p["addr"])

    def run(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("0.0.0.0", self.port))
        log.info("listening on udp/%d, accepting from %s, delay %ds", self.port, sorted(self.allow), self.delay)
        while True:
            data, addr = self.sock.recvfrom(512)
            try:
                self.handle(data, addr)
            except Exception:
                log.exception("handler error")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    Agent(load_conf(CONF_PATH)).run()
