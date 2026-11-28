const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
const enc=new TextEncoder();
async function sign(value,secret){const key=await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const sig=new Uint8Array(await crypto.subtle.sign("HMAC",key,enc.encode(value)));return btoa(String.fromCharCode(...sig)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}
export async function onRequestGet({request,env}) {
 const raw=request.headers.get("Cookie")||"";
 const token=raw.split(";").map(x=>x.trim()).find(x=>x.startsWith("simone_admin="))?.slice(13);
 if(!token||!env.SESSION_SECRET)return json({authenticated:false},401);
 const [exp,sig]=token.split(".");
 if(!/^\d+$/.test(exp||"")||Number(exp)<Math.floor(Date.now()/1000)||!sig)return json({authenticated:false},401);
 const expected=await sign(exp,env.SESSION_SECRET);
 if(sig!==expected)return json({authenticated:false},401);
 return json({authenticated:true});
}
export async function onRequestDelete(){return new Response(null,{status:204,headers:{"set-cookie":"simone_admin=; HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=0"}});}
