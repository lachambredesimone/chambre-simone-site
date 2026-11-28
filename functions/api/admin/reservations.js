import { onRequestGet as sessionCheck } from "./session.js";
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
async function authorized(context){const r=await sessionCheck(context);return r.status===200;}
export async function onRequestGet(context){
 if(!await authorized(context))return json({error:"Non autorisé."},401);
 if(!context.env.DB)return json({error:"Base de données non configurée."},503);
 const now=new Date().toISOString();
 await context.env.DB.prepare("UPDATE reservations SET status='expired',updated_at=? WHERE status='pending' AND hold_expires_at <= ?").bind(now,now).run();
 const {results}=await context.env.DB.prepare("SELECT * FROM reservations WHERE status IN ('pending','confirmed','blocked') ORDER BY arrival_date ASC").all();
 return json({reservations:results});
}
export async function onRequestPost(context){
 if(!await authorized(context))return json({error:"Non autorisé."},401);
 if(!context.env.DB)return json({error:"Base de données non configurée."},503);
 let body;try{body=await context.request.json();}catch{return json({error:"Requête invalide."},400);}
 const id=String(body.id||"");const action=String(body.action||"");
 if(action==="block"){
  const date=String(body.date||"");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return json({error:"Date invalide."},400);
  const now=new Date().toISOString();
  try{await context.env.DB.prepare("INSERT INTO reservations (id,name,email,arrival_date,status,created_at,updated_at) SELECT ?, 'Date bloquée', '', ?, 'blocked', ?, ? WHERE NOT EXISTS (SELECT 1 FROM reservations WHERE arrival_date=? AND status IN ('confirmed','blocked','pending'))").bind(crypto.randomUUID(),date,now,now,date).run();return json({ok:true});}catch{return json({error:"Cette date est déjà occupée."},409);}
 }
 if(!id||!["confirm","reject"].includes(action))return json({error:"Action invalide."},400);
 const status=action==="confirm"?"confirmed":"rejected";
 const result=await context.env.DB.prepare("UPDATE reservations SET status=?,hold_expires_at=NULL,updated_at=? WHERE id=? AND status='pending'").bind(status,new Date().toISOString(),id).run();
 if(!result.meta||result.meta.changes!==1)return json({error:"Cette demande n'est plus en attente."},409);
 return json({ok:true});
}
