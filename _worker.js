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

async function sendRequestAcknowledgement({name,email,date},env) {
  if(!env.RESEND_API_KEY||!env.EMAIL_FROM)return "not_configured";
  const safeName=String(name).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  try {
    const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({
      from:env.EMAIL_FROM,to:[email],subject:"Nous avons bien reçu votre demande - La Chambre de Simone",
      html:"<p>Bonjour "+safeName+",</p><p>Nous avons bien reçu votre demande de réservation pour le <strong>"+frDate(date)+"</strong>.</p><p>Votre date est réservée temporairement pendant 24 heures, dans l’attente de notre réponse. Cette demande ne constitue pas encore une confirmation définitive du séjour.</p><p>Nous reviendrons vers vous dès que possible.</p><p>Bien cordialement,<br>La Chambre de Simone</p>"
    })});
    if(!response.ok){console.error("Resend customer acknowledgement failed; HTTP status:",response.status);return "failed";}
    return "sent";
  }catch(error){console.error("Resend customer acknowledgement request failed.");return "failed";}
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
  const acknowledgementStatus = await sendRequestAcknowledgement({name,email,date},env);
  return json({ ok: true, acknowledgement_status: acknowledgementStatus, message: "Votre demande a bien été transmise. La date est réservée temporairement pendant 24 heures, dans l'attente de notre réponse." }, 201);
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
  const signatureBase64 = "REPLACE_WITH_SIGNATURE_BASE64";
  const total=stayPrice(x.arrival_date),arrhes=Math.round(total*.30*100)/100,solde=Math.round((total-arrhes)*100)/100;
  const arrival=new Date(x.arrival_date+"T12:00:00"),departure=new Date(arrival);departure.setDate(departure.getDate()+1);
  const sent=new Date(),arrhesDue=new Date(sent);arrhesDue.setDate(arrhesDue.getDate()+10);
  const soldeDue=new Date(arrival);soldeDue.setDate(soldeDue.getDate()-7);if(soldeDue<sent)soldeDue.setTime(sent.getTime());
  const df=d=>d.toLocaleDateString("fr-FR");
  const rose=[0.50,0.35,0.40], pale=[0.97,0.94,0.95], ink=[0.20,0.18,0.19], muted=[0.42,0.38,0.39], line=[0.82,0.78,0.79];
  const pages=[],newPage=()=>{const p={ops:[],y:790};pages.push(p);return p;};let page=newPage();
  const color=(c)=>c.map(v=>v.toFixed(3)).join(" ");
  const txt=(s,x,y,size=9,bold=false,col=ink)=>page.ops.push("BT /F"+(bold?"2":"1")+" "+size+" Tf "+color(col)+" rg 1 0 0 1 "+x+" "+y+" Tm <"+cp1252Hex(s)+"> Tj ET");
  const rect=(x,y,w,h,fill,stroke=line)=>{page.ops.push(color(fill)+" rg "+x+" "+y+" "+w+" "+h+" re f");page.ops.push(color(stroke)+" RG 0.6 w "+x+" "+y+" "+w+" "+h+" re S");};
  const rule=(x1,y1,x2,y2,col=line)=>page.ops.push(color(col)+" RG 0.6 w "+x1+" "+y1+" m "+x2+" "+y2+" l S");
  const wrap=(s,max=90)=>{const words=String(s).split(/\s+/),out=[];let row="";for(const word of words){const test=row?row+" "+word:word;if(test.length>max&&row){out.push(row);row=word;}else row=test;}if(row)out.push(row);return out;};
  const paragraph=(s,{size=8.5,bold=false,col=ink,max=112,leading=12,indent=0}={})=>{for(const row of wrap(s,max)){if(page.y<65){page=newPage();}txt(row,42+indent,page.y,size,bold,col);page.y-=leading;}page.y-=3;};
  const heading=(n,title)=>{if(page.y<100)page=newPage();page.y-=3;txt(n+"  "+title.toUpperCase(),42,page.y,11,true,rose);page.y-=9;rule(42,page.y,553,page.y,rose);page.y-=16;};
  const table=(rows,widths,{font=8.4,rowH=23,firstFill=pale}={})=>{
    const totalW=widths.reduce((a,b)=>a+b,0);
    for(const row of rows){
      const cells=row.map((v,i)=>wrap(v,Math.max(12,Math.floor(widths[i]/4.6))));
      const n=Math.max(...cells.map(a=>a.length)),h=Math.max(rowH,n*10+10);
      if(page.y-h<55){page=newPage();}
      let x=42;
      for(let i=0;i<row.length;i++){
        rect(x,page.y-h,widths[i],h,i===0?firstFill:[1,1,1]);
        const lines=cells[i],startY=page.y-(h-(lines.length*10))/2-9;
        lines.forEach((lineText,j)=>txt(lineText,x+6,startY-j*10,font,i===0,ink));
        x+=widths[i];
      }
      page.y-=h;
    }
    page.y-=8;
  };
  // Elegant first-page heading, matching the earlier contract's rose-powder identity.
  txt("LA CHAMBRE DE SIMONE",105,page.y,20,true,rose);page.y-=20;
  txt("Contrat de réservation – Séjour avec expérience immersive",112,page.y,9,false,muted);page.y-=25;
  table([
    ["PROPRIÉTAIRE","Aurélien DANGLARD"],
    ["Adresse","4 rue des Bauches – 44120 VERTOU"],
    ["Téléphone / e-mail","06 67 62 51 05 · lachambredesimone@gmail.com"],
    ["Adresse de l’hébergement","4 rue des Bauches – 44120 VERTOU"]
  ],[128,383],{rowH:22,font:8.5});
  heading("1.","Identité du client");
  table([
    ["Nom et prénom",x.name||""],
    ["Adresse",x.address||""],
    ["Téléphone",x.phone||""],
    ["Adresse e-mail",x.email||""]
  ],[128,383],{rowH:23});
  heading("2.","Détails du séjour");
  table([
    ["Arrivée",frDate(x.arrival_date),"Départ",df(departure)],
    ["Nombre de nuits","1","Voyageurs","2 personnes"],
    ["Formule","Une nuit à La Chambre de Simone avec expérience immersive, apéritif dînatoire et petit-déjeuner."]
  ],[95,165,80,169],{rowH:25,font:8.2});
  heading("3.","Prix du séjour et modalités de paiement");
  paragraph("Le tarif pour deux personnes comprend l’hébergement pour une nuit, l’expérience immersive, l’apéritif dînatoire et le petit-déjeuner.",{size:8.2,max:116});
  table([
    ["Prix total du séjour",euro(total)],
    ["Arrhes de 30 %",euro(arrhes)],
    ["Solde restant dû (70 %)",euro(solde)],
    ["Date limite de versement des arrhes",df(arrhesDue)],
    ["Date limite de paiement du solde",df(soldeDue)]
  ],[340,171],{rowH:22,font:8.5});
  paragraph("Les arrhes, correspondant à 30 % du montant total du séjour, sont à verser dans un délai maximal de 10 jours à compter de l’envoi du présent contrat. Le solde de 70 % est à régler au plus tard une semaine avant l’arrivée.",{size:8.1,max:118,leading:11});
  paragraph("Moyens de paiement : chèque, Wero ou virement bancaire. Les coordonnées nécessaires au paiement seront communiquées avec le présent contrat ou sur demande.",{size:8.1,max:118,leading:11});
  paragraph("La réservation est définitivement confirmée après réception des arrhes et confirmation écrite du propriétaire. À défaut de versement dans le délai indiqué, le propriétaire pourra remettre la date à la réservation.",{size:8.1,max:118,leading:11});
  heading("4.","Taxe de séjour");
  paragraph("La taxe de séjour n’est pas comprise dans le prix du séjour. Elle est due par chaque personne majeure, pour chaque nuitée, conformément au tarif en vigueur fixé par Nantes Métropole. Elle sera collectée par le propriétaire à l’arrivée des voyageurs et reversée à la collectivité.",{size:8.1,max:118,leading:11});
  heading("5.","Conditions d’annulation et de report");
  table([
    ["Annulation par le client","Les arrhes versées restent acquises au propriétaire et ne sont pas remboursées."],
    ["Annulation par le propriétaire","Sauf cas de force majeure ou disposition légale contraire, le propriétaire restitue au client le double des arrhes reçues."],
    ["Non-présentation du client","En l’absence d’arrivée et sans annulation préalable, les arrhes restent acquises au propriétaire. Aucun paiement complémentaire du solde ne sera exigé."]
  ],[145,366],{rowH:34,font:8.1});
  paragraph("Report du séjour : en cas d’impossibilité exceptionnelle d’assurer le séjour aux dates convenues, le propriétaire pourra proposer au client un report à une date ultérieure, sous réserve de son accord. En cas d’acceptation, les arrhes déjà versées seront intégralement reportées sur la nouvelle réservation, sans frais supplémentaires. Si aucun accord de report n’est trouvé, les règles légales applicables à l’annulation par le propriétaire s’appliqueront.",{size:8,max:118,leading:10});
  paragraph("Toute annulation ou demande de report doit être notifiée par écrit (e-mail).",{size:8.1,max:118,leading:11});
  heading("6.","Engagement des parties");
  paragraph("Le client déclare avoir pris connaissance des conditions du présent contrat et les accepter. Le propriétaire s’engage à mettre l’hébergement à disposition aux dates convenues et selon la formule décrite. Toute modification du séjour devra faire l’objet d’un accord écrit entre les parties.",{size:8.1,max:118,leading:11});
  if(page.y<150)page=newPage();
  page.y-=5;txt("Fait à ................................................",42,page.y,8.5,false,ink);txt("Le ................................................",310,page.y,8.5,false,ink);page.y-=22;
  txt("Signature du client",42,page.y,8.5,true,ink);txt("Signature du propriétaire",310,page.y,8.5,true,ink);page.y-=13;
  txt("(précédée de la mention « Lu et approuvé »)",42,page.y,7.5,false,muted);page.y-=50;
  rule(42,page.y,250,page.y,line);rule(310,page.y,553,page.y,line);
  page.ops.push("q 105 0 0 54 375 "+(page.y+3)+" cm /Sig Do Q");
  page.y-=20;
  paragraph("Contrat généré le "+df(sent)+".",{size:7.3,col:muted,max:120,leading:9});
  // Page numbers and understated footer.
  pages.forEach((p,i)=>{p.ops.push("0.70 0.66 0.67 RG 0.5 w 42 38 m 553 38 l S");p.ops.push("BT /F1 7 Tf 0.48 0.44 0.45 rg 1 0 0 1 42 25 Tm <"+cp1252Hex("La Chambre de Simone – Contrat de réservation")+"> Tj ET");p.ops.push("BT /F1 7 Tf 0.48 0.44 0.45 rg 1 0 0 1 515 25 Tm <"+cp1252Hex("Page "+(i+1)) +"> Tj ET");});
  const objects=[],add=s=>{objects.push(s);return objects.length;};
  const catalog=add(""),pagesId=add(""),font=add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"),fontBold=add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const signatureBinary=atob(signatureBase64);
  const signatureId=add("<< /Type /XObject /Subtype /Image /Width 1602 /Height 826 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length "+signatureBinary.length+" >>\nstream\n"+signatureBinary+"\nendstream");
  const pageIds=[];
  for(const p of pages){
    const stream=p.ops.join("\n");
    const streamId=add("<< /Length "+stream.length+" >>\nstream\n"+stream+"\nendstream");
    const pageId=add("<< /Type /Page /Parent "+pagesId+" 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 "+font+" 0 R /F2 "+fontBold+" 0 R >> /XObject << /Sig "+signatureId+" 0 R >> >> /Contents "+streamId+" 0 R >>");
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
      return new Response(pdf, { status: 200, headers: { "content-type": "application/pdf", "content-disposition": "inline; filename=Contrat-La-Chambre-de-Simone.pdf", "cache-control": "no-store" } });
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
