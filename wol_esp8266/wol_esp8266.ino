// ESP8266 Wake-on-LAN gateway for a home PC
//  - HTTP API + tiny web UI on the LAN (http://wol.local/)
//  - Cloud relay: polls a Cloudflare Worker (outbound only) so the web UI,
//    Telegram bot and your VPS can wake PC from anywhere
//
// Libraries: ArduinoJson (v7). Everything else ships with the ESP8266 core.
// Board: Generic ESP8266 Module.

#include <ESP8266WiFi.h>
#include <WiFiUdp.h>
#include <WiFiClientSecureBearSSL.h>
#include <ESP8266HTTPClient.h>
#include <ESP8266WebServer.h>
#include <ESP8266mDNS.h>
#include <ArduinoJson.h>
#include <ESP8266Ping.h>
#include "secrets.h"

// ---------- Target PC (values come from secrets.h: PC_NAME, PC_MAC, PC_IP) ----------
static const char*   TARGET_NAME = PC_NAME;
static uint8_t       TARGET_MAC[6];           // parsed from PC_MAC in setup()
static IPAddress     TARGET_IP;               // parsed from PC_IP in setup(); pinged for online/offline
static bool          targetConfigured = false;
static const char*   HOSTNAME = "wol";        // -> http://wol.local/

// "AA:BB:CC:DD:EE:FF" -> 6 bytes. Returns false on any malformed input.
static bool parseMac(const char* s, uint8_t* out) {
  for (int i = 0; i < 6; i++) {
    char* end;
    long v = strtol(s, &end, 16);
    if (end == s || v < 0 || v > 255 || (i < 5 && *end != ':') || (i == 5 && *end != 0)) return false;
    out[i] = (uint8_t)v;
    s = end + 1;
  }
  return true;
}

// ---------- Internals ----------
ESP8266WebServer server(80);
WiFiUDP udp;

static uint32_t lastWakeMs = 0;
static bool     everWoke = false;
static uint8_t  authFails = 0;
static uint32_t lockUntil = 0;

// ================= Wake-on-LAN =================
void sendMagicPacket() {
  if (!targetConfigured) { Serial.println("[WOL] PC_MAC / PC_IP in secrets.h are invalid, not sending"); return; }
  uint8_t pkt[102];
  memset(pkt, 0xFF, 6);
  for (int i = 0; i < 16; i++) memcpy(pkt + 6 + i * 6, TARGET_MAC, 6);

  IPAddress bcast((uint32_t)WiFi.localIP() | ~(uint32_t)WiFi.subnetMask());
  for (int i = 0; i < 3; i++) {                 // a few repeats, UDP is lossy
    udp.beginPacket(bcast, 9);
    udp.write(pkt, sizeof(pkt));
    udp.endPacket();
    udp.beginPacket(bcast, 7);
    udp.write(pkt, sizeof(pkt));
    udp.endPacket();
    delay(50);
  }
  lastWakeMs = millis();
  everWoke = true;
  Serial.printf("[WOL] magic packet sent to %s\n", bcast.toString().c_str());
}

// ICMP ping: works whatever the host firewall does to TCP ports.
bool targetOnline() {
  return Ping.ping(TARGET_IP, 1);
}

// ================= HTTP API =================
static const char INDEX_HTML[] PROGMEM = R"HTML(<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wake PC</title>
<style>
:root{color-scheme:light dark;--bg:#f4f5f7;--fg:#15171a;--card:#fff;--mut:#6b7280;--ok:#16a34a;--off:#9ca3af;--acc:#2563eb}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e8eaed;--card:#181b21;--mut:#8b93a1;--off:#4b5563;--acc:#3b82f6}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px system-ui,sans-serif}
main{width:min(92vw,360px);background:var(--card);border-radius:16px;padding:28px;text-align:center;box-shadow:0 2px 12px #0002}
h1{margin:0 0 4px;font-size:22px}.sub{color:var(--mut);font-size:14px;margin-bottom:20px}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--off);margin-right:8px}.dot.on{background:var(--ok)}
button{width:100%;padding:14px;border:0;border-radius:10px;background:var(--acc);color:#fff;font-size:17px;font-weight:600;cursor:pointer}
button:disabled{opacity:.5}input{width:100%;padding:10px;margin-top:16px;border-radius:8px;border:1px solid var(--off);background:transparent;color:inherit}
#msg{min-height:22px;margin-top:14px;color:var(--mut);font-size:14px}
</style></head><body><main>
<h1>PC</h1><div class="sub"><span id="dot" class="dot"></span><span id="st">checking…</span></div>
<button id="wake">Wake PC</button><div id="msg"></div>
<input id="tok" type="password" placeholder="API token" autocomplete="off">
</main><script>
const $=i=>document.getElementById(i);let t='';try{t=localStorage.getItem('tok')||''}catch(e){}
$('tok').value=t;$('tok').onchange=()=>{t=$('tok').value;try{localStorage.setItem('tok',t)}catch(e){}refresh()};
const H=()=>({Authorization:'Bearer '+t});
async function refresh(){try{const r=await fetch('/api/status',{headers:H()});
if(r.status==401){$('st').textContent='enter token';$('dot').className='dot';return}
const j=await r.json();$('dot').className='dot'+(j.online?' on':'');$('st').textContent=j.online?'online':'offline'}catch(e){$('st').textContent='unreachable'}}
$('wake').onclick=async()=>{$('wake').disabled=true;$('msg').textContent='Sending…';
try{const r=await fetch('/api/wake',{method:'POST',headers:H()});
$('msg').textContent=r.ok?'Magic packet sent. Booting takes ~30s.':r.status==401?'Wrong token':'Failed ('+r.status+')'}
catch(e){$('msg').textContent='Request failed'}
setTimeout(()=>{$('wake').disabled=false},3000);setTimeout(refresh,15000)};
refresh();setInterval(refresh,10000);
</script></body></html>)HTML";

bool constTimeEq(const String& a, const char* b) {
  size_t lb = strlen(b);
  uint8_t diff = (a.length() != lb);
  for (size_t i = 0; i < lb; i++) diff |= (i < a.length() ? a[i] : 0) ^ b[i];
  return diff == 0;
}

bool authorized() {
  if ((int32_t)(lockUntil - millis()) > 0) {
    server.send(429, "application/json", "{\"error\":\"locked, try later\"}");
    return false;
  }
  String h = server.header("Authorization");
  String tok = h.startsWith("Bearer ") ? h.substring(7) : "";
  if (constTimeEq(tok, API_TOKEN)) { authFails = 0; return true; }
  if (++authFails >= 5) { lockUntil = millis() + 30000; authFails = 0; }
  server.send(401, "application/json", "{\"error\":\"unauthorized\"}");
  return false;
}

void handleStatus() {
  if (!authorized()) return;
  JsonDocument d;
  d["host"] = TARGET_NAME;
  d["online"] = targetOnline();
  d["last_wake_s_ago"] = everWoke ? (int)((millis() - lastWakeMs) / 1000) : -1;
  String out; serializeJson(d, out);
  server.send(200, "application/json", out);
}

void handleWake() {
  if (!authorized()) return;
  sendMagicPacket();
  server.send(200, "application/json", "{\"sent\":true}");
}

void handleHealth() {
  JsonDocument d;
  d["ok"] = true;
  d["uptime_s"] = millis() / 1000;
  d["rssi"] = WiFi.RSSI();
  d["heap"] = ESP.getFreeHeap();
  String out; serializeJson(d, out);
  server.send(200, "application/json", out);
}

// ================= Cloud relay (Cloudflare Worker) =================
// Polls the Worker over HTTPS every few seconds (outbound only, no open ports).
// Requests and replies are HMAC-SHA256 signed with DEVICE_SECRET and bound to a
// random nonce, so a forged or replayed reply can never trigger a wake, even if
// TLS certificate checking is off. Put the server's root CA in cf_root.h
// (#define CF_ROOT_PEM "...") to also verify the certificate.
#if __has_include("cf_root.h")
#include "cf_root.h"
#endif

static const uint32_t CF_POLL_MS = 5000;
static BearSSL::WiFiClientSecure cfClient;
#ifdef CF_ROOT_PEM
static BearSSL::X509List cfRoot(CF_ROOT_PEM);
#endif
static bool     cfEnabled = false;
static uint32_t cfNext = 0;
static uint32_t cfFails = 0;
static String   cfLastWake;                  // last wake id we acted on
static bool     pinged = false;
static bool     lastOnline = false;
static uint32_t lastPingMs = 0;

String hmacHexKey(const char* key, const String& msg) {
  br_hmac_key_context kc;
  br_hmac_key_init(&kc, &br_sha256_vtable, key, strlen(key));
  br_hmac_context hc;
  br_hmac_init(&hc, &kc, 0);
  br_hmac_update(&hc, msg.c_str(), msg.length());
  uint8_t out[32];
  br_hmac_out(&hc, out);
  char hex[65];
  for (int i = 0; i < 32; i++) sprintf(hex + 2 * i, "%02x", out[i]);
  return String(hex);
}
String hmacHex(const String& msg) { return hmacHexKey(DEVICE_SECRET, msg); }

// ---- shutdown relay: signed UDP exchange with espoff on the PC (LAN only) ----
// Packet:  v1|SHUT|<id>|<force>|<unix ts>|<hmac>   or   v1|CANC|<id>|0|<ts>|<hmac>
// Reply:   v1|R|<id>|<kind>|<detail>|<ts>|<hmac>   (kind: scheduled busy cancelled none abort failed)
static String cfCmdId;                       // last command id seen from the Worker
static String cfSack, cfSres;                // result waiting to be reported to the Worker
static String cmdOp, cmdId;                  // command picked up from the last poll
static bool   cmdForce = false;
static String asyncReported;                 // id of the last async (abort/failed) result reported

bool parseEspoffReply(const char* buf, String& id, String& res) {
  String t(buf);
  int last = t.lastIndexOf('|');
  if (last < 0 || !t.startsWith("v1|R|")) return false;
  String body = t.substring(0, last), sig = t.substring(last + 1);
  String want = hmacHexKey(ESPOFF_SECRET, body);
  if (!constTimeEq(sig, want.c_str())) return false;
  // body = v1|R|<id>|<kind>|<detail>|<ts>
  int p1 = body.indexOf('|', 5), p2 = body.indexOf('|', p1 + 1), p3 = body.indexOf('|', p2 + 1);
  if (p1 < 0 || p2 < 0 || p3 < 0) return false;
  id = body.substring(5, p1);
  res = body.substring(p1 + 1, p2) + ":" + body.substring(p2 + 1, p3);
  return true;
}

void sendToPc(const String& pkt) {
  IPAddress dsts[2] = {TARGET_IP, IPAddress()};
  if (strlen(PC_ALT_IP) > 0) dsts[1].fromString(PC_ALT_IP);
  for (int i = 0; i < 2; i++) {
    if (dsts[i] == IPAddress(0, 0, 0, 0)) continue;
    udp.beginPacket(dsts[i], ESPOFF_PORT);
    udp.write((const uint8_t*)pkt.c_str(), pkt.length());
    udp.endPacket();
  }
}

String espoffCommand(const char* op, const String& id, bool force) {
  if (time(nullptr) < 1700000000) return "timesync";        // need NTP time for the replay window
  String body = String("v1|") + op + "|" + id + "|" + (force ? 1 : 0) + "|" + (unsigned long)time(nullptr);
  String pkt = body + "|" + hmacHexKey(ESPOFF_SECRET, body);
  while (udp.parsePacket() > 0) udp.flush();                // drop stale packets
  for (int attempt = 0; attempt < 3; attempt++) {
    sendToPc(pkt);
    uint32_t t0 = millis();
    while (millis() - t0 < 1500) {
      int n = udp.parsePacket();
      if (n > 0 && n < 200) {
        char buf[200];
        int len = udp.read(buf, sizeof(buf) - 1);
        buf[len > 0 ? len : 0] = 0;
        String rid, res;
        if (parseEspoffReply(buf, rid, res) && rid == id) return res;
      }
      delay(10);
    }
  }
  return "noreply";
}

// Results that arrive later on their own (PC aborts the power-off at the end of the delay).
void espoffListen() {
  int n = udp.parsePacket();
  if (n <= 0) return;
  if (n >= 200) { udp.flush(); return; }
  char buf[200];
  int len = udp.read(buf, sizeof(buf) - 1);
  buf[len > 0 ? len : 0] = 0;
  String rid, res;
  if (!parseEspoffReply(buf, rid, res)) return;
  if (rid != cfCmdId || rid == asyncReported) return;
  if (!(res.startsWith("abort:") || res.startsWith("failed:"))) return;   // others are handled in espoffCommand
  asyncReported = rid;
  cfSack = rid;
  cfSres = res;
  cfNext = millis();                           // report it on the next loop
  Serial.printf("[ESPOFF] async result %s\n", res.c_str());
}

bool runPendingCommand() {
  if (cmdOp.length() == 0) return false;
  String op = cmdOp, id = cmdId;
  bool force = cmdForce;
  cmdOp = "";
  String res = espoffCommand(op.c_str(), id, force);
  Serial.printf("[ESPOFF] %s %s -> %s\n", op.c_str(), id.c_str(), res.c_str());
  cfSack = id;
  cfSres = res;
  return true;
}

// Pinging blocks ~1 s when the PC is off, so cache the result for 10 s.
bool pcOnlineCached() {
  if (!pinged || millis() - lastPingMs > 10000) {
    lastOnline = targetOnline();
    lastPingMs = millis();
    pinged = true;
  }
  return lastOnline;
}

void cloudPoll() {
  if (!cfEnabled || WiFi.status() != WL_CONNECTED) return;
  if ((int32_t)(millis() - cfNext) < 0) return;
  cfNext = millis() + CF_POLL_MS;

  bool online = pcOnlineCached();
  char nonce[17];
  snprintf(nonce, sizeof(nonce), "%08x%08x", (unsigned)RANDOM_REG32, (unsigned)RANDOM_REG32);
  String sentSack = cfSack, sentSres = cfSres;
  String body = String("online=") + (online ? 1 : 0) + "&rssi=" + WiFi.RSSI() +
                "&up=" + (millis() / 1000) + "&ack=" + cfLastWake;
  if (sentSack.length()) body += "&sack=" + sentSack + "&sres=" + sentSres;
  String sig = hmacHex(String("poll|") + nonce + "|" + body);

#ifdef CF_ROOT_PEM
  cfClient.setX509Time(time(nullptr));
#endif
  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(8000);
  if (!http.begin(cfClient, String("https://") + CF_HOST + "/device/poll")) return;
  http.addHeader("Content-Type", "application/x-www-form-urlencoded");
  http.addHeader("X-Nonce", nonce);
  http.addHeader("X-Sig", sig);
  const char* keys[] = {"X-Sig"};
  http.collectHeaders(keys, 1);

  int code = http.POST(body);
  if (code == 200) {
    cfFails = 0;
    String resp = http.getString();
    String rs = http.header("X-Sig");
    String want = hmacHex(String("resp|") + nonce + "|" + resp);
    if (!constTimeEq(rs, want.c_str())) {
      Serial.println("[CF] bad response signature, ignored");
    } else {
      if (sentSack == cfSack && sentSres == cfSres) { cfSack = ""; cfSres = ""; }   // delivered
      int start = 0;
      while (resp.length() > 0 && start <= (int)resp.length()) {
        int comma = resp.indexOf(',', start);
        String tok = comma < 0 ? resp.substring(start) : resp.substring(start, comma);
        tok.trim();
        if (tok.startsWith("W:")) {
          String id = tok.substring(2);
          if (id.length() && id != cfLastWake) {
            cfLastWake = id;
            Serial.printf("[CF] wake request %s\n", id.c_str());
            sendMagicPacket();
            cfNext = millis() + 500;               // acknowledge quickly
            pinged = false;
          }
        } else if (tok.startsWith("S:") || tok.startsWith("C:")) {
          String rest = tok.substring(2);
          int colon = rest.indexOf(':');
          String id = colon < 0 ? rest : rest.substring(0, colon);
          if (id.length() && id != cfCmdId) {
            cfCmdId = id;
            cmdId = id;
            cmdOp = tok.startsWith("S:") ? "SHUT" : "CANC";
            cmdForce = tok.startsWith("S:") && colon >= 0 && rest.substring(colon + 1) == "1";
            Serial.printf("[CF] %s request %s\n", cmdOp.c_str(), id.c_str());
          }
        }
        if (comma < 0) break;
        start = comma + 1;
      }
    }
  } else {
    Serial.printf("[CF] poll failed: %d %s\n", code, HTTPClient::errorToString(code).c_str());
    cfClient.stop();                           // reconnect on the next poll
    cfNext = millis() + min<uint32_t>(30000, CF_POLL_MS * (++cfFails));
  }
  http.end();
  if (runPendingCommand()) cfNext = millis() + 300;   // LAN exchange with the PC; report the result soon
}

// ================= Setup / loop =================
void connectWifi() {
  WiFi.persistent(false);                     // don't wear out flash
  WiFi.mode(WIFI_STA);
  WiFi.hostname(HOSTNAME);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.printf("Connecting to %s", WIFI_SSID);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED) {
    delay(500); Serial.print(".");
    if (millis() - t0 > 30000) { Serial.println("\nWiFi timeout, restarting"); ESP.restart(); }
  }
  Serial.printf("\nConnected. IP %s  RSSI %d\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println();
  targetConfigured = parseMac(PC_MAC, TARGET_MAC) && TARGET_IP.fromString(PC_IP);
  if (!targetConfigured) Serial.println("ERROR: PC_MAC / PC_IP in secrets.h are invalid");
  connectWifi();
  udp.begin(40009);

  if (MDNS.begin(HOSTNAME)) MDNS.addService("http", "tcp", 80);

  server.collectHeaders("Authorization");
  server.on("/", HTTP_GET, []() { server.send_P(200, "text/html", INDEX_HTML); });
  server.on("/api/health", HTTP_GET, handleHealth);
  server.on("/api/status", HTTP_GET, handleStatus);
  server.on("/api/wake", HTTP_POST, handleWake);
  server.onNotFound([]() { server.send(404, "application/json", "{\"error\":\"not found\"}"); });
  server.begin();

  if (strlen(CF_HOST) > 0 && strlen(DEVICE_SECRET) > 0) {
    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");   // needed for cert checks
#ifdef CF_ROOT_PEM
    for (int i = 0; i < 40 && time(nullptr) < 1700000000; i++) delay(250);
    cfClient.setTrustAnchors(&cfRoot);
#else
    cfClient.setInsecure();   // replies are HMAC-signed, see above
#endif
    if (cfClient.probeMaxFragmentLength(CF_HOST, 443, 1024)) cfClient.setBufferSizes(1024, 1024);
    cfEnabled = true;
    Serial.printf("Cloud relay enabled: %s\n", CF_HOST);
  } else {
    Serial.println("Cloud relay disabled (CF_HOST / DEVICE_SECRET not set)");
  }
  Serial.println("Ready: http://wol.local/");
}

void loop() {
  MDNS.update();
  server.handleClient();
  espoffListen();
  cloudPoll();
}
