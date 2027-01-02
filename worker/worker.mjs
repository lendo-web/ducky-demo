import { DurableObject } from 'cloudflare:workers'

const origin='https://lendo-web.github.io'
const ttl=12*60*60*1000
const headers={
  'Access-Control-Allow-Origin':origin,
  'Access-Control-Allow-Methods':'POST, OPTIONS',
  'Access-Control-Allow-Headers':'Authorization, Content-Type',
  'Access-Control-Max-Age':'600',
  'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff'
}
const reply=(status,data={})=>Response.json(data,{status,headers})
const secretPattern=/^[0-9a-f]{32}$/
const hash=async text=>btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','')
const codePattern=/^[A-Za-z0-9_-]{43}$/
const cardPattern=/^[A-Za-z0-9_-]{40,8192}$/
const identity=/^[0-9a-f-]{36}$/
const offerValid=x=>x&&identity.test(x.from)&&cardPattern.test(x.card)&&(!x.to||identity.test(x.to))
const deadline=10*60*1000

export default {
  async fetch(req,env){
    if(new URL(req.url).pathname!='/v1')return reply(404)
    if(req.headers.get('Origin')!==origin)return reply(403)
    if(req.method==='OPTIONS')return new Response(null,{status:204,headers})
    if(req.method!=='POST')return reply(405)
    if(!secretPattern.test(env.DUCKY_ACCESS))return reply(503)
    const auth=req.headers.get('Authorization')||''
    const enc=new TextEncoder()
    if(!/^Bearer [0-9a-f]{32}$/.test(auth))return reply(401)
    const admin=crypto.subtle.timingSafeEqual(enc.encode(auth.slice(7)),enc.encode(env.DUCKY_ACCESS))
    const who=await hash(auth.slice(7))
    const registry=env.INBOX.get(env.INBOX.idFromName('directory'))
    const size=Number(req.headers.get('Content-Length'))
    if(!size||size>1200300)return reply(413)
    let msg
    try{msg=await req.json()}catch{return reply(400)}
    if(!msg||typeof msg!=='object')return reply(400)
    if(['start','claim','finish','wait','cancel','approve'].includes(msg.op)){
      if(size>28000)return reply(413)
      if(msg.op==='start'&&await hash(JSON.stringify(msg.offer))!==msg.code)return reply(400)
      const result=await registry.register(msg.op,who,admin,msg)
      return reply(result.status,result)
    }
    if(!admin){const {status}=await registry.register('auth',who,false,{});if(status!==200)return reply(status)}
    if(!msg||typeof msg.topic!=='string'||!/^dky_[A-Za-z0-9_-]{32}$/.test(msg.topic))return reply(400)
    const {op,body,ids}=msg
    if(!['put','get','remove'].includes(op))return reply(400)
    if(op==='put'&&(typeof body!=='string'||!/^[A-Za-z0-9_-]{40,1200000}$/.test(body)))return reply(400)
    if(op==='remove'&&(!Array.isArray(ids)||!ids.length||ids.length>8||ids.some(x=>typeof x!=='string'||!/^[-a-f0-9]{36}$/.test(x))))return reply(400)
    try{
      const box=env.INBOX.get(env.INBOX.idFromName(msg.topic))
      const result=await box.exchange(op,body??null,ids??null)
      return reply(result.full?429:200,result)
    }catch{return reply(503)}
  }
}

export class Inbox extends DurableObject {
  constructor(ctx,env){
    super(ctx,env)
    this.sql=ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS guests(token TEXT PRIMARY KEY)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS invitations(code TEXT PRIMARY KEY, owner TEXT, guest TEXT, offer TEXT, answer TEXT, ends INTEGER)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS q(id TEXT PRIMARY KEY, hash TEXT UNIQUE, payload TEXT NOT NULL, expires INTEGER NOT NULL)')
  }
  async register(op,who,admin,msg){
    const sql=this.sql
    const now=Date.now()
    sql.exec('DELETE FROM invitations WHERE ends<=?',now)
    const authorized=admin||sql.exec('SELECT 1 FROM guests WHERE token=?',who).toArray().length>0
    if(op==='auth')return {status:authorized?200:sql.exec('SELECT 1 FROM invitations WHERE guest=?',who).toArray().length?425:401}
    if(!codePattern.test(msg.code))return {status:400}
    if(op==='start'){
      if(!authorized||!offerValid(msg.offer))return {status:403}
      const ends=now+deadline
      sql.exec('DELETE FROM invitations WHERE owner=? AND guest IS NULL',who)
      sql.exec('INSERT INTO invitations(code,owner,offer,ends) VALUES(?,?,?,?)',msg.code,who,JSON.stringify(msg.offer),ends)
      if(!await this.ctx.storage.getAlarm())await this.ctx.storage.setAlarm(ends)
      return {status:200,ends}
    }
    const row=sql.exec('SELECT * FROM invitations WHERE code=?',msg.code).toArray()[0]
    if(!row)return {status:410}
    if(op==='claim'){
      if(row.guest&&row.guest!==who)return {status:410}
      const offer=JSON.parse(row.offer)
      if(!identity.test(msg.from)||msg.from===offer.from||(offer.to&&offer.to!==msg.from))return {status:403}
      sql.exec('UPDATE invitations SET guest=? WHERE code=?',who,msg.code)
      return {status:200,offer}
    }
    if(op==='finish'&&row.guest===who){
      if(!offerValid(msg.answer)||!cardPattern.test(msg.answer.welcome||'')&&!JSON.parse(row.offer).to)return {status:400}
      sql.exec('UPDATE invitations SET answer=? WHERE code=? AND answer IS NULL',JSON.stringify(msg.answer),msg.code)

      return {status:200}
    }
    if(!authorized||who!==row.owner)return {status:403}
    if(op==='wait')return {status:200,answer:JSON.parse(row.answer)}
    if(op==='approve'&&row.answer){
      sql.exec('INSERT OR IGNORE INTO guests(token) VALUES(?)',row.guest)
      return {status:200}
    }
    if(op==='cancel'){
      sql.exec('DELETE FROM invitations WHERE code=?',msg.code)
      return {status:200}
    }
    return {status:400}
  }
  purge(){this.sql.exec('DELETE FROM q WHERE expires<=?',Date.now())}
  async alarm(){
    this.purge()
    this.sql.exec('DELETE FROM invitations WHERE ends<=?',Date.now())
    const next=this.sql.exec('SELECT MIN(t) AS t FROM (SELECT MIN(expires) AS t FROM q UNION ALL SELECT MIN(ends) FROM invitations)').one().t
    if(next)await this.ctx.storage.setAlarm(next)
  }
  async exchange(op,body,ids){
    const digest=op==='put'?await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body)):null
    this.purge()
    if(op==='get'){
      const items=[]
      let bytes=0
      for(const row of this.sql.exec('SELECT id,payload AS message FROM q ORDER BY rowid LIMIT 8')){
        bytes+=row.message.length
        if(bytes>1450000)break
        items.push(row)
      }
      return {items}
    }
    if(op==='remove'){
      for(const id of ids)this.sql.exec('DELETE FROM q WHERE id=?',id)
      return {ok:true}
    }
    const hash=btoa(String.fromCharCode(...new Uint8Array(digest)))
    const found=this.sql.exec('SELECT id FROM q WHERE hash=?',hash).toArray()[0]
    if(found)return found
    const {n,bytes}=this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(length(payload)),0) AS bytes FROM q').one()
    if(n>=128||bytes+body.length>12000000)return {full:true}
    const id=crypto.randomUUID(),expires=Date.now()+ttl
    this.sql.exec('INSERT INTO q VALUES(?,?,?,?)',id,hash,body,expires)
    if(!n)await this.ctx.storage.setAlarm(expires)
    return {id}
  }
}
