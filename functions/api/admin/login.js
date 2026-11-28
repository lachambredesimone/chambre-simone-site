const json = (data, status=200, headers={}) => new Response(JSON.stringify(data), { status, headers: { "content-type":"application/json; charset=utf-8", "cache-control":"no-store", ...headers } });
const enc = new TextEncoder();
async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name:"HMAC", hash:"SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
export async function onRequestPost({ request, env }) {
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) return json({ error:"L'administration n'est pas encore configurée." },503);
  let body; try { body=await request.json(); } catch { return json({error:"Requête invalide."},400); }
  if (typeof body.password !== "string" || body.password.length > 256 || body.password !== env.ADMIN_PASSWORD) return json({error:"Mot de passe incorrect."},401);
  const exp = Math.floor(Date.now()/1000) + 8*60*60;
  const value = String(exp);
  const sig = await sign(value, env.SESSION_SECRET);
  return json({ok:true},200,{ "set-cookie": "simone_admin="+value+"."+sig+"; HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=28800" });
}
