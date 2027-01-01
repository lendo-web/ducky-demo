import init,{browser_step} from './veil_client.js?v=iris2'

let db, account, generation=0, queue=Promise.resolve()
export const state=()=>account?.result.view
export const epoch=()=>generation
export const vaultSize=()=>account.result.vault.length
export function lock(){generation++;account=null}

export async function start(){
  if(location.protocol!=='https:'||!crypto.subtle)throw Error('HTTPS')
  await init({module_or_path:'./veil_client_bg.wasm?v=iris2'})
  const r=indexedDB.open('ducky',1)
  r.onupgradeneeded=()=>r.result.createObjectStore('vault')
  db=await new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=no})
  return Boolean(await read())
}
function read(){
  return new Promise((ok,no)=>{
    const q=db.transaction('vault').objectStore('vault').get('device')
    q.onsuccess=()=>ok(q.result);q.onerror=no
  })
}
function write(a,result){
  return new Promise((ok,no)=>{
    const tx=db.transaction('vault','readwrite',{durability:'strict'})
    const store=tx.objectStore('vault')
    const q=store.get('device')
    tx.oncomplete=ok
    tx.onabort=()=>no(Error('storage'))
    q.onsuccess=()=>{
      if(a!==account||(q.result?.version??0)!==a.version){tx.abort();return}
      store.put({version:a.version+1,salt:a.salt,vault:result.vault},'device')
    }
  })
}
export async function unlock(pass,creating,name,email){
  const g=generation
  const row=await read()
  if(creating===Boolean(row)||pass.trim().length<14)throw Error('credential')
  const salt=row?.salt??crypto.getRandomValues(new Uint8Array(16))
  const material=await crypto.subtle.importKey('raw',new TextEncoder().encode(pass),'PBKDF2',false,['deriveBits'])
  const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt,iterations:600000,hash:'SHA-256'},material,256)
  if(g!==generation||account)throw Error('stale')
  const key=btoa(String.fromCharCode(...new Uint8Array(bits)))
  new Uint8Array(bits).fill(0)
  const a=account={key,salt,version:row?.version??0,result:{vault:row?.vault}}
  try{
    if(creating){
      for(const command of [{op:'create',server:location.origin},{op:'registered',mailbox:crypto.randomUUID()}]){
        a.result=JSON.parse(browser_step(JSON.stringify({key,command,vault:a.result.vault})))
      }
      await change({op:'profile',name,email})
      await change({op:'settings',preferences:{...a.result.view.preferences,accent:'orange'}})
    }else{
      const result=JSON.parse(browser_step(JSON.stringify({key,command:{op:'open'},vault:row.vault})))
      const p=result.view.profile
      if(!name||![p.name,p.email].some(v=>v.toLowerCase()===name.toLowerCase()))throw Error('credential')
      a.result=result
      await change({op:'open'})
    }
  }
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
    const signal=result.signal
    delete result.signal
    a.result=result
    return signal
  })
  queue=job.catch(()=>{})
  return job
}
