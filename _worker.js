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

function easterSunday(year) {
  const a=year%19,b=Math.floor(year/100),c=year%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),month=Math.floor((h+l-7*m+114)/31),day=((h+l-7*m+114)%31)+1;
  return new Date(year,month-1,day);
}
function dateKey(d) { return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); }
function isFrenchHoliday(date) {
  const y=date.getFullYear(), fixed=[[1,1],[5,1],[5,8],[7,14],[8,15],[11,1],[11,11],[12,25]].some(([m,d])=>date.getMonth()+1===m&&date.getDate()===d);
  const easter=easterSunday(y), movable=[1,39,50].some(n=>{const d=new Date(easter);d.setDate(d.getDate()+n);return dateKey(d)===dateKey(date);});
  return fixed||movable;
}
function stayPrice(dateText) {
  const d=new Date(dateText+"T12:00:00"), next=new Date(d);next.setDate(next.getDate()+1);
  return d.getDay()===5||d.getDay()===6||isFrenchHoliday(next)?160:140;
}
function frDate(dateText) {
  return new Date(dateText+"T12:00:00").toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"long",year:"numeric"});
}
function euro(n) { return new Intl.NumberFormat("fr-FR",{style:"currency",currency:"EUR"}).format(n); }
function cp1252Hex(text) {
  const special={"€":0x80,"‚":0x82,"ƒ":0x83,"„":0x84,"…":0x85,"†":0x86,"‡":0x87,"ˆ":0x88,"‰":0x89,"Š":0x8a,"‹":0x8b,"Œ":0x8c,"Ž":0x8e,"‘":0x91,"’":0x92,"“":0x93,"”":0x94,"•":0x95,"–":0x96,"—":0x97,"˜":0x98,"™":0x99,"š":0x9a,"›":0x9b,"œ":0x9c,"ž":0x9e,"Ÿ":0x9f};
  return Array.from(text).map(ch=>{const n=special[ch]??ch.charCodeAt(0);return (n>=32&&n<=255?n:63).toString(16).padStart(2,"0");}).join("").toUpperCase();
}
function makeContractPdf(x) {
  const total=stayPrice(x.arrival_date),arrhes=Math.round(total*.30*100)/100,solde=Math.round((total-arrhes)*100)/100;
  const arrival=new Date(x.arrival_date+"T12:00:00"),departure=new Date(arrival);departure.setDate(departure.getDate()+1);
  const sent=new Date(),arrhesDue=new Date(sent);arrhesDue.setDate(arrhesDue.getDate()+10);
  const soldeDue=new Date(arrival);soldeDue.setDate(soldeDue.getDate()-7);if(soldeDue<sent)soldeDue.setTime(sent.getTime());
  const df=d=>d.toLocaleDateString("fr-FR");
  const paragraphs=[
    "LA CHAMBRE DE SIMONE","CONTRAT DE RESERVATION - SEJOUR AVEC EXPERIENCE IMMERSIVE","",
    "PROPRIETAIRE : Aurelien DANGLARD, 4 rue des Bauches - 44120 VERTOU",
    "Telephone : 06 67 62 51 05 | lachambredesimone@gmail.com",
    "Hebergement : 4 rue des Bauches - 44120 VERTOU","","1. IDENTITE DU CLIENT",
    "Nom et prenom : "+x.name,"Adresse : "+(x.address||"Non renseignee"),"Telephone : "+(x.phone||"Non renseigne"),"E-mail : "+x.email,"",
    "2. DETAILS DU SEJOUR","Arrivee : "+frDate(x.arrival_date),"Depart : "+df(departure),
    "Duree : 1 nuit | Voyageurs : 2 personnes",
    "Formule : nuit a La Chambre de Simone avec experience immersive, aperitif dinatoire et petit-dejeuner.","",
    "3. PRIX ET MODALITES DE PAIEMENT","Prix total du sejour : "+euro(total),
    "Arrhes (30 %) : "+euro(arrhes)+" - a verser au plus tard le "+df(arrhesDue),
    "Solde (70 %) : "+euro(solde)+" - a regler au plus tard le "+df(soldeDue),
    "Les arrhes sont a verser dans un delai maximal de 10 jours a compter de l'envoi du contrat.",
    "Le solde est a regler au plus tard une semaine avant l'arrivee.",
    "Moyens de paiement : cheque, Wero ou virement bancaire. Les coordonnees de paiement",
    "seront communiquees avec le present contrat ou sur demande.",
    "La reservation est definitivement confirmee apres reception des arrhes et confirmation",
    "ecrite du proprietaire. A defaut de versement dans le delai indique, la date pourra etre liberee.","",
    "4. TAXE DE SEJOUR","La taxe de sejour n'est pas comprise dans le prix. Elle est due par chaque personne majeure,",
    "pour chaque nuitee, selon le tarif en vigueur fixe par Nantes Metropole. Elle sera collectee",
    "par le proprietaire a l'arrivee et reversee a la collectivite.","",
    "5. ANNULATION ET REPORT","Annulation par le client : les arrhes versees restent acquises au proprietaire.",
    "Annulation par le proprietaire : sauf force majeure ou disposition legale contraire,",
    "le proprietaire restitue au client le double des arrhes recues.",
    "Non-presentation : les arrhes restent acquises ; aucun paiement complementaire du solde",
    "ne sera exige.",
    "Report : en cas d'impossibilite exceptionnelle, le proprietaire peut proposer un report,",
    "sous reserve de l'accord du client. Si le client accepte, les arrhes sont reportees sans frais.",
    "A defaut d'accord, les regles legales applicables a l'annulation par le proprietaire s'appliquent.",
    "Toute annulation ou demande de report doit etre notifiee par e-mail.","",
    "6. ENGAGEMENT DES PARTIES","Le client accepte les conditions du present contrat. Toute modification du sejour doit",
    "faire l'objet d'un accord ecrit entre les parties.","",
    "Fait a : .............................................   Le : .............................................","",
    "Signature du client (precedee de « Lu et approuve ») :",
    "","",
    "Signature du proprietaire :","","",
    "Contrat genere le "+df(sent)+". Verifier les informations et echeances avant signature."
  ];
  const lines=paragraphs.flatMap(p=>{if(!p)return [""];const out=[];while(p.length>88){let cut=p.lastIndexOf(" ",88);if(cut<40)cut=88;out.push(p.slice(0,cut));p=p.slice(cut).trimStart();}out.push(p);return out;});
  const pages=[];for(let i=0;i<lines.length;i+=48)pages.push(lines.slice(i,i+48));
  const objects=[];const add=s=>{objects.push(s);return objects.length;};
  const catalog=add(""),pagesId=add(""),font=add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"),pageIds=[];
  for(const pageLines of pages){
    let stream="BT\n/F1 10 Tf\n48 794 Td\n14 TL\n";
    for(const line of pageLines)stream+="<"+cp1252Hex(line)+"> Tj T*\n";
    stream+="ET";
    const streamId=add("<< /Length "+stream.length+" >>\nstream\n"+stream+"\nendstream");
    const pageId=add("<< /Type /Page /Parent "+pagesId+" 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 "+font+" 0 R >> >> /Contents "+streamId+" 0 R >>");
    pageIds.push(pageId);
  }
  objects[catalog-1]="<< /Type /Catalog /Pages "+pagesId+" 0 R >>";
  objects[pagesId-1]="<< /Type /Pages /Kids ["+pageIds.map(n=>n+" 0 R").join(" ")+"] /Count "+pageIds.length+" >>";
  let pdf="%PDF-1.4\n",offsets=[0];
  for(let i=0;i<objects.length;i++){offsets.push(pdf.length);pdf+=(i+1)+" 0 obj\n"+objects[i]+"\nendobj\n";}
  const xref=pdf.length;pdf+="xref\n0 "+(objects.length+1)+"\n0000000000 65535 f \n";
  for(let i=1;i<offsets.length;i++)pdf+=String(offsets[i]).padStart(10,"0")+" 00000 n \n";
  pdf+="trailer\n<< /Size "+(objects.length+1)+" /Root "+catalog+" 0 R >>\nstartxref\n"+xref+"\n%%EOF";
  return Uint8Array.from(Array.from(pdf,ch=>ch.charCodeAt(0)&255));
}
async function sendAcceptanceEmail(x,env) {
  if(!env.RESEND_API_KEY||!env.EMAIL_FROM)return "not_configured";
  const total=stayPrice(x.arrival_date),arrhes=Math.round(total*.30*100)/100;
  const pdf=makeContractPdf(x),binary=Array.from(pdf,b=>String.fromCharCode(b)).join(""),attachment=btoa(binary);
  try {
    const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({
      from:env.EMAIL_FROM,to:[x.email],subject:"Votre réservation à La Chambre de Simone - contrat et arrhes",
      html:"<p>Bonjour "+String(x.name).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))+",</p><p>Nous avons le plaisir de vous confirmer que votre demande pour le <strong>"+frDate(x.arrival_date)+"</strong> est acceptée.</p><p>Vous trouverez en pièce jointe votre contrat personnalisé. Pour finaliser la réservation, merci de nous retourner le contrat signé et de régler les arrhes de 30 %, soit <strong>"+euro(arrhes)+"</strong>, dans le délai indiqué sur le contrat.</p><p>Les moyens de paiement sont précisés dans le contrat.</p><p>Bien cordialement,<br>La Chambre de Simone</p>",
      attachments:[{filename:"Contrat-La-Chambre-de-Simone.pdf",content:attachment}]
    })});
    if(!response.ok){console.error("Resend acceptance email failed; HTTP status:",response.status);return "failed";}
    return "sent";
  }catch(error){console.error("Resend acceptance email request failed.");return "failed";}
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
    const reservation = await env.DB.prepare("SELECT * FROM reservations WHERE id=?").bind(id).first();
    const emailStatus = reservation ? await sendAcceptanceEmail(reservation, env) : "failed";
    return json({ ok: true, email_status: emailStatus });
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
    if (path === "/api/admin/contract.pdf" && request.method === "GET") {
      if (!await authorized(request, env)) return json({ error: "Non autorisé." }, 401);
      if (!env.DB) return json({ error: "Base de données non configurée." }, 503);
      const id = url.searchParams.get("id") || "";
      if (!id || id.length > 100) return json({ error: "Réservation introuvable." }, 400);
      const reservation = await env.DB.prepare("SELECT * FROM reservations WHERE id=?").bind(id).first();
      if (!reservation || !["accepted", "confirmed"].includes(reservation.status)) return json({ error: "Le contrat PDF est disponible uniquement pour une réservation acceptée ou confirmée." }, 404);
      const pdf = makeContractPdf(reservation);
      return new Response(pdf, { status: 200, headers: { "content-type": "application/pdf", "content-disposition": "inline; filename=\\"Contrat-La-Chambre-de-Simone.pdf\\"", "cache-control": "no-store" } });
    }
    if (path === "/api/admin/reservations" && ["GET", "POST"].includes(request.method)) return adminReservations(request, env);
    if (path === "/api/admin/session" && request.method === "DELETE") {
      if (!sameOrigin(request)) return json({ error: "Origine de requête invalide." }, 403);
      return new Response(null, { status: 204, headers: { "set-cookie": "simone_admin=; HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=0" } });
    }
    if (path.startsWith("/api/")) return json({ error: "Route API introuvable." }, 404);
    return env.ASSETS.fetch(request);
  }
};
