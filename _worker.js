const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
async function hmac(value, secret) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
}
function cookie(request, name) {
  return (request.headers.get("Cookie") || "").split(";").map(v => v.trim()).find(v => v.startsWith(name + "="))?.slice(name.length + 1) || "";
}
async function authorized(request, env) {
  if (!env.SESSION_SECRET) return false;
  const token = cookie(request, "simone_admin");
  const [exp, signature] = token.split(".");
  if (!/^\d{10}$/.test(exp || "") || Number(exp) < Math.floor(Date.now() / 1000) || !signature) return false;
  const expected = await hmac(exp, env.SESSION_SECRET);
  return signature === expected;
}
const isoNow = () => new Date().toISOString();
const todayParis = () => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const part = type => parts.find(item => item.type === type)?.value;
  return part("year") + "-" + part("month") + "-" + part("day");
};
const validDate = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
async function consumeRateLimit(request, env, scope, limit, windowSeconds) {
  if (!env.DB || !env.SESSION_SECRET) return { error: json({ error: "Protection anti-abus momentanément indisponible." }, 503) };
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await hmac(scope + ":" + ip, env.SESSION_SECRET);
  const now = Math.floor(Date.now() / 1000), windowStart = now - (now % windowSeconds);
  const row = await env.DB.prepare("INSERT INTO rate_limits (key,window_start,count) VALUES (?,?,1) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN rate_limits.window_start < ? THEN 1 ELSE rate_limits.count+1 END, window_start=CASE WHEN rate_limits.window_start < ? THEN excluded.window_start ELSE rate_limits.window_start END RETURNING count").bind(key, windowStart, windowStart, windowStart).first();
  if (row && row.count > limit) return { error: json({ error: "Trop de tentatives. Merci de patienter avant de réessayer." }, 429, { "retry-after": String(windowSeconds - (now - windowStart)) }) };
  return {};
}
async function expireHolds(db) {
  const now = isoNow();
  await db.prepare("UPDATE reservations SET status='expired', updated_at=? WHERE status='pending' AND hold_expires_at <= ?").bind(now, now).run();
}
async function availability(request, env) {
  if (!env.DB) return json({ error: "Base de données non configurée." }, 503);
  const url = new URL(request.url), from = url.searchParams.get("from"), to = url.searchParams.get("to");
  if (!validDate(from) || !validDate(to) || from > to) return json({ error: "Période invalide." }, 400);
  await expireHolds(env.DB);
  const { results } = await env.DB.prepare("SELECT arrival_date, status FROM reservations WHERE arrival_date BETWEEN ? AND ? AND status IN ('pending','accepted','confirmed','blocked') ORDER BY arrival_date").bind(from, to).all();
  return json({ dates: results });
}
async function createRequest(request, env) {
  if (!sameOrigin(request)) return json({ error: "Origine de requête invalide." }, 403);
  if (!env.DB) return json({ error: "Le service de réservation n'est pas encore configuré." }, 503);
  const limit = await consumeRateLimit(request, env, "public-request", 5, 3600);
  if (limit.error) return limit.error;
  let data; try { data = await request.json(); } catch { return json({ error: "Demande illisible." }, 400); }
  const name = String(data.name || "").trim().slice(0, 120);
  const email = String(data.email || "").trim().slice(0, 254);
  const phone = String(data.phone || "").trim().slice(0, 40);
  const address = String(data.address || "").trim().slice(0, 300);
  const date = String(data.date || "");
  const guests = 2;
  const bookingType = data.bookingType === "gift" ? "gift" : "standard";
  const message = String(data.message || "").trim().slice(0, 1500);
  if (!name || !address || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !validDate(date)) return json({ error: "Merci de renseigner votre nom, votre adresse postale, votre numéro de téléphone, une adresse e-mail valide et une date disponible." }, 400);
  if (date < todayParis()) return json({ error: "La date choisie est déjà passée." }, 400);
  const now = isoNow(), expires = new Date(Date.now() + 86400000).toISOString(), id = crypto.randomUUID();
  try {
    await expireHolds(env.DB);
    await env.DB.prepare("INSERT INTO reservations (id,name,email,phone,address,arrival_date,guests,booking_type,message,status,hold_expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?)").bind(id,name,email,phone,address,date,guests,bookingType,message,expires,now,now).run();
  } catch (error) {
    if (/unique|constraint/i.test(String(error))) return json({ error: "Cette date n'est malheureusement plus disponible. Merci d'en choisir une autre." }, 409);
    return json({ error: "Impossible d'enregistrer la demande pour le moment." }, 500);
  }
  let notificationStatus = "not_configured";
  if (env.RESEND_API_KEY && env.NOTIFY_EMAIL) {
    try {
      const response = await fetch("https://api.resend.com/emails", { method: "POST", headers: { "Authorization": "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ from: env.EMAIL_FROM || "La Chambre de Simone <onboarding@resend.dev>", to: [env.NOTIFY_EMAIL], subject: "Nouvelle demande de réservation", text: "Nouvelle demande de " + name + " (" + email + ") pour le " + date + ". Consultez l'administration pour répondre." }) });
      notificationStatus = response.ok ? "sent" : "failed";
      if (!response.ok) console.error("Resend notification failed; HTTP status:", response.status);
    } catch (error) {
      notificationStatus = "failed";
      console.error("Resend notification request failed.");
    }
  }
  try { await env.DB.prepare("UPDATE reservations SET notification_status=? WHERE id=?").bind(notificationStatus, id).run(); }
  catch (error) { console.error("Could not save notification status for reservation."); }
  return json({ ok: true, message: "Votre demande a bien été transmise. La date est réservée temporairement pendant 24 heures, dans l'attente de notre réponse." }, 201);
}
function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  return !!origin && origin === new URL(request.url).origin;
}
async function adminLogin(request, env) {
  if (!sameOrigin(request)) return json({ error: "Origine de requête invalide." }, 403);
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET || !env.DB) return json({ error: "L'administration n'est pas encore configurée." }, 503);
  const limit = await consumeRateLimit(request, env, "admin-login", 5, 900);
  if (limit.error) return limit.error;
  let body; try { body = await request.json(); } catch { return json({ error: "Requête invalide." }, 400); }
  if (typeof body.password !== "string" || body.password.length > 256 || body.password !== env.ADMIN_PASSWORD) return json({ error: "Mot de passe incorrect." }, 401);
  const exp = String(Math.floor(Date.now() / 1000) + 8 * 60 * 60), signature = await hmac(exp, env.SESSION_SECRET);
  return json({ ok: true }, 200, { "set-cookie": "simone_admin=" + exp + "." + signature + "; HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=28800" });
}
async function adminReservations(request, env) {
  if (!await authorized(request, env)) return json({ error: "Non autorisé." }, 401);
  if (!env.DB) return json({ error: "Base de données non configurée." }, 503);
  if (request.method === "GET") {
    await expireHolds(env.DB);
    const { results } = await env.DB.prepare("SELECT * FROM reservations WHERE status IN ('pending','accepted','confirmed','blocked') ORDER BY arrival_date ASC").all();
    return json({ reservations: results });
  }
  if (request.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  if (!sameOrigin(request)) return json({ error: "Origine de requête invalide." }, 403);
  let body; try { body = await request.json(); } catch { return json({ error: "Requête invalide." }, 400); }
  const action = String(body.action || ""), now = isoNow();
  if (action === "block") {
    const date = String(body.date || "");
    if (!validDate(date) || date < todayParis()) return json({ error: "Date invalide." }, 400);
    await expireHolds(env.DB);
    try {
      await env.DB.prepare("INSERT INTO reservations (id,name,email,arrival_date,status,created_at,updated_at) VALUES (?,'Date bloquée','',?,'blocked',?,?)").bind(crypto.randomUUID(), date, now, now).run();
      return json({ ok: true }, 201);
    } catch (error) {
      if (/unique|constraint/i.test(String(error))) return json({ error: "Cette date est déjà occupée." }, 409);
      return json({ error: "Impossible de bloquer cette date." }, 500);
    }
  }
  const id = String(body.id || "");
  if (!id || !["accept", "deposit_received", "reject", "cancel", "unblock"].includes(action)) return json({ error: "Action invalide." }, 400);
  if (action === "unblock") {
    const result = await env.DB.prepare("UPDATE reservations SET status='rejected',updated_at=? WHERE id=? AND status='blocked'").bind(now, id).run();
    if (!result.meta || result.meta.changes !== 1) return json({ error: "Cette date n'est plus bloquée ou a déjà été libérée." }, 409);
    return json({ ok: true });
  }
  if (action === "cancel") {
    const result = await env.DB.prepare("UPDATE reservations SET status='rejected',hold_expires_at=NULL,updated_at=? WHERE id=? AND status='confirmed'").bind(now, id).run();
    if (!result.meta || result.meta.changes !== 1) return json({ error: "Cette réservation n'est plus confirmée ou a déjà été annulée." }, 409);
    return json({ ok: true });
  }
  if (action === "accept") {
    const result = await env.DB.prepare("UPDATE reservations SET status='accepted',hold_expires_at=NULL,updated_at=? WHERE id=? AND status='pending' AND hold_expires_at > ?").bind(now, id, now).run();
    if (!result.meta || result.meta.changes !== 1) return json({ error: "Cette demande n'est plus en attente ou son délai a expiré." }, 409);
    return json({ ok: true });
  }
  if (action === "deposit_received") {
    const result = await env.DB.prepare("UPDATE reservations SET status='confirmed',updated_at=? WHERE id=? AND status='accepted'").bind(now, id).run();
    if (!result.meta || result.meta.changes !== 1) return json({ error: "Cette demande n'attend plus le versement des arrhes." }, 409);
    return json({ ok: true });
  }
  if (action === "reject") {
    const result = await env.DB.prepare("UPDATE reservations SET status='rejected',hold_expires_at=NULL,updated_at=? WHERE id=? AND status IN ('pending','accepted')").bind(now, id).run();
    if (!result.meta || result.meta.changes !== 1) return json({ error: "Cette demande ne peut plus être refusée." }, 409);
    return json({ ok: true });
  }
  return json({ error: "Action invalide." }, 400);
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname;
    if (path === "/api/availability" && request.method === "GET") return availability(request, env);
    if (path === "/api/request" && request.method === "POST") return createRequest(request, env);
    if (path === "/api/admin/login" && request.method === "POST") return adminLogin(request, env);
    if (path === "/api/admin/reservations" && ["GET", "POST"].includes(request.method)) return adminReservations(request, env);
    if (path === "/api/admin/session" && request.method === "DELETE") {
      if (!sameOrigin(request)) return json({ error: "Origine de requête invalide." }, 403);
      return new Response(null, { status: 204, headers: { "set-cookie": "simone_admin=; HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=0" } });
    }
    if (path.startsWith("/api/")) return json({ error: "Route API introuvable." }, 404);
    return env.ASSETS.fetch(request);
  }
};
