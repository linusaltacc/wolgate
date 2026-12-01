# Dry-run tests for espoff (nothing is ever powered off). Run: python3 espoff/test_espoff.py
import importlib.util, logging, socket, sys, threading, time, hmac, hashlib, os
spec = importlib.util.spec_from_file_location("espoff", os.path.join(os.path.dirname(os.path.abspath(__file__)), "espoff.py")); agent = importlib.util.module_from_spec(spec); spec.loader.exec_module(agent)
logs = []
class H(logging.Handler):
    def emit(self, r): logs.append(r.getMessage())
agent.log.addHandler(H()); agent.log.setLevel(logging.INFO)
SECRET = "s"*40
A = agent.Agent({"SECRET": SECRET, "PORT": "40110", "ALLOW_FROM": "127.0.0.1", "DELAY": "2", "SKEW": "30", "DRY_RUN": "1", "FAKE_SESSIONS": "0"})
threading.Thread(target=A.run, daemon=True).start(); time.sleep(0.3)
c = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); c.settimeout(1.0); c.bind(("127.0.0.1", 0))
sign = lambda t: hmac.new(SECRET.encode(), t.encode(), hashlib.sha256).hexdigest()
def send(op, id_, force=0, ts=None, secret=None, sig=None):
    ts = int(time.time()) if ts is None else ts
    body = f"v1|{op}|{id_}|{force}|{ts}"
    s = sig if sig is not None else (hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest() if secret else sign(body))
    c.sendto((body + "|" + s).encode(), ("127.0.0.1", 40110))
def recv(timeout=1.0):
    c.settimeout(timeout)
    try: d = c.recv(512).decode()
    except socket.timeout: return None
    p = d.split("|"); ok = hmac.compare_digest(sign("|".join(p[:-1])), p[-1])
    return (p[2], p[3], p[4], ok)
fails = 0
def check(name, cond, extra=""):
    global fails; print(("PASS  " if cond else "FAIL  ") + name + ("  " + str(extra) if extra else "")); fails += 0 if cond else 1

send("SHUT", "aaaaaaa1"); r = recv(); check("valid SHUT -> scheduled:2, reply signed", r == ("aaaaaaa1", "scheduled", "2", True), r)
send("SHUT", "aaaaaaa1"); r = recv(); check("duplicate id -> cached reply, not re-scheduled", r and r[1] == "scheduled", r)
time.sleep(2.6); check("fires after delay (dry run)", any("DRY_RUN" in l for l in logs), [l for l in logs if "power" in l.lower()][-2:])
logs.clear(); A.fake = "2"
send("SHUT", "bbbbbbb2"); r = recv(); check("sessions>0 -> busy:2", r == ("bbbbbbb2", "busy", "2", True), r)
send("SHUT", "ccccccc3", force=1); r = recv(); check("force overrides busy", r and r[1] == "scheduled", r)
send("CANC", "ddddddd4"); r = recv(); check("cancel -> cancelled", r and r[1] == "cancelled", r)
time.sleep(2.5); check("cancelled shutdown never fires", not any("DRY_RUN" in l for l in logs))
send("CANC", "eeeeeee5"); r = recv(); check("cancel with nothing pending -> none", r and r[1] == "none", r)
A.fake = "0"; send("SHUT", "fffffff6"); r = recv(); A.fake = "1"
r2 = recv(4); check("login appears during delay -> async abort:1", r2 == ("fffffff6", "abort", "1", True), r2)
A.fake = "0"; logs.clear()
send("SHUT", "11111117", sig="0"*64); check("forged signature -> silent drop", recv(0.8) is None)
send("SHUT", "22222228", ts=int(time.time()) - 120); check("stale timestamp -> silent drop", recv(0.8) is None)
send("SHUT", "33333339", secret="x"*40); check("wrong secret -> silent drop", recv(0.8) is None)
c.sendto(b"garbage", ("127.0.0.1", 40110)); c.sendto(b"v1|SHUT|zz|0|1|2", ("127.0.0.1", 40110)); check("garbage -> silent drop", recv(0.8) is None)
check("nothing scheduled by bad packets", A.pending is None)
A.allow = {"10.9.9.9"}; send("SHUT", "4444444a"); check("source IP not allowed -> silent drop", recv(0.8) is None)
A.allow = {"127.0.0.1"}
# sessions() failure must read as busy
A.fake = None; orig = agent.subprocess.run
def boom(*a, **k): raise OSError("no loginctl")
agent.subprocess.run = boom; check("session check error -> assumes busy (99)", A.sessions() == 99); agent.subprocess.run = orig
print("\nall passed" if not fails else f"\n{fails} FAILED"); sys.stdout.flush(); os._exit(1 if fails else 0)
