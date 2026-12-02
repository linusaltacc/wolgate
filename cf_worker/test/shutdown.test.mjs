import w, { WolState } from "./.stubbed.mjs";
const store = new Map();
const ctx = { storage: { get: async k => store.get(k), put: async (k,v)=>store.set(k,v), setAlarm: async()=>{} } };
const env = { API_TOKEN:"tok", DEVICE_SECRET:"dev", SESSION_SECRET:"ses", WEB_PASSWORD:"pw", TELEGRAM_WEBHOOK_SECRET:"wh", TELEGRAM_ALLOWED_IDS:"42" };
const doObj = new WolState(ctx, env);
env.STATE = { idFromName: () => 1, get: () => doObj };
const f = (path, opts={}) => w.fetch(new Request("https://x"+path, opts), env);
const hmac = async (k,m)=>{const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(k),{name:"HMAC",hash:"SHA-256"},false,["sign"]);return [...new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(m)))].map(b=>b.toString(16).padStart(2,"0")).join("")};
let n=0; const nonce=()=> (++n).toString(16).padStart(16,"0");
async function poll(body){ const nc=nonce(); const sig=await hmac("dev","poll|"+nc+"|"+body);
  const r=await f("/device/poll",{method:"POST",headers:{"X-Nonce":nc,"X-Sig":sig},body}); const t=await r.text();
  return {code:r.status, out:t, sigOk: r.headers.get("X-Sig")===await hmac("dev","resp|"+nc+"|"+t)}; }
const B={Authorization:"Bearer tok","content-type":"application/json"};
const api=async(path,body={},h=B)=>(await (await f(path,{method:"POST",headers:h,body:JSON.stringify(body)})).json());
const st=async()=>(await (await f("/api/status",{headers:B})).json());
const lg0=await f("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({password:"pw"})});
const cookie=lg0.headers.get("Set-Cookie").split(";")[0];
const WEB={"content-type":"application/json",Cookie:cookie};
const sd=(b={})=>api("/api/shutdown",b,WEB);      // a signed-in human: shuts down directly (REST/MCP callers need approval, see approval.test.mjs)
let fails=0; const check=(name,cond,extra="")=>{console.log((cond?"PASS":"FAIL")+"  "+name+(extra?"  "+extra:"")); if(!cond)fails++;};

await poll("online=1&rssi=-50&up=1");
check("web shutdown queues directly (no approval for a human)", (await sd()).queued===true);
let p=await poll("online=1&rssi=-50&up=2"); const m=p.out.match(/^S:([0-9a-f]{8}):(\d)$/);
check("ESP gets S:<id>:0 (not forced by default)", !!m && m[2]==="0" && p.sigOk, p.out);
check("2nd request while pending is refused", (await sd()).reason==="pending");
p=await poll("online=1&rssi=-50&up=7&sack="+m[1]+"&sres=scheduled:60");
check("ack clears command", p.out==="N", p.out);
let s=await st(); check("state=scheduled", s.shutdown.state==="scheduled" && s.shutdown.pending===false, JSON.stringify(s.shutdown));
check("cancel queued", (await api("/api/shutdown/cancel")).queued===true);
p=await poll("online=1&rssi=-50&up=12"); const c=p.out.match(/^C:([0-9a-f]{8})$/); check("ESP gets C:<id>", !!c, p.out);
await poll("online=1&rssi=-50&up=17&sack="+c[1]+"&sres=cancelled");
check("state=cancelled", (await st()).shutdown.state==="cancelled");
await sd(); p=await poll("online=1&up=20"); const b=p.out.match(/^S:([0-9a-f]{8})/);
await poll("online=1&up=25&sack="+b[1]+"&sres=busy:2");
check("busy -> state=refused", (await st()).shutdown.state==="refused");
// web session may force
check("web session can force", (await sd({force:true})).queued===true);
p=await poll("online=1&up=30"); const fz=p.out.match(/^S:([0-9a-f]{8}):1$/); check("ESP gets force=1", !!fz, p.out);
await poll("online=1&up=35&sack="+fz[1]+"&sres=scheduled:60");
// PC powers off -> done
await poll("online=0&up=100"); check("PC offline -> state=done", (await st()).shutdown.state==="done");
check("shutdown refused when the PC already off", (await sd()).reason==="off");
// late async abort result for an old id still processed
await poll("online=1&up=120"); await sd(); p=await poll("online=1&up=121"); const z=p.out.match(/^S:([0-9a-f]{8})/);
await poll("online=1&up=122&sack="+z[1]+"&sres=scheduled:60"); await poll("online=1&up=190&sack="+z[1]+"&sres=abort:1");
check("late abort handled", (await st()).shutdown.state==="refused");
// telegram arm/confirm
const tg=(id,text)=>f("/telegram/webhook",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":"wh"},body:JSON.stringify({message:{text,from:{id},chat:{id}}})});
await tg(7,"/confirm"); check("stranger /confirm queues nothing", (await st()).shutdown.pending===false);
await tg(42,"/confirm"); check("/confirm without /off queues nothing", (await st()).shutdown.pending===false);
await tg(42,"/off"); await tg(42,"/confirm"); check("/off + /confirm queues", (await st()).shutdown.pending===true);
p=await poll("online=1&up=200"); check("telegram cmd not forced", /^S:[0-9a-f]{8}:0$/.test(p.out), p.out);
console.log(fails? "\n"+fails+" FAILED":"\nall passed"); process.exit(fails?1:0);
