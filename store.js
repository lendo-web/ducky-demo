import init,{browser_step} from './veil_client.js?v=courier1'

const slots=['device','alternate','persona1','persona2','persona3']
let db, account, generation=0, queue=Promise.resolve()
export const state=()=>account?.result.view
export const epoch=()=>generation
export const vaultSize=()=>account.result.vault.length
export function lock(){generation++;account=null}

export async function start(){
  if(location.protocol!=='https:'||!crypto.subtle)throw Error('HTTPS')
  await init({module_or_path:'./veil_client_bg.wasm?v=courier1'})
  const r=indexedDB.open('ducky',1)
  r.onupgradeneeded=()=>r.result.createObjectStore('vault')
  db=await new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=no})
  return (await Promise.all(slots.map(read))).some(Boolean)
}
function read(slot){
  return new Promise((ok,no)=>{
    const q=db.transaction('vault').objectStore('vault').get(slot)
    q.onsuccess=()=>ok(q.result);q.onerror=no
  })
}
function write(a,result){
  return new Promise((ok,no)=>{
    const tx=db.transaction('vault','readwrite',{durability:'strict'})
    const store=tx.objectStore('vault')
    const q=store.get(a.slot)
    tx.oncomplete=ok
    tx.onabort=()=>no(Error('storage'))
    q.onsuccess=()=>{
      if(a!==account||(q.result?.version??0)!==a.version){tx.abort();return}
      store.put({version:a.version+1,salt:a.salt,vault:result.vault},a.slot)
    }
  })
}
async function derive(pass,salt){
  if(pass.trim().length<14)throw Error('credential')
  const material=await crypto.subtle.importKey('raw',new TextEncoder().encode(pass),'PBKDF2',false,['deriveBits'])
  const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt,iterations:600000,hash:'SHA-256'},material,256)
  const key=btoa(String.fromCharCode(...new Uint8Array(bits)))
  new Uint8Array(bits).fill(0)
  return key
}
async function fresh(slot,pass,name,email){
  const salt=crypto.getRandomValues(new Uint8Array(16))
  const key=await derive(pass,salt)
  let result={}
  const step=command=>{result=JSON.parse(browser_step(JSON.stringify({key,command,vault:result.vault})))}
  step({op:'create',server:location.origin})
  step({op:'registered',mailbox:crypto.randomUUID()})
  step({op:'profile',name,email})
  step({op:'settings',preferences:{...result.view.preferences,accent:'blue'}})
  return {slot,key,salt,version:0,result}
}
export async function enroll(currentPass,secondPass,alias=null){
  const a=account
  if(!a||a.slot!=='device'||currentPass===secondPass)throw Error('credential')
  if(await derive(currentPass,a.salt)!==a.key||await derive(secondPass,a.salt)===a.key)throw Error('credential')
  const {name,email}=a.result.view.profile
  const rows=await Promise.all(slots.map(read))
  const slot=alias===null?'alternate':slots.find((slot,i)=>i>=2&&!rows[i])
  if(!slot||(alias!==null&&(!/^[a-z0-9_]{3,32}$/i.test(alias)||alias.toLowerCase()===name.toLowerCase())))throw Error('alias')
  for(const row of rows.slice(1)){
    if(!row)continue
    const key=await derive(secondPass,row.salt)
    try{browser_step(JSON.stringify({key,command:{op:'open'},vault:row.vault}))}
    catch{continue}
    throw Error('credential')
  }
  const next=await fresh(slot,secondPass,alias??name,alias===null?email:'')
  if(a!==account||document.hidden)throw Error('stale')
  await new Promise((ok,no)=>{
    const tx=db.transaction('vault','readwrite',{durability:'strict'})
    const store=tx.objectStore('vault')
    tx.oncomplete=ok
    tx.onabort=()=>no(Error('unavailable'))
    const check=store.get(a.slot)
    check.onsuccess=()=>{
      if(a!==account||check.result?.version!==a.version||document.hidden){tx.abort();return}
      // add is deliberately atomic and never replaces an existing profile.
      store.add({version:1,salt:next.salt,vault:next.result.vault},next.slot)
    }
  })
}
export async function unlock(pass,creating,name,email){
  const g=generation
  const rows=await Promise.all(slots.map(read))
  if(creating===rows.some(Boolean)||!name||account)throw Error('credential')
  let a
  if(creating){
    a=await fresh('device',pass,name,email)
  }else{
    for(const [i,row] of rows.entries()){
      if(!row)continue
      const key=await derive(pass,row.salt)
      let result
      try{result=JSON.parse(browser_step(JSON.stringify({key,command:{op:'open'},vault:row.vault})))}
      catch{continue}
      const p=result.view.profile
      if(![p.name,p.email].some(v=>v.toLowerCase()===name.toLowerCase()))continue
      if(a||result.view.server!==location.origin)throw Error('credential')
      a={slot:slots[i],key,salt:row.salt,version:row.version,result}
    }
  }
  if(!a||g!==generation||account||document.hidden)throw Error('credential')
  account=a
  try{await change({op:'open'})}
  catch(e){if(a===account)lock();throw e}
}
export function change(command){
  const a=account
  const job=queue.then(async()=>{
    if(!a||a!==account)throw Error('stale')
    if(a.result.session&&command.op!=='unlock'&&command.op!=='relock')command.session=a.result.session
    if(command.op==='relock')command={op:'open'}
    const expected=command.expected
    delete command.expected
    const result=JSON.parse(browser_step(JSON.stringify({command,key:a.key,vault:a.result.vault})))
    if(command.op==='pair'&&result.view.chats.at(-1).id!==expected)throw Error('identity')
    if(result.view.server!==location.origin)throw Error('origin')
    try{await write(a,result)}
    catch(e){
      if(a===account){lock();window.dispatchEvent(new Event('storagefailure'))}
      throw e
    }
    if(a!==account)throw Error('stale')
    a.version++
    const signal=command.op==='openspace'?result.space:result.signal
    delete result.space
    delete result.signal
    const expired=a.result.view.chats.some(c=>c.until&&!result.view.chats.some(n=>n.id===c.id))
    a.result=result
    if(expired)window.dispatchEvent(new Event('contactexpired'))
    return signal
  })
  queue=job.catch(()=>{})
  return job
}
