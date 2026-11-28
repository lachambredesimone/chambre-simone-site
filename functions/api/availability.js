const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "Base de données non configurée." }, 503);
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return json({ error: "Période invalide." }, 400);
  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE reservations SET status='expired', updated_at=? WHERE status='pending' AND hold_expires_at <= ?").bind(now, now).run();
  const { results } = await env.DB.prepare("SELECT arrival_date, status FROM reservations WHERE arrival_date BETWEEN ? AND ? AND (status='confirmed' OR status='blocked' OR (status='pending' AND hold_expires_at > ?))").bind(from, to, now).all();
  return json({ dates: results });
}
