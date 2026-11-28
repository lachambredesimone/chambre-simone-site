const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T12:00:00Z"));
export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "Le service de réservation n'est pas encore configuré." }, 503);
  let data;
  try { data = await request.json(); } catch { return json({ error: "Demande illisible." }, 400); }
  const name = String(data.name || "").trim().slice(0, 120);
  const email = String(data.email || "").trim().slice(0, 254);
  const phone = String(data.phone || "").trim().slice(0, 40);
  const date = String(data.date || "");
  const guests = Number(data.guests || 2);
  const bookingType = data.bookingType === "gift" ? "gift" : "standard";
  const message = String(data.message || "").trim().slice(0, 1500);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !validDate(date) || !Number.isInteger(guests) || guests < 1 || guests > 4) return json({ error: "Merci de vérifier le nom, l'e-mail, la date et le nombre de voyageurs (1 à 4)." }, 400);
  const today = new Date().toISOString().slice(0,10);
  if (date < today) return json({ error: "La date choisie est déjà passée." }, 400);
  const now = new Date();
  const nowIso = now.toISOString();
  const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare("UPDATE reservations SET status='expired', updated_at=? WHERE status='pending' AND hold_expires_at <= ?").bind(nowIso, nowIso).run();
    const result = await env.DB.prepare("INSERT INTO reservations (id,name,email,phone,arrival_date,guests,booking_type,message,status,hold_expires_at,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,'pending',?,?,? WHERE NOT EXISTS (SELECT 1 FROM reservations WHERE arrival_date=? AND (status IN ('confirmed','blocked') OR (status='pending' AND hold_expires_at > ?)))")
      .bind(id,name,email,phone,date,guests,bookingType,message,expires,nowIso,nowIso,date,nowIso).run();
    if (!result.meta || result.meta.changes !== 1) return json({ error: "Cette date n'est malheureusement plus disponible. Merci d'en choisir une autre." }, 409);
  } catch (e) { return json({ error: "Impossible d'enregistrer la demande pour le moment." }, 500); }
  if (env.RESEND_API_KEY && env.NOTIFY_EMAIL) {
    try {
      await fetch("https://api.resend.com/emails", { method:"POST", headers:{ "Authorization":"Bearer " + env.RESEND_API_KEY, "Content-Type":"application/json" }, body:JSON.stringify({ from: env.EMAIL_FROM || "La Chambre de Simone <onboarding@resend.dev>", to:[env.NOTIFY_EMAIL], subject:"Nouvelle demande de réservation", text:"Nouvelle demande de " + name + " (" + email + ") pour le " + date + ". Consultez l'administration pour répondre." }) });
    } catch {}
  }
  return json({ ok:true, message:"Votre demande a bien été transmise. La date est réservée temporairement pendant 24 heures, dans l'attente de notre réponse." }, 201);
}
