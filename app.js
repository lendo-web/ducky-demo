import {start,unlock,enroll,change,state,epoch,lock,vaultSize} from './store.js?v=duckycf1'
// WebRTC handles DTLS-SRTP. Send SDP only through authenticated MLS events.
// One peer connection per endpoint. Non-trickle ICE keeps SDP atomic.
class DuckyPeer {
  constructor(send,update,iceServers=[],relayOnly=false){
    this.send=send
    this.update=update
    this.config={iceServers,iceTransportPolicy:relayOnly?'relay':'all'}
    if(relayOnly&&!iceServers.some(s=>[].concat(s.urls).some(u=>/^turns?:/.test(u))))throw Error('TURN required')
  }
  incoming(event){
    if(this.call||event.action!=='offer')return false
    this.call=event.call
    this.video=event.video
    this.offer=event.sdp
    this.deadline=Date.now()+45000
    this.timer=setTimeout(()=>this.end(),45000)
    return true
  }
  signal(action,sdp=''){
    return this.send({kind:'call',action,sdp,video:this.video,call:this.call,sent:Math.floor(Date.now()/1000)})
  }
  async start(video,answer=false){
    if(this.pc||(!answer&&this.call)||(answer&&(!this.offer||Date.now()>this.deadline)))throw Error('Expired')
    if(!answer){
      this.call=crypto.randomUUID()
      this.video=video
      this.timer=setTimeout(()=>this.end(),60000)
    }
    const pc=this.pc=new RTCPeerConnection(this.config)
    pc.ontrack=e=>{
      if(this.pc!==pc)return
      this.remote??=new MediaStream()
      this.remote.addTrack(e.track)
      this.update('remote',this.remote)
    }
    pc.onconnectionstatechange=()=>{
      if(this.pc!==pc)return
      if(pc.connectionState==='connected'){
        clearTimeout(this.timer)
        this.update('connected')
      }
      if(pc.connectionState==='failed')this.end()
    }
    const stream=await navigator.mediaDevices.getUserMedia({
      audio:{echoCancellation:true,noiseSuppression:true},video:this.video?{facingMode:'user',width:{ideal:640}}:false
    })
    if(this.pc!==pc){stream.getTracks().forEach(t=>t.stop());return}
    this.local=stream
    for(const track of stream.getTracks())pc.addTrack(track,stream)
    this.update('local',stream)
    if(answer)await pc.setRemoteDescription({type:'offer',sdp:this.offer})
    await pc.setLocalDescription(answer?await pc.createAnswer():await pc.createOffer())
    if(pc.iceGatheringState!=='complete')await new Promise(resolve=>{
      const timeout=setTimeout(resolve,5500)
      pc.onicegatheringstatechange=()=>{
        if(pc.iceGatheringState==='complete'){clearTimeout(timeout);resolve()}
      }
    })
    if(this.pc!==pc)return
    const sdp=pc.localDescription.sdp
    if(!sdp.includes('a=candidate:'))throw Error('No route')
    if(this.config.iceTransportPolicy==='relay'&&sdp.split('\n').some(l=>l.startsWith('a=candidate:')&&!l.includes(' typ relay')))throw Error('Unexpected ICE path')
    await this.signal(answer?'answer':'offer',sdp)
  }
  async handle(event){
    if(!this.call||this.call!==event.call||event.video!==this.video)return
    if(event.action==='end')this.end(false)
    else if(event.action==='answer'&&this.pc?.signalingState==='have-local-offer'){
      await this.pc.setRemoteDescription({type:'answer',sdp:event.sdp})
    }
  }
  toggle(type){
    const tracks=this.local?.getTracks().filter(t=>t.kind===type)||[]
    for(const t of tracks)t.enabled=!t.enabled
    return tracks[0]?.enabled
  }
  async flip(){
    const old=this.local?.getVideoTracks()[0]
    if(!old)return
    const pc=this.pc
    const next=await navigator.mediaDevices.getUserMedia({video:{facingMode:{exact:old.getSettings().facingMode==='environment'?'user':'environment'}}})
    const track=next.getVideoTracks()[0]
    try{
      if(this.pc!==pc)throw Error('Ended')
      track.enabled=old.enabled
      await pc.getSenders().find(s=>s.track===old).replaceTrack(track)
      if(this.pc!==pc)throw Error('Ended')
      this.local.removeTrack(old); old.stop()
      this.local.addTrack(track)
      this.update('local',this.local)
    }catch(e){track.stop();throw e}
  }
  end(notify=true){
    clearTimeout(this.timer)
    const id=this.call
    try{if(id&&notify)Promise.resolve(this.signal('end')).catch(()=>{})}catch{}
    this.call=null
    const pc=this.pc; this.pc=null
    pc?.close()
    for(const stream of [this.local,this.remote])stream?.getTracks().forEach(t=>t.stop())
    this.local=this.remote=this.offer=null
    this.update('ended')
  }
}

const $=id=>document.getElementById(id)
const el=(tag,text,css)=>{const n=document.createElement(tag);n.textContent=text;if(css)n.className=css;return n}
const say=t=>$('note').textContent=t
const find=id=>state()?.chats.find(c=>c.id===id)
const current=()=>find(active)
const title=c=>c.id===state().mailbox?'Избранное':c.name
const pending=id=>deadlinePassed(find(id))?[]:state().outbox.filter(p=>p.recipient===id)
const me=()=>state().mailbox
const command=(op,fields={})=>change({op,...fields})
const modal=id=>{if(!$(id).open)$(id).showModal()}
const hide=(id,flag)=>$(id).hidden=flag
const field=$('composer').querySelector('textarea')
const send=$('composer').querySelector('[type=submit]')
let calls=false,searching=false,creating=false,active=null,contacts=false,chosen,mode='',timer,secretTimer,draftTimer,channel,pc,remote,call,failures=0,retry=0
let ackTimer,flight=null,chain=Promise.resolve(),editing=false
const error=()=>say('Не удалось выполнить действие. Проверьте данные и состояние чата.')
function click(id,fn){$(id).onclick=()=>Promise.resolve().then(fn).catch(error)}
function submit(id,fn){$(id).onsubmit=event=>{event.preventDefault();Promise.resolve().then(fn).catch(error)}}
function theme(v){
  const dark=v==='dark'||v==='oled'||(v==='system'&&matchMedia('(prefers-color-scheme:dark)').matches)
  document.body.className=v==='oled'?'dark oled':dark?'dark':'light'
}
theme('system')
function gate(){
  $('intro').textContent=creating?'Создайте профиль. Имя и почта останутся на этом устройстве.':'Откройте личное хранилище'
  $('loginName').placeholder=creating?'Имя · латиница, цифры, _':'Имя пользователя или почта'
  $('pass').autocomplete=creating?'new-password':'current-password'
  $('enter').textContent=creating?'Создать профиль':'Войти'
  hide('confirm',!creating);hide('email',!creating);hide('login',false)
}
function closeAll(){
  clearTimeout(timer);clearTimeout(secretTimer);clearTimeout(draftTimer)
  closeWhispers();dropVoice();clearPlayers();discardClip();endCall(false);disconnect();lock()
  // Replace the document so old DOM listeners and WebAssembly state are released.
  document.body.replaceChildren()
  location.reload()
}
let deadlineIdle=0
function idlePassed(){
  return state()&&deadlineIdle&&Date.now()>=deadlineIdle&&call?.peer?.pc?.connectionState!=='connected'
}
function resetIdle(){
  if(state())deadlineIdle=Date.now()+(prefs().idle||180)*1000
  clearTimeout(timer)
  if(state())timer=setTimeout(()=>{if(call?.peer?.pc?.connectionState==='connected')resetIdle();else closeAll()},(prefs().idle||180)*1000)
}
window.addEventListener('storagefailure',closeAll)
window.addEventListener('pagehide',()=>{if(state()){closeWhispers();dropVoice();clearPlayers();discardClip();disconnect();lock();document.body.replaceChildren()}})
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
for(const e of ['pointerdown','keydown','input','wheel','touchmove'])document.addEventListener(e,event=>{
  if(idlePassed()){
    event.stopImmediatePropagation()
    closeAll()
  }else if(!document.hidden)resetIdle()
},{capture:true,passive:true})
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&idlePassed())return closeAll()
  document.body.classList.toggle('covered',document.hidden)
  if(document.hidden){
    closeWhispers();quietAudio();dropVoice();clearSpace();$('ghost').close();$('ghostForm').reset()
    if(state()?.privacy.maximum)return closeAll()
    collapseClip();endCall(true)
    for(const v of document.querySelectorAll('.disc video'))v.pause()
    discardClip();resetPicture()
    $('filter').value=''
    if(current()?.protected)home().catch(closeAll)
    $('phrase').reset()
    $('login').reset()
  }
})
let curtain=null
document.addEventListener('touchstart',e=>{
  curtain=state()&&e.touches.length===2?Array.from(e.touches,t=>({id:t.identifier,x:t.clientX,y:t.clientY})):null
},{capture:true,passive:true})
document.addEventListener('touchmove',e=>{
  if(!curtain||e.touches.length!==2||!state())return
  if(curtain.every(start=>{
    const t=Array.from(e.touches).find(t=>t.identifier===start.id)
    return t&&t.clientY-start.y>=65&&Math.abs(t.clientX-start.x)<55
  })){
    curtain=null;closeAll()
  }
},{capture:true,passive:true})
document.addEventListener('keydown',e=>{
  if(state()&&e.ctrlKey&&e.shiftKey&&e.code==='KeyL'){e.preventDefault();closeAll()}
},true)
click('lock',closeAll)
submit('login',async()=>{
  if($('enter').disabled||Date.now()<retry)return say('Подождите несколько секунд перед следующей попыткой.')
  const name=$('loginName').value.trim().replace(/^@/,'')
  const pass=$('pass').value
  if(creating&&(!/^[A-Za-z0-9_]{3,32}$/.test(name)||pass!==$('confirm').value||pass.trim().length<14))return say('Нужны имя из 3–32 символов и два одинаковых пароля от 14 символов.')
  $('enter').disabled=true
  try{
    await unlock(pass,creating,name,$('email').value.trim())
    creating=false;failures=retry=0
    $('login').reset();hide('gate',true)
    document.querySelector('header').hidden=false
    appearance()
    if(state().ack)await command('acked',{receipt:state().ack})
    if(document.hidden)return closeAll()
    resetIdle();await home()
  }catch{
    if(state())return closeAll()
    retry=Date.now()+Math.min(30000,400*2**failures++)
    say(creating?'Проверьте имя, почту и доступ к данным сайта.':'Проверьте имя или почту и пароль.')
  }finally{$('enter').disabled=false}
})
const scratchID='00000000-0000-0000-0000-000000000000'
const localOnly=id=>id===me()||id===scratchID
const strictPrefs={previews:false,files_only:true,reject_calls:true,shield:true,idle:30}
const prefs=()=>state().privacy.maximum?{...state().preferences,...strictPrefs}:state().preferences
for(const kind of ['Ghost','Persona'])click('new'+kind,()=>{
  const persona=kind==='Persona'
  $('personaName').hidden=!persona
  $('personaName').required=persona
  $('ghostTitle').textContent='Ducky '+kind
  $('ghostIntro').textContent=persona?'До трёх дополнительных личностей из основного профиля. Для каждой задайте отдельный пароль. Заблокируйте Ducky, войдите с новым именем и пригласите контакты заново. Имя локальное. IP и устройство могут связать личности.':'То же имя или почта, другой пароль. Второй профиль получает собственные ключи и чаты. Вход через блокировку.'
  $('enroll').textContent=persona?'Создать личность':'Создать второй профиль'
  $('ghostForm').reset();$('ghostError').textContent=''
  modal('ghost')
})
$('ghost').onclose=()=>$('ghostForm').reset()
submit('ghostForm',async()=>{
  if($('enroll').disabled)return
  const first=$('primaryPass').value,second=$('otherPass').value
  if(second!==$('repeatPass').value||second===first){
    $('ghostError').textContent='Пароли профилей должны различаться. Повторите второй пароль точно.'
    return
  }
  $('enroll').disabled=true
  $('ghostError').textContent='Создание профиля…'
  try{
    await enroll(first,second,$('personaName').hidden?null:$('personaName').value.trim())
    $('ghost').close()
    $('prefError').textContent='Профиль создан. Заблокируйте Ducky и войдите с новым паролем.'
  }catch{$('ghostError').textContent='Не удалось создать профиль. Проверьте имя, пароли и лимит профилей. Создание доступно из основного профиля.'}
  finally{$('ghostForm').reset();$('enroll').disabled=false}
})
$('maximum').onchange=async()=>{
  const maximum=$('maximum').checked
  const warning=maximum?'Прямая связь и звонки отключатся. Обмен останется только через файлы и коды. Блокировка через 30 секунд и при сворачивании. Копирование и предпросмотр текста отключатся. Срок новых сообщений, включая Избранное, ограничится сутками. Копии и очередь могут сохраниться. Включить?':'Вернуть прежние настройки соединений, копирования и блокировки? Предпросмотр текста останется выключен. Уже назначенные таймеры сохранятся.'
  if(!confirm(warning)){options();return}
  $('account').inert=true
  try{
    if(maximum){
      disconnect();output=outputPeer=null
      $('incoming').value=$('out').value=''
    }
    await command('policy',{privacy:{...state().privacy,maximum,relay:maximum}})
    if(maximum&&document.hidden)return closeAll()
    $('prefError').textContent='';appearance()
  }catch{$('prefError').textContent='Не удалось изменить режим'}
  finally{if(state()){options();$('account').inert=false}}
}

function appearance(){
  const p=prefs()
  theme(p.theme)
  document.body.dataset.accent=p.accent
  for(const key of ['compact','large'])document.body.classList.toggle(key,p[key])
  resetIdle()
}
matchMedia('(prefers-color-scheme:dark)').addEventListener('change',()=>{if(state())appearance()})
const switches=['release_send','idle','previews','files_only','shield','reject_calls','theme','accent','compact','large']
function options(){
  $('maximum').checked=state().privacy.maximum
  const p=prefs()
  $('privacyReport').replaceChildren()
  for(const [label,value] of [
    ['Обмен',p.files_only?'Только файлы и коды':'Прямая связь разрешена'],
    ['Текст в списке',p.previews?'Разрешён':'Скрыт'],
    ['Копирование',p.shield?'Ограничено':'Кроме секретных чатов'],
    ['Уход со страницы',state().privacy.maximum?'Блокировка':'Скрытие содержимого'],
    ['Фото','Пересборка в JPEG'],
    ['Хранилище','В этом браузере']
  ]){
    const line=el('div','')
    line.append(el('span',label),el('b',value))
    $('privacyReport').append(line)
  }
  for(const k of Object.keys(strictPrefs))$(k).disabled=state().privacy.maximum
  for(const k of switches){
    const input=$(k)
    if(input.type==='checkbox')input.checked=prefs()[k]
    else input.value=prefs()[k]||(k==='idle'?180:'')
  }
  $('idleHelp').textContent='Через '+({30:'30 секунд',60:'1 минуту',180:'3 минуты',300:'5 минут'})[$('idle').value]+' бездействия Ducky закроет чаты и попросит пароль для входа. Во время разговора таймер приостановлен.'
  const lab=find(scratchID)
  $('scratch').textContent=lab?'Открыть тестовый чат':'Создать тестовый чат'
  hide('erase',!lab)
}
for(const k of switches)$(k).onchange=async e=>{
  const input=e.target
  const value=input.type==='checkbox'?input.checked:k==='idle'?Number(input.value):input.value
  if(k==='files_only'&&value&&pc&&!confirm('Отключить прямую связь и удалить текущий код обмена из окна?')){options();return}
  const panel=$('account')
  panel.inert=true
  try{
    await command('settings',{preferences:{...state().preferences,[k]:value}})
    if(k==='files_only'&&value){
      disconnect()
      output=outputPeer=null
      $('out').value=$('incoming').value=''
    }
    appearance();$('prefError').textContent=''
  }catch{$('prefError').textContent='Не удалось сохранить'}
  finally{panel.inert=false;if(state())options()}
}
const pages=[...document.querySelectorAll('#account [data-page]')]
let page=''
function showPage(next=''){
  $('prefError').textContent=''
  page=next
  $('prefTitle').textContent=pages.find(b=>b.dataset.page===page)?.textContent.trim()||'Настройки'
  if(page==='personal')$('prefTitle').textContent='Мой профиль'
  hide('directory',!!page);hide('prefBack',!page)
  for(const p of document.querySelectorAll('.subpage'))p.hidden=p.id!==page
  $('prefScroll').scrollTop=0
}
for(const btn of pages)btn.onclick=()=>showPage(btn.dataset.page)
click('prefBack',()=>showPage())
click('secureNow',closeAll)
$('optionSearch').oninput=()=>{
  const q=$('optionSearch').value.trim().toLowerCase()
  for(const b of pages)b.hidden=!(b.textContent+$(b.dataset.page).textContent).toLowerCase().includes(q)
  $('secureNow').hidden=!$('secureNow').textContent.toLowerCase().includes(q)
  for(const g of document.querySelectorAll('#directory .bundle'))g.hidden=!g.querySelector('button:not([hidden])')
  hide('noPref',!!$('directory').querySelector('button:not([hidden])'))
}
click('profile',()=>{
  const p=state().profile
  $('filter').value=''
  $('who').textContent=$('userName').textContent='@'+p.name
  $('mail').textContent=p.email||'Почта не указана'
  $('usage').textContent=(vaultSize()/1048576).toFixed(2)+' МБ на этом устройстве'
  $('pubkey').textContent=state().identity
  $('optionSearch').value='';$('optionSearch').oninput()
  options();showPage()
  hide('home',true);document.querySelector('header').hidden=true
  hide('account',false)
  for(const b of document.querySelectorAll('footer button'))b.classList.toggle('active',b.id==='profile')
})
let edge
$('account').addEventListener('touchstart',e=>{edge=e.touches[0]},{passive:true})
$('account').addEventListener('touchend',e=>{
  const end=e.changedTouches[0]
  if(page&&edge?.clientX<38&&end.clientX-edge.clientX>72&&Math.abs(end.clientY-edge.clientY)<44)showPage()
  edge=null
},{passive:true})
click('trychat',()=>$('scratch').click())
click('scratch',async()=>{
  if(!find(scratchID))await command('scratch',{enabled:true})
  hide('account',true)
  calls=contacts=false
  await openChat(scratchID)
})
click('erase',async()=>{
  if(!confirm('Удалить тестовый чат со всей историей? Вернуть можно только пустой чат.'))return
  await command('scratch',{enabled:false})
  options();list()
})
for(const event of ['copy','cut','dragstart','contextmenu'])$('messages').addEventListener(event,e=>{
  if(current()?.protected||current()?.dial||prefs().shield)e.preventDefault()
})

// Encode prefixes of the negotiated fingerprints for display only.
// Matrix emoji ordering. No additional key exchange or authentication protocol.
const alphabet='🐶 🐱 🦁 🐎 🦄 🐷 🐘 🐰 🐼 🐓 🐧 🐢 🐟 🐙 🦋 🌷 🌳 🌵 🍄 🌏 🌙 ☁️ 🔥 🍌 🍎 🍓 🌽 🍕 🎂 ❤️ 😀 🤖 🎩 👓 🔧 🎅 👍 ☂️ ⌛ ⏰ 🎁 💡 📕 ✏️ 📎 ✂️ 🔒 🔑 🔨 ☎️ 🏁 🚂 🚲 ✈️ 🚀 🏆 ⚽ 🎸 🎺 🔔 ⚓ 🎧 📁 📌'.split(' ')
function showFingerprints(pc){
  const descriptions=[pc.currentLocalDescription,pc.currentRemoteDescription]
  if(descriptions[0]?.type==='answer')descriptions.reverse()
  const full=descriptions.map((d,i)=>{
    if(d?.type!==(i?'answer':'offer'))throw Error('description')
    const values=new Set([...d.sdp.matchAll(/^a=fingerprint:sha-256 ((?:[0-9a-f]{2}:){31}[0-9a-f]{2})\r?$/gim)].map(m=>m[1].toUpperCase()))
    if(values.size!==1)throw Error('fingerprint')
    return [...values][0]
  })
  const rows=full.map(fp=>{
    const bits=fp.split(':').slice(0,6).map(h=>parseInt(h,16).toString(2).padStart(8,'0')).join('')
    return bits.slice(0,42).match(/.{6}/g).map(b=>alphabet[parseInt(b,2)]).join(' ')
  })
  $('symbols').textContent=rows.join('\n')
  $('fingerprints').textContent=full.join('\n\n')
  hide('verification',false)
}
let picture=null
function resetPicture(){
  if(picture?.url)URL.revokeObjectURL(picture.url)
  $('photoOnce').checked=false
  picture=null;$('sample').removeAttribute('src');$('filephoto').value=''
  $('photo').close()
}
$('photo').onclose=resetPicture

$('filephoto').onchange=async()=>{
  const file=$('filephoto').files[0],id=active
  if(!file||!id)return
  const task=picture={id}
  let img
  try{
    if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>16000000)throw Error()
    img=await createImageBitmap(file)
    if(img.width*img.height>40000000)throw Error()
    const canvas=document.createElement('canvas')
    const scale=Math.min(1,1280/Math.max(img.width,img.height))
    canvas.width=Math.max(1,Math.round(img.width*scale));canvas.height=Math.max(1,Math.round(img.height*scale))
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height)
    for(const q of [.86,.68,.48]){
      task.blob=await new Promise(ok=>canvas.toBlob(ok,'image/jpeg',q))
      if(task.blob?.size<=635000)break
    }
    if(!task.blob||task.blob.size>635000)throw Error()
    if(picture!==task||active!==id||document.hidden)return
    $('sample').src=task.url=URL.createObjectURL(task.blob)
    $('pictureNote').textContent='JPEG · '+canvas.width+' × '+canvas.height+' · '+(effectiveTTL(current())?'Исчезнет через '+$('ttl').querySelector('[value="'+effectiveTTL(current())+'"]').textContent.toLowerCase():'Без таймера')+'. Получатель может сохранить копию.'
    $('sendphoto').disabled=false;modal('photo')
  }catch{if(task===picture){resetPicture();say('Выберите фото JPEG, PNG или WebP меньшего размера.')}}
  finally{img?.close()}
}
click('sendphoto',async()=>{
  const task=picture
  if(!task?.blob||active!==task.id)return
  const once=$('photoOnce').checked
  $('sendphoto').disabled=true
  try{
    const data=await encodeBlob(task.blob)
    if(task!==picture||active!==task.id)return
    await command('send',{id:task.id,text:'Фото',whisper:once?'once':null,clip:{mime:'image/jpeg',data}})
    resetPicture();render();pump()
  }catch{$('pictureNote').textContent='Не удалось отправить фото.';$('sendphoto').disabled=false}
})
async function encodeBlob(blob){
  const bytes=new Uint8Array(await blob.arrayBuffer())
  let raw=''
  for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192))
  return btoa(raw)
}

let archived=false,voiceTask=null
const deadlinePassed=c=>!!c?.until&&c.until<=Date.now()/1000
function limit(c){
  return c.dial===2?3600:c.dial||state().privacy.maximum?86400:0
}
function refreshDial(){
  const c=current()
  $('dial').value=c.dial
  $('dial').querySelector('[value="2"]').disabled=!c.protected
  $('dialNote').textContent=[
    'Приватная — без текста в списке, с ограничением копирования и открытием медиа по касанию. Срок до суток. Для секретной сначала скройте чат по фразе.',
    'Медиа по касанию, текст в списке скрыт, копирование ограничено. Новые сообщения живут до суток. Для секретной нужен скрытый чат.',
    'Вход по фразе. Медиа по касанию, без звонков. Новые сообщения живут до часа. Чтобы снять фразу, смените уровень.'
  ][c.dial]
  hide('timerLabel',localOnly(c.id))
  $('contactTimer').value=c.until?'active':'0'
  $('endNote').textContent=c.until?'Контакт и локальная очередь удалятся '+new Date(c.until*1000).toLocaleString('ru')+'.':''
  $('unprotect').disabled=c.dial===2
  for(const item of $('ttl').options)item.disabled=!!limit(c)&&(!+item.value||+item.value>limit(c))
  $('ttl').value=effectiveTTL(c)
}
for(const key of ['contactTimer','dial'])$(key).onchange=async()=>{
  const id=active,value=Number($(key).value)
  const isTimer=key==='contactTimer'
  if(isTimer&&value&&!confirm('По истечении срока Ducky удалит контакт, историю и неотправленные пакеты из этого профиля и заблокирует вкладку. Для новой связи понадобится приглашение. Копии собеседника и выгруженные файлы сохранятся. Продолжить?')){
    refreshDial();return
  }
  $('settings').inert=true
  try{
    await command(isTimer?'contacttimer':'dial',isTimer?{id,seconds:value}:{id,level:value})
    if(active===id){collapseClip();render()}
  }catch{error()}
  finally{
    $('settings').inert=false
    if(active===id&&current())refreshDial()
  }
}
window.addEventListener('contactexpired',closeAll)
click('archiveList',()=>{archived=!archived;$('filter').value='';list()})
click('archiveChat',async()=>{
  await command('archive',{id:active});$('settings').close();await home()
})
function swipe(node,onSwipe){
  let start,dx=0,drag=false
  node.addEventListener('touchstart',e=>{
    const p=e.touches[0]
    start=e.touches.length===1&&p.clientX>32&&!e.target.closest('button,input')?p:null
    dx=0;drag=false
  },{passive:true})
  node.addEventListener('touchmove',e=>{
    if(!start)return
    if(e.touches.length!==1){reset();return}
    const p=e.touches[0],x=p.clientX-start.clientX,y=p.clientY-start.clientY
    if(!drag&&Math.abs(y)>12&&Math.abs(y)>Math.abs(x)){reset();return}
    if(Math.abs(x)<10&&!drag)return
    if(e.cancelable)e.preventDefault()
    drag=true;dx=x
    if(!reduceMotion.matches)node.style.transform='translateX('+Math.max(-80,Math.min(80,x*.68))+'px)'
    node.classList.toggle('armed',Math.abs(x)>68)
  },{passive:false})
  function reset(){start=null;node.style.transform='';node.classList.remove('armed')}
  node.addEventListener('touchcancel',reset)
  node.addEventListener('touchend',e=>{
    const fire=start&&drag&&Math.abs(dx)>68
    reset()
    if(fire){
      if(e.cancelable)e.preventDefault()
      Promise.resolve(onSwipe(dx<0)).catch(error)
    }
  },{passive:false})
}
function quietAudio(){
  for(const a of document.querySelectorAll('.spoken audio'))a.pause()
}
function waveform(canvas,values,ratio=0){
  const g=canvas.getContext('2d'),h=canvas.height,step=canvas.width/values.length
  g.clearRect(0,0,canvas.width,h)
  g.lineWidth=step*.55;g.lineCap='round'
  const mark=Math.max(0,Math.min(1,ratio||0))
  const ink=g.createLinearGradient(0,0,canvas.width,0)
  ink.addColorStop(mark,'#168bf3');ink.addColorStop(mark,'#8094ab')
  g.strokeStyle=ink
  for(let i=0;i<values.length;i++){
    const half=Math.max(1,Math.min(.44,values[i])*h),x=(i+.5)*step
    g.beginPath();g.moveTo(x,h/2-half);g.lineTo(x,h/2+half);g.stroke()
  }
}
function showVoice(row,url,sealed,clip,id){
  row.classList.remove('clip');row.classList.add('spoken')
  const bar=el('div','','soundbar'),play=el('button',''),a=el('audio',''),seek=el('input',''),time=el('small','')
  const wave=el('canvas',''),track=el('div','','soundtrack')
  wave.width=320;wave.height=60
  seek.type='range';seek.min=0;seek.max=1000;seek.value=0
  seek.setAttribute('aria-label','Перемотать голосовое')
  play.setAttribute('aria-label','Воспроизвести голосовое')
  track.append(wave,seek);bar.append(play,track,time,a);row.append(bar)
  bar.onclick=bar.onkeydown=e=>e.stopPropagation()
  a.ducky={row,url,sealed,id,chat:active,audio:a}
  const points=clip.peaks.map(n=>n/510),hidden=new Float32Array(40)
  let frame
  const total=()=>Number.isFinite(a.duration)&&a.duration>0?a.duration:clip.duration_ms/1000
  const update=()=>{
    const covered=sealed&&!a.hasAttribute('src')
    const r=Math.min(1,a.currentTime/total())
    time.textContent=covered?'Закрыто':clock(a.paused&&!a.currentTime?Math.ceil(total()):a.currentTime)
    seek.disabled=!a.hasAttribute('src')||!Number.isFinite(a.duration)
    seek.value=Math.round(r*1000)
    waveform(wave,covered?hidden:points,r)
  }
  function draw(){
    if(!a.isConnected||a.paused)return
    update()
    if(!reduceMotion.matches)frame=requestAnimationFrame(draw)
  }
  function reset(){
    cancelAnimationFrame(frame);play.classList.remove('listening')
    play.setAttribute('aria-label','Воспроизвести голосовое')
  }
  a.dispose=()=>{a.pause();reset();a.removeAttribute('src');a.load()}
  a.onpause=reset
  a.onended=()=>{reset();if(sealed){a.removeAttribute('src');a.load()}else a.currentTime=0;update()}
  a.ontimeupdate=a.ondurationchange=update
  seek.oninput=()=>{if(Number.isFinite(a.duration))a.currentTime=a.duration*seek.value/1000}
  play.onclick=async()=>{
    if(!a.paused){a.pause();return}
    quietAudio();collapseClip()
    try{
      if(!a.hasAttribute('src'))a.src=url
      await a.play()
      if(document.hidden||!a.isConnected){a.pause();return}
      play.classList.add('listening');play.setAttribute('aria-label','Пауза')
      draw()
    }catch(e){reset();if(e.name!=='AbortError')say('Не удалось воспроизвести голосовое.')}
  }
  update()
}
function compactLevels(history){
  return Array.from({length:40},(_,i)=>{
    const start=Math.floor(i*history.length/40)
    const end=Math.max(start+1,Math.floor((i+1)*history.length/40))
    return Math.min(255,Math.round(Math.max(0,...history.slice(start,end))*510))
  })
}
function inputMeter(ctx,stream){
  const analyser=ctx.createAnalyser()
  analyser.fftSize=1024
  ctx.createMediaStreamSource(stream).connect(analyser)
  const samples=new Float32Array(analyser.fftSize)
  return ()=>{
    analyser.getFloatTimeDomainData(samples)
    let energy=0
    for(const n of samples)energy+=n*n
    return Math.min(.45,Math.pow(energy/samples.length,.31)*1.25)
  }
}
function endInput(t){
  if(t.started!=null){t.spent=elapsed(t);t.started=null}
  clearInterval(t.timer);cancelAnimationFrame(t.frame)
  if(t.rec&&t.rec.state!=='inactive')t.rec.stop()
  t.stream?.getTracks().forEach(track=>track.stop())
  if(t.ctx){t.ctx.close().catch(()=>{});t.ctx=null}
}
let press=null,pressTimer
const note=$('voiceNote')
function dropVoice(){
  clearTimeout(pressTimer);press=null
  const t=voiceTask;voiceTask=null
  if(!t)return
  $('previewSeek').oninput=null
  endInput(t)
  if(t.audio){t.audio.pause();URL.revokeObjectURL(t.audio.src)}
  for(const node of [$('composer'),$('thread'),$('chat').querySelector('.contact')])node.inert=false
  note.hidden=true;note.className=''
  $('voiceTitle').textContent=$('voiceHint').textContent=''
  $('levels').getContext('2d').clearRect(0,0,560,84)
  previews()
}
click('voiceCancel',dropVoice)
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&voiceTask)dropVoice()})
const mic=$('speak')
mic.oncontextmenu=e=>e.preventDefault()
mic.onpointerdown=e=>{
  if(!e.isPrimary||e.button!==0||voiceTask||mode||field.value)return
  press={x:e.clientX,y:e.clientY,id:e.pointerId,chat:active}
  mic.setPointerCapture(e.pointerId)
  pressTimer=setTimeout(()=>{
    if(press&&press.chat===active){press.started=true;startVoice(true)}
  },220)
}
mic.onclick=e=>{if(e.detail===0&&!voiceTask)startVoice(false)}
document.addEventListener('pointermove',e=>{
  if(!press||press.id!==e.pointerId)return
  const dx=press.x-e.clientX,dy=press.y-e.clientY
  if(dx>78&&dx>dy){dropVoice();return}
  if(!press.started||!voiceTask)return
  if(dy>65){
    press=null;voiceTask.held=false;note.classList.remove('held');$('composer').inert=true
    $('voiceHint').textContent='Без рук · квадрат — прослушать'
  }else if(!reduceMotion.matches){
    note.style.setProperty('--micX',-Math.max(0,dx)+'px')
    note.style.setProperty('--micY',-Math.max(0,dy)+'px')
  }
},true)
for(const event of ['pointerup','pointercancel'])document.addEventListener(event,e=>{
  if(!press||press.id!==e.pointerId)return
  const p=press;press=null;clearTimeout(pressTimer)
  if(event==='pointercancel'||p.chat!==active||p.x-e.clientX>78)return dropVoice()
  if(!p.started){startVoice(false);return}
  const t=voiceTask
  if(!t?.held||t.rec?.state!=='recording'||document.hidden)return dropVoice()
  t.auto=t.quick&&elapsed(t)>=.5
  endInput(t)
},true)
async function startVoice(held,once=false){
  if(!current()||current().locked||voiceTask||mode||field.value||call||capture||document.hidden)return
  quietAudio();collapseClip()
  const quick=held&&prefs().release_send&&!state().privacy.maximum&&!current().protected&&!current().dial
  hide('voiceOnceMark',!once)
  const t=voiceTask={id:active,spent:0,held,quick,once}
  previews()
  note.className=held?'held':''
  note.style.removeProperty('--pulse')
  note.style.removeProperty('--micX');note.style.removeProperty('--micY')
  $('voiceTitle').textContent='0:00,0'
  $('voiceHint').textContent='Доступ к микрофону…'
  for(const id of ['voicePause','voiceStop','voiceSend','voicePlay','previewSeek'])hide(id,true)
  $('voicePlay').setAttribute('aria-label','Слушать')
  $('voicePause').setAttribute('aria-label','Приостановить запись')
  $('voiceSend').disabled=false
  const levels=new Float32Array(48)
  waveform($('levels'),levels)
  note.hidden=false
  $('thread').inert=true;$('chat').querySelector('.contact').inert=true
  if(!held)$('composer').inert=true
  try{
    const mime=['audio/mp4','audio/webm;codecs=opus','audio/webm'].find(m=>MediaRecorder.isTypeSupported(m))
    if(!mime)throw Error()
    t.ctx=new AudioContext()
    await t.ctx.resume()
    if(voiceTask!==t)return
    const stream=await navigator.mediaDevices.getUserMedia({audio:true})
    if(t!==voiceTask||document.hidden){stream.getTracks().forEach(track=>track.stop());return}
    t.stream=stream
    const sample=inputMeter(t.ctx,stream),parts=[],history=[]
    let bytes=0
    const rec=t.rec=new MediaRecorder(stream,{mimeType:mime,audioBitsPerSecond:48000})
    rec.ondataavailable=e=>{
      bytes+=e.data.size;parts.push(e.data)
      if(bytes>540000&&rec.state!=='inactive')endInput(t)
    }
    rec.onerror=()=>{if(t===voiceTask){dropVoice();say('Ошибка записи микрофона.')}}
    rec.onstop=()=>{
      endInput(t)
      if(t!==voiceTask)return
      press=null;note.className='reviewing';$('composer').inert=true
      hide('voicePause',true);hide('voiceStop',true)
      if(!bytes||bytes>635000||elapsed(t)<.35){hide('voiceSend',true);$('voiceHint').textContent='Запишите заново, от 1 до 60 секунд.';return}
      t.peaks=compactLevels(history)
      t.duration_ms=Math.min(61000,Math.round(elapsed(t)*1000))
      t.blob=new Blob(parts,{type:mime.split(';')[0]})
      const shape=t.peaks.map(n=>n/510)
      t.audio=new Audio(URL.createObjectURL(t.blob))
      const seek=$('previewSeek'),a=t.audio
      function draw(){
        if(t!==voiceTask)return
        const pos=a.currentTime/(Number.isFinite(a.duration)&&a.duration>0?a.duration:t.spent)
        seek.value=Math.round(1000*pos)
        waveform($('levels'),shape,pos)
        $('voiceTitle').textContent=clock(a.paused&&!a.currentTime?Math.ceil(t.spent):a.currentTime)
        if(!a.paused&&!reduceMotion.matches)t.frame=requestAnimationFrame(draw)
      }
      a.onplay=()=>{if(t===voiceTask){note.classList.add('listening');$('voicePlay').setAttribute('aria-label','Пауза');draw()}}
      a.onpause=()=>{if(t===voiceTask){note.classList.remove('listening');$('voicePlay').setAttribute('aria-label','Слушать');cancelAnimationFrame(t.frame);draw()}}
      a.ontimeupdate=()=>{if(a.paused||reduceMotion.matches)draw()}
      a.ondurationchange=()=>{if(t===voiceTask)seek.disabled=!Number.isFinite(a.duration)}
      seek.disabled=true
      seek.oninput=()=>{if(Number.isFinite(a.duration))a.currentTime=a.duration*seek.value/1000}
      draw();$('voiceHint').textContent='Прослушайте перед отправкой'
      hide('voicePlay',false);hide('voiceSend',false);hide('previewSeek',false)
      if(t.auto)sendVoice()
    }
    rec.start(350);t.started=performance.now()
    hide('voiceStop',false);hide('voicePause',false);hide('voiceSend',false)
    $('voiceHint').textContent=t.held?'← Отмена · отпустите для '+(quick?'отправки':'прослушивания'):'Без рук · квадрат — прослушать'
    let envelope=0
    t.timer=setInterval(()=>{
      if(rec.state!=='recording')return
      envelope=Math.max(sample(),envelope*.83)
      history.push(envelope)
      levels.copyWithin(0,1);levels[47]=envelope
      if(!reduceMotion.matches){
        waveform($('levels'),levels,1)
        note.style.setProperty('--pulse',String(1+envelope*.7))
      }
      const time=elapsed(t)
      $('voiceTitle').textContent=clock(time)+','+Math.floor(time*10)%10
      if(time>=60)endInput(t)
    },40)
  }catch{if(t===voiceTask){dropVoice();say('Проверьте доступ к микрофону и поддержку аудиозаписи.')}}
}
click('voicePause',()=>{
  const t=voiceTask,rec=t.rec
  const pause=rec.state==='recording'
  if(pause){t.spent=elapsed(t);t.started=null;rec.pause()}
  else{t.started=performance.now();rec.resume()}
  note.classList.toggle('onPause',pause)
  $('voiceHint').textContent=pause?'Пауза · микрофон включён':'Без рук · квадрат — прослушать'
  $('voicePause').setAttribute('aria-label',pause?'Продолжить запись':'Приостановить запись')
})
click('voiceStop',()=>endInput(voiceTask))
click('voicePlay',async()=>{
  const a=voiceTask.audio
  if(a.paused)await a.play()
  else a.pause()
})
click('voiceSend',sendVoice)
async function sendVoice(){
  const t=voiceTask
  if(!t||active!==t.id||t.sending||document.hidden)return
  if(!t.blob){if(t.rec?.state!=='inactive'){t.auto=true;endInput(t)}return}
  $('voiceSend').disabled=t.sending=true;t.audio.pause()
  try{
    const data=await encodeBlob(t.blob)
    if(t!==voiceTask||document.hidden||active!==t.id)return
    await command('send',{id:t.id,text:'Голосовое сообщение',whisper:t.once?'once':null,clip:{mime:t.blob.type,data,peaks:t.peaks,duration_ms:t.duration_ms}})
    if(t===voiceTask)dropVoice()
    render();pump()
  }catch{
    if(t===voiceTask){$('voiceHint').textContent='Не отправлено. Проверьте очередь и память.';t.sending=$('voiceSend').disabled=false}
  }
}

// No payload is projected into a chat row. A consume result is released
// by store.change only after the version-checked IndexedDB commit.
let viewing=null
const viewer=$('whViewer'),openButton=$('whOpen')
click('attach',()=>{
  if(mode||field.value)return say('Сначала завершите текст сообщения.')
  if(!current()||current().locked||call||voiceTask||capture)return
  modal('attachMenu')
})
click('pickPhoto',()=>{$('attachMenu').close();$('filephoto').click()})
click('onceCircle',()=>{$('attachMenu').close();return openLens(true)})
click('onceVoice',()=>{$('attachMenu').close();return startVoice(false,true)})
function explainWhisper(){
  $('whHelp').textContent=($('whForm').elements.whMode.value==='hold'
    ?'Текст виден, пока получатель удерживает кнопку, до 30 секунд.'
    :'Текст исчезнет через 5 секунд после открытия.')+' Повторно открыть нельзя. Скриншоты возможны.'
}
$('whForm').onchange=explainWhisper
click('writeWhisper',()=>{
  $('attachMenu').close();$('whForm').reset();$('whError').textContent=''
  explainWhisper();modal('whEditor');$('whText').focus()
})
$('whEditor').onclose=()=>$('whForm').reset()
submit('whForm',async()=>{
  if($('whSubmit').disabled||!current()||document.hidden||!$('whEditor').open)return
  const text=$('whText').value.trim(),id=active
  if(!text)return
  $('whSubmit').disabled=true
  try{
    await command('send',{id,text,whisper:$('whForm').elements.whMode.value})
    $('whForm').reset();$('whEditor').close()
    if(id===active)render()
    pump()
  }catch{$('whError').textContent='Не отправлено. Проверьте память и очередь.'}
  finally{$('whSubmit').disabled=false}
})
function showWhisper(row,line){
  const label=({photo:'Фото',circle:'Кружок',voice:'Голосовое'})[line.media_kind]||'Whisper'
  const spent=line.spent,local=localOnly(active)
  const hint=spent?(line.mine&&!local?'Без локальной копии':'Уже открыто'):
    ({flash:'Открыть на 5 секунд',hold:'Читать удержанием',once:line.media_kind==='voice'?'Одно прослушивание':'Один просмотр'})[line.whisper]
  const item=el(spent?'div':'button','','whRow'+(spent?' spent':''))
  const name=el('span',label)
  name.append(el('small',hint));item.append(el('i',spent?'✓':'1'),name)
  if(!spent){
    item.onkeydown=e=>e.stopPropagation()
    item.onclick=e=>{e.stopPropagation();prepareWhisper(line,label,hint)}
  }
  row.append(item)
}
function closeWhispers(){
  $('attachMenu').close();$('whForm').reset();$('whEditor').close()
  endWhisper()
}
function endWhisper(){
  const v=viewing;viewing=null
  if(!v)return
  clearInterval(v.timer)
  if(v.media){
    v.media.pause();v.media.removeAttribute('src');v.media.load()
  }
  if(v.url)URL.revokeObjectURL(v.url)
  $('whContent').replaceChildren();$('whInfo').textContent=''
  viewer.close();previews()
}
viewer.oncancel=endWhisper
click('whDone',endWhisper)
window.addEventListener('blur',()=>{if(viewing)endWhisper()})
for(const ev of ['copy','cut','dragstart','contextmenu'])viewer.addEventListener(ev,e=>e.preventDefault())
function prepareWhisper(line,label,hint){
  if(viewing||document.hidden||!current()||current().locked)return
  viewing={id:active,message:line.id,kind:line.whisper,expires:line.expires}
  quietAudio();collapseClip();previews()
  $('whCaption').textContent=label
  $('whInfo').textContent=hint+'. После открытия повтор недоступен, даже при ошибке воспроизведения.'+
    (['voice','circle'].includes(line.media_kind)?' Включится звук.':'')
  openButton.textContent=line.whisper==='hold'?'Удерживайте для чтения':'Открыть один раз'
  openButton.hidden=false;openButton.disabled=false
  hide('whTime',true)
  modal('whViewer')
}
function valid(v){
  return v===viewing&&v.id===active&&!document.hidden&&viewer.open&&!idlePassed()&&
    (!v.expires||Date.now()<v.expires*1000)&&!deadlinePassed(current())
}
function countDown(v,ms){
  const start=performance.now(),bar=$('whTime')
  bar.hidden=false;bar.value=1
  v.timer=setInterval(()=>{
    const left=1-(performance.now()-start)/ms
    if(left<=0||!valid(v)){if(v===viewing)endWhisper();return}
    bar.value=left
  },50)
}
async function consumeWhisper(v){
  if(!v||v.busy||!valid(v))return
  v.busy=true
  if(v.kind!=='hold')openButton.disabled=true
  $('whInfo').textContent='Открываем…'
  try{
    const body=await command('consume',{id:v.id,message:v.message})
    if(active===v.id)render()
    if(v!==viewing)return
    if(!valid(v)||body?.whisper!==v.kind)return endWhisper()
    const host=$('whContent')
    $('whInfo').textContent=''
    if(v.kind==='hold')openButton.textContent='Отпустите, чтобы скрыть'
    else openButton.hidden=true
    if(v.kind!=='once'){
      host.append(el('p',body.text,'whText'))
      countDown(v,v.kind==='flash'?5000:30000)
      return
    }
    const {mime,data}=body.clip
    const bytes=Uint8Array.from(atob(data),s=>s.charCodeAt(0))
    v.url=URL.createObjectURL(new Blob([bytes],{type:mime}))
    const photo=mime==='image/jpeg',audio=mime.startsWith('audio/')
    const media=el(photo?'img':audio?'audio':'video','')
    media.draggable=false
    media.onerror=()=>{if(v===viewing){endWhisper();say('Ошибка формата. Повторное открытие недоступно.')}}
    if(photo){
      media.alt='Фото на один просмотр'
      media.src=v.url;host.append(media);countDown(v,30000)
      return
    }
    v.media=media
    media.playsInline=true;media.disableRemotePlayback=true;media.disablePictureInPicture=true
    media.onended=()=>{if(v===viewing)endWhisper()}
    media.src=v.url
    const control=el('button','Воспроизвести','whPlayback')
    media.onplaying=()=>{control.textContent='Пауза'}
    media.onpause=()=>{control.textContent='Продолжить'}
    control.onclick=()=>{
      if(!valid(v))return
      if(!media.paused)media.pause()
      else if(!media.ended)media.play().catch(()=>{$('whInfo').textContent='Не удалось начать воспроизведение.'})
    }
    if(audio)host.append(el('strong','Голосовое сообщение'))
    host.append(media,control)
    countDown(v,90000)
    await media.play().catch(()=>{if(valid(v))$('whInfo').textContent='Нажмите «Воспроизвести» для звука.'})
  }catch{
    if(v===viewing){endWhisper();say('Сообщение недоступно. Проверьте срок действия.')}
  }
}
openButton.onclick=()=>{if(viewing?.kind!=='hold')consumeWhisper(viewing)}
openButton.onpointerdown=e=>{
  if(!e.isPrimary||e.button!==0||viewing?.kind!=='hold'||viewing.busy)return
  openButton.setPointerCapture(e.pointerId);viewing.pointer=e.pointerId
  consumeWhisper(viewing)
}
for(const event of ['pointerup','pointercancel','lostpointercapture']){
  openButton.addEventListener(event,e=>{if(viewing?.pointer===e.pointerId)endWhisper()})
}
openButton.onkeydown=e=>{
  if(viewing?.kind==='hold'&&['Enter',' '].includes(e.key)){
    e.preventDefault()
    if(!e.repeat&&!viewing.busy){viewing.key=e.key;consumeWhisper(viewing)}
  }
}
openButton.onkeyup=e=>{if(viewing?.key===e.key)endWhisper()}
openButton.onblur=()=>{if(viewing?.key)endWhisper()}
// Only public contact material, authenticated MLS frames and transport credentials cross this boundary.
const courierJobs=new Map()
let courierBusy=false
const hostOK=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/
const randomKey=()=>crypto.randomUUID().replaceAll('-','')
function allowedMail(c){
  return !!(state()&&c?.group&&!c.locked&&!c.protected&&!c.dial&&!c.until&&!c.lifetime&&!prefs().files_only)
}
function mailJob(c){
  if(!courierJobs.has(c.id))courierJobs.set(c.id,{sent:new Map(),next:0,retry:0,note:''})
  return courierJobs.get(c.id)
}
function mailUI(c){
  const enabled=!!c.courier
  for(const k of ['mailSettings','mailSetup'])hide(k,!c.group||localOnly(c.id)||c.locked)
  $('mailSettings').textContent=$('mailSetup').textContent=enabled?'Автодоставка · Включена':'Связаться по коду'
  if(!enabled||online(c.id))return
  const job=mailJob(c),queue=pending(c.id)
  $('connect').textContent='Автодоставка · MLS ›'
  hide('delivery',!job.note&&!queue.length)
  $('deliveryTitle').textContent=job.note||(queue.every(e=>job.sent.has(e.packet))?'Ждём подтверждения':'Отправка…')
  $('deliveryDetail').textContent=job.note?'Очередь сохранена · Повторить':'Пакеты хранятся до 12 часов'
}
function showMail(){
  const c=current()
  if(!c?.group||localOnly(c.id))return
  if(!c.courier&&allowedMail(c))return easy()
  $('mailNote').textContent=c.courier?'Отключить доставку через '+c.worker[0]+'? Уже переданные пакеты останутся до получения или истечения срока.':'Нужен обычный чат без таймеров, скрытия, режима «Только файлы» и максимальной приватности.'
  hide('mailEnable',!c.courier)
  $('mailEnable').textContent='Отключить'
  modal('mailDialog')
}
click('mailSettings',showMail)
click('mailSetup',showMail)
click('delivery',()=>{
  if(!current()?.courier)return allowedMail(current())?easy():exchange()
  const job=mailJob(current())
  job.next=job.retry=0
  job.sent.clear()
  syncMail()
})
click('mailEnable',async()=>{
  courierJobs.get(active)?.controller?.abort()
  await command('courier',{id:active,enabled:false})
  courierJobs.delete(active)
  for(const k of ['mailDialog','exchange','settings'])$(k).close()
  render()
})
async function rpc([host,key],msg,ctrl=new AbortController()){
  if(!hostOK.test(host)||!/^[0-9a-f]{32}$/.test(key))throw Error('host')
  const timer=setTimeout(()=>ctrl.abort(),18000)
  try{
    const r=await fetch('https://'+host+'/v1',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify(msg),signal:ctrl.signal,credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',cache:'no-store'})
    if(!r.ok)throw Error(String(r.status))
    const reader=r.body.getReader(),decoder=new TextDecoder()
    let text='',total=0
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      total+=value.byteLength
      if(total>(msg.op==='get'?1500000:30000)){ctrl.abort();throw Error('size')}
      text+=decoder.decode(value,{stream:true})
    }
    return JSON.parse(text+decoder.decode())
  }finally{clearTimeout(timer)}
}
function mailError(e){
  return ({'401':'Проверьте код доступа к серверу','403':'Сервер отклонил подключение','410':'Код истёк или уже использован','425':'Ожидаем подтверждения собеседника','429':'Лимит очереди. Повторим позже','503':'Сервер не настроен или недоступен',host:'Проверьте адрес и код доступа',code:'Неверный код приглашения',name:'Введите имя контакта',policy:'Отключите режим «Только файлы» и максимальную приватность для подключения',peer:'Код предназначен другому контакту'})[e.message]||'Не удалось подключиться. Проверьте сеть и адрес сервера.'
}
function pauseMail(){for(const job of courierJobs.values())job.controller?.abort()}
window.addEventListener('pagehide',pauseMail)
document.addEventListener('visibilitychange',()=>{if(document.hidden)pauseMail()})
let round=0
async function syncMail(){
  if(!state()||document.hidden||courierBusy||idlePassed()||prefs().files_only)return
  const now=Date.now()
  const ready=state().chats.filter(c=>{
    if(!c.courier||!allowedMail(c)||online(c.id))return false
    const job=mailJob(c)
    return job.retry<=now&&(job.next<=now||pending(c.id).some(e=>(job.sent.get(e.packet)||0)<=now))
  })
  if(!ready.length)return
  const c=ready[round++%ready.length],job=mailJob(c),id=c.id,[inbox,outbox]=c.courier
  const ctrl=job.controller=new AbortController()
  const valid=()=>!ctrl.signal.aborted&&state()&&!document.hidden&&find(id)?.courier?.[0]===inbox&&allowedMail(find(id))&&!online(id)&&!idlePassed()
  const send=msg=>rpc(c.worker,msg,ctrl)
  courierBusy=true
  try{
    if(Date.now()>=job.next){
      job.next=Date.now()+(active===id?4500:14000)
      const {items}=await send({op:'get',topic:inbox})
      if(!Array.isArray(items)||items.length>8)throw Error('size')
      const ids=[]
      for(const item of items){
        if(!valid())return
        if(typeof item.message!=='string'||!/^[a-zA-Z0-9_-]{40,1200000}$/.test(item.message))continue
        let result
        try{result=await command('collect',{id,body:item.message})}
        catch{continue}
        if(!valid())return
        if(active===id&&current().unread)await command('read',{id})
        if(active===id||!active)render()
        if(!valid())return
        if(result?.answer)await send({op:'put',topic:outbox,body:result.answer})
        ids.push(item.id)
      }
      if(ids.length&&valid())await send({op:'remove',topic:inbox,ids})
      if(items.length===8&&ids.length)job.next=0
    }
    if(!valid())return
    const queue=pending(id)
    for(const packet of job.sent.keys())if(!queue.some(e=>e.packet===packet))job.sent.delete(packet)
    const e=queue.find(item=>(job.sent.get(item.packet)||0)<=Date.now())
    if(e){
      const result=await send({op:'put',topic:outbox,body:e.body})
      if(!result.id)throw Error('upload')
      job.sent.set(e.packet,Date.now()+12*3600000)
    }
    job.note=''
  }catch(e){
    if(state()&&!document.hidden&&!ctrl.signal.aborted||e.name==='AbortError'){
      job.note=mailError(e)
      job.retry=Date.now()+(e.message==='429'?60000:e.message==='425'?4000:15000)
    }
  }finally{
    job.controller=null;courierBusy=false
    if(state()&&current()?.id===id&&current()?.courier)mailUI(current())
  }
}
setInterval(syncMail,900)
// Pair over the existing OpenMLS KeyPackage/Welcome flow. The owner sends
// a single-use commitment over a trusted channel, never a Worker credential.
let linking=false,checking=false,claim=null,matchAnswer=null,inviteName=''
const digestText=async value=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))
const commitment=async value=>btoa(String.fromCharCode(...await digestText(JSON.stringify(value)))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','')
const fingerprint=async card=>Array.from((await digestText(card)).slice(0,8),x=>x.toString(16).padStart(2,'0')).join('').toUpperCase().match(/.{4}/g).join(' ')
const linkNote=text=>$('linkNote').textContent=text
function stageLink(stage){
  for(const k of ['easyMain','waitingBox','acceptBox','serverBox'])hide(k,k!==stage)
  $('easy').scrollTop=0
}
function linkAction(id,action){
  click(id,async()=>{
    if(linking)return
    linking=true;$(id).disabled=true
    try{
      if(prefs().files_only)throw Error('policy')
      await action()
    }catch(e){linkNote(mailError(e))}
    finally{linking=false;$(id).disabled=false}
  })
}
function easy(){
  const pending=state().invitation
  $('easyTitle').textContent=pending?'Приглашение':active?'Связаться':'Новый чат'
  $('easyName').value=inviteName
  hide('easyAlias',!!active&&!pending)
  $('easyMain').classList.toggle('guestFirst',!state().station)
  $('makeCode').textContent=state().station?'Создать приглашение':'Настроить свой сервер'
  hide('setupWorker',!state().station)
  linkNote(state().station?'Сервер · '+state().station[0]:'Сервер настраивает только тот, кто приглашает.')
  stageLink(pending?'waitingBox':'easyMain')
  if(pending)$('singleCode').value=state().station[0].slice(0,-12)+':'+pending
  modal('easy')
  if(pending)checkInvitation()
}
click('add',easy)
click('join',easy)
click('manualLink',()=>{$('easy').close();exchange()})
click('setupBack',easy)
function setup(){inviteName=$('easyName').value.trim();stageLink('serverBox');linkNote('Если у вас уже есть приглашение, нажмите «Назад» и вставьте его.')}
click('setupWorker',setup)
$('easy').onclose=()=>{
  for(const id of ['serverHost','serverKey','singleCode','easyCode','easyName'])$(id).value=''
  $('shortKey').textContent=$('acceptedName').value=''
  $('serverKey').type='password'
  claim=null;matchAnswer=null
}
async function copyValue(input){
  try{await navigator.clipboard.writeText(input.value);linkNote('Скопировано. Передавайте только доверенному получателю.')}
  catch{input.type='text';input.focus();input.select();linkNote('Скопируйте выделенный текст вручную.')}
}
click('genAccess',async()=>{
  const input=$('serverKey')
  if(!input.value)input.value=randomKey()
  await copyValue(input)
})
click('copyInvite',()=>copyValue($('singleCode')))
if(navigator.share){
  hide('shareInvite',false)
  click('shareInvite',async()=>{
    try{await navigator.share({text:$('singleCode').value})}
    catch(e){if(e.name!=='AbortError')linkNote('Скопируйте приглашение вручную.')}
  })
}
linkAction('saveServer',async()=>{
  const host=$('serverHost').value.trim().toLowerCase().replace(/^https:\/\//,'').replace(/\/$/,'')
  const worker=[host,$('serverKey').value.trim()]
  linkNote('Проверяем соединение…')
  const topic='dky_'+randomKey(),body=randomKey()+randomKey()
  const put=await rpc(worker,{op:'put',topic,body})
  const {items}=await rpc(worker,{op:'get',topic})
  if(items?.[0]?.message!==body||items[0].id!==put.id)throw Error('probe')
  await rpc(worker,{op:'remove',topic,ids:[put.id]})
  if(!$('easy').open)return
  await command('station',{worker})
  $('serverKey').value='';easy();linkNote('Сервер подключён. Создайте приглашение.')
})
linkAction('makeCode',async()=>{
  if(!state().station)return setup()
  inviteName=active?title(current()):$('easyName').value.trim()
  if(!inviteName)throw Error('name')
  if(active&&!allowedMail(current()))throw Error('policy')
  linkNote('Создаём приглашение…')
  await command('card')
  const offer={from:me(),card:state().card,to:active||null}
  const worker=state().station,code=await commitment(offer)
  await rpc(worker,{op:'start',code,offer})
  await command('station',{worker,invitation:code})
  easy()
})
async function revoke(){
  const worker=state().station,code=state().invitation
  if(!worker||!code)return
  try{await rpc(worker,{op:'cancel',code})}catch(e){if(e.message!=='410')throw e}
  await command('station',{worker})
  matchAnswer=null;inviteName='';easy()
}
linkAction('revokeInvite',revoke)
linkAction('rejectPeer',revoke)
async function finishLink(id){
  $('easy').close()
  for(const k of ['exchange','settings','mailDialog'])$(k).close()
  inviteName=''
  await openChat(id)
  syncMail()
}
linkAction('useCode',async()=>{
  const name=active?title(current()):$('easyName').value.trim()
  if(!name)throw Error('name')
  const parts=$('easyCode').value.trim().split(':')
  const host=parts[0]+'.workers.dev',code=parts[1]
  if(parts.length!==2||!hostOK.test(host)||!/^[a-zA-Z0-9_-]{43}$/.test(code))throw Error('code')
  if(claim?.code!==code||claim.worker[0]!==host)claim={code,worker:[host,randomKey()]}
  const {worker}=claim
  linkNote('Проверяем приглашение…')
  const {offer}=await rpc(worker,{op:'claim',code,from:me()})
  if(!offer||await commitment(offer)!==code)throw Error('code')
  const id=offer.from
  if((active&&active!==id)||(offer.to&&offer.to!==me())||localOnly(id))throw Error('peer')
  if(!claim.answer){
    if(offer.to?!allowedMail(find(id)):!!find(id))throw Error('peer')
    await command('card')
    if(!offer.to)await command('pair',{expected:id,card:offer.card,name,initiate:true,verified:true})
    claim.answer={from:me(),card:state().card,welcome:offer.to?null:pending(id)[0]?.body}
  }
  const answer=claim.answer
  await rpc(worker,{op:'finish',code,answer})
  if(!state().station)await command('station',{worker})
  await command('courier',{id,worker,enabled:true})
  await finishLink(id)
  if(!offer.to){
    $('peerPrint').textContent=await fingerprint(answer.card)
    modal('peerCheck')
  }
})
async function checkInvitation(){
  const code=state()?.invitation
  if(!code||checking||linking||matchAnswer||document.hidden||prefs().files_only||!$('easy').open)return
  checking=true
  try{
    const {answer}=await rpc(state().station,{op:'wait',code})
    if(!answer||!$('easy').open||state()?.invitation!==code)return
    if(active&&active!==answer.from)throw Error('peer')
    const known=find(answer.from)
    if(known&&!allowedMail(known))throw Error('policy')
    if(!!known===!!answer.welcome)throw Error('peer')
    matchAnswer=answer
    $('verifyPeer').textContent=known?'Подключить доставку для «'+title(known)+'» и передать очередь? Ключи чата сохранятся.':'Сверьте отпечаток с экраном собеседника лично или по доверенному каналу. Подтвердите только при совпадении.'
    $('shortKey').textContent=known?'':await fingerprint(answer.card)
    hide('confirmAlias',!!known)
    $('acceptedName').value=inviteName
    stageLink('acceptBox')
    linkNote('')
  }catch(e){
    if(e.message==='410'&&state()?.invitation===code){await command('station',{worker:state().station});easy()}
    linkNote(mailError(e))
  }finally{checking=false}
}
setInterval(checkInvitation,3200)
linkAction('confirmPeer',async()=>{
  const answer=matchAnswer,worker=state().station,code=state().invitation
  const id=answer.from,name=$('acceptedName').value.trim()
  if(!find(id)&&!name)throw Error('name')
  if(!find(id))await command('pair',{expected:id,card:answer.card,name,initiate:false,verified:true})
  if(!find(id).group)await receive({recipient:me(),body:answer.welcome,packet:crypto.randomUUID()},id)
  if(!allowedMail(find(id)))throw Error('policy')
  await rpc(worker,{op:'approve',code})
  await command('courier',{id,worker,enabled:true})
  await rpc(worker,{op:'cancel',code})
  await command('station',{worker})
  await finishLink(id)
})

function avatar(node,c){
  node.className=c.id===me()?'saved':c.id===scratchID?'labIcon':'face'+(parseInt(c.id[0],16)%5)
  node.textContent=localOnly(c.id)?'':Array.from(title(c).trim())[0]?.toUpperCase()||'•'
  if(c.id===scratchID)node.innerHTML='<img src="./ducky.svg" alt="">'
}
function list(){
  const q=$('filter').value.toLowerCase()
  $('list').replaceChildren()
  document.querySelector('header h1').textContent=calls?'Звонки':contacts?'Контакты':'Чаты'
  for(const k of ['contacts','chats','calls'])$(k).classList.toggle('active',k===(calls?'calls':contacts?'contacts':'chats'))
  if(calls||contacts)archived=false
  const archivedCount=state().chats.filter(c=>c.archived&&!c.protected).length
  if(!archivedCount)archived=false
  hide('archiveList',!archivedCount||contacts||calls||!!q)
  $('archiveList').textContent=archived?'‹  Все чаты':'Архив  ·  '+archivedCount+'  ›'
  const visible=state().chats.filter(c=>!c.protected&&!localOnly(c.id))
  hide('hint',archived||!!visible.length||!!q||(!contacts&&!calls&&!!find(scratchID)))
  hide('trychat',contacts||calls||!!find(scratchID))
  $('hint').querySelector('h2').textContent=calls?'Кому позвонить?':contacts?'Добавьте контакт':'Начните переписку'
  $('hint').querySelector('p').textContent=calls?'Свяжите устройства и установите прямое соединение.':'Передайте приглашение лично или примите код от друга.'
  for(const c of [...state().chats].sort((a,b)=>Number(b.pinned)-Number(a.pinned)||(b.messages.at(-1)?.time||0)-(a.messages.at(-1)?.time||0))){
    if(!q&&!calls&&!contacts&&c.archived!==archived)continue
    if(c.protected||((contacts||calls)&&localOnly(c.id)))continue
    if(q&&!title(c).toLowerCase().includes(q)&&(c.protected||!c.messages.some(l=>l.text.toLowerCase().includes(q))))continue
    const row=el('div','','row')
    row.tabIndex=0;row.setAttribute('role','button')
    row.onkeydown=e=>{if(e.key==='Enter'&&e.target===row)row.click()}
    const name=el('span',title(c))
    const status=calls?(online(c.id)?'Аудио или видео':'Нужно подключиться'):c.id===scratchID?'Только на этом устройстве':c.draft?'Черновик':c.id===me()?'Личные заметки':!c.group?'Ждём ответ':online(c.id)?'Прямая связь':pending(c.id).length?'Нет подтверждения · '+pending(c.id).length:'Контакт сохранён'
    const last=c.messages.at(-1)
    const preview=!c.dial&&prefs().previews&&!contacts&&!calls&&!c.draft&&last&&!last.expires
    name.append(el('small',preview?last.text:status,c.draft?'draft':''))
    const icon=el('b','');avatar(icon,c)
    row.append(icon,name)
    if(calls&&online(c.id)){
      const box=el('span','','callbuttons')
      for(const [tag,label] of [['phone','Аудиозвонок'],['video','Видеозвонок']]){
        const b=el('button','')
        b.setAttribute('aria-label',label)
        b.innerHTML='<svg><use href="#'+tag+'"/></svg>'
        b.onclick=e=>{e.stopPropagation();beginCall(c.id,tag==='video')}
        box.append(b)
      }
      row.append(box)
    }else if(c.unread) row.append(el('em',c.unread,'badge'))
    else if(last||c.pinned)row.append(el('em',c.pinned?'◆':new Date(last.time*1000).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})))
    row.onclick=()=>openChat(c.id).catch(error)
    if(!contacts&&!calls)swipe(row,async left=>{
      await command(left?'archive':'pin',{id:c.id})
      if(!active)list()
    })
    $('list').append(row)
  }
}
let lastThread=null,lastBubble=null
function render(){
  if(!state()||!$('account').hidden)return
  const c=current()
  document.querySelector('header').hidden=!!c
  hide('home',!!c);hide('chat',!c);document.querySelector('footer').hidden=!!c
  if(!c){lastThread=null;return list()}
  const notes=localOnly(c.id),blocked=c.locked||(!notes&&!c.group)
  $('name').textContent=c.locked?'Секретный чат':title(c)
  avatar($('info'),c)
  $('status').textContent=c.locked?'Закрыт':'Только на устройстве'
  hide('status',!notes&&!c.locked);hide('connect',notes||c.locked)
  const count=pending(c.id).length
  $('connect').textContent=online(c.id)?'На связи  ›':count?'В очереди: '+count+' · Передать ›':prefs().files_only?'Обмен файлами ›':'Подключиться ›'
  const dialing=remote===c.id&&pc&&!online(c.id)
  const waiting=dialing&&pc.signalingState==='have-local-offer'
  hide('delivery',notes||c.locked||online(c.id)||(!count&&!dialing))
  $('deliveryTitle').textContent=waiting?'Ждём ответный код':dialing?'Устанавливаем связь…':'Нет подтверждения доставки'
  $('deliveryDetail').textContent=waiting?'Вставьте ответ собеседника здесь':dialing?'Оставьте Ducky открытым на обоих телефонах':'Связаться по коду и отправить очередь'
  hide('routeHint',notes||online(c.id))
  mailUI(c)
  $('protect').querySelector('span').textContent=c.protected?'Закрыть':'Скрыть чат'
  $('back').querySelector('span').textContent=calls||contacts?'Назад':'Чаты'
  for(const key of ['audio','camera']){hide(key,notes||blocked);$(key).disabled=!online(c.id)||c.dial===2}
  hide('protect',c.id===scratchID)
  $('messages').classList.toggle('shield',!!c.dial||c.protected||prefs().shield)
  $('protect').disabled=false
  const lifetime=effectiveTTL(c)
  if(lifetime){
    const ttl=({10:'10 с',60:'1 мин',3600:'1 ч',86400:'1 д',604800:'7 д'})[lifetime]
    if(notes)$('status').textContent='Локально · '+ttl
    else if(!count||online(c.id))$('connect').textContent+=' · '+ttl
  }
  $('protect').classList.toggle('active',c.protected)
  $('info').disabled=blocked
  hide('composer',blocked);hide('reveal',!c.locked)
  field.disabled=blocked;$('search').disabled=blocked
  send.disabled=blocked||!field.value.trim()||editing
  const q=$('query').value.toLowerCase()
  const lines=c.messages.filter(l=>l.text.toLowerCase().includes(q))
  const playing=focusClip||[...document.querySelectorAll('.spoken audio')].find(a=>!a.paused)?.ducky
  const keep=playing?.chat===active&&lines.some(l=>l.id===playing.id&&l.clip)&&
    (!playing.audio||playing.sealed===(c.protected||!!c.dial))?playing:null
  clearPlayers(keep)
  const feed=$('messages')
  for(const child of [...feed.children])if(child!==keep?.row)child.remove()
  let anchor=keep?.row||null
  const append=node=>feed.insertBefore(node,anchor)
  hide('empty',c.locked||!!lines.length)
  $('empty').textContent=q?'Ничего не найдено':c.id===scratchID?'Попробуйте отправить фото или кружок. Таймер — в меню по нажатию на утку.':notes?'Запишите то, что важно':'Напишите первое сообщение'
  let lastDate=''
  for(const line of lines){
    const date=new Date(line.time*1000)
    if(date.toDateString()!==lastDate){
      lastDate=date.toDateString()
      append(el('div',lastDate===new Date().toDateString()?'Сегодня':date.toLocaleDateString('ru',{day:'numeric',month:'long'}),'day'))
    }
    const retained=keep&&keep.id===line.id
    const row=retained?keep.row:el('div','',line.mine?'mine':'theirs')
    row.tabIndex=0;row.setAttribute('role','button')
    if(!retained&&line.reply)row.append(el('blockquote',c.messages.find(m=>m.id===line.reply)?.text||'Сообщение недоступно'))
    if(retained)row.querySelector("time").remove()
    else if(line.whisper)showWhisper(row,line)
    else if(line.clip)showClip(row,line)
    else row.append(document.createTextNode(line.text))
    const queued=state().outbox.some(m=>m.packet===line.packet)
    row.append(el('time',[line.reaction,line.peer_reaction,line.edited?'изм.':'',queued?(online(c.id)?'Отправка…':'Нет подтверждения'):'',new Date(line.time*1000).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})].filter(Boolean).join(' ')))
    if(line.expires){
      const countdown=el('span','')
      countdown.dataset.expires=line.expires
      tick(countdown);row.querySelector('time').prepend(countdown)
    }
    if(!retained)swipe(row,left=>{
      if(!left||active!==c.id||!current()?.messages.some(m=>m.id===line.id))return
      cancel();chosen=line.id;$('reply').click()
    })
    if(!q&&lastThread===active&&lastBubble!==line.id&&line===c.messages.at(-1)&&line.mine)row.classList.add('arriving')
    row.onclick=()=>actions(line)
    row.onkeydown=e=>{if(e.key==='Enter')row.click()}
    if(retained)anchor=null
    else append(row)
  }
  if(viewing&&!c.messages.some(m=>m.id===viewing.message))endWhisper()
  lastThread=active;lastBubble=c.messages.at(-1)?.id
  if(chosen&&!c.messages.some(m=>m.id===chosen)){cancel();$('actions').close()}
  if(!keep)$('thread').scrollTop=$('thread').scrollHeight
}
async function home(){
  closeWhispers();dropVoice();collapseClip();discardClip();say('')
  clearTimeout(secretTimer);clearTimeout(draftTimer)
  const c=current()
  if(c&&!c.locked&&mode!=='edit'&&field.value!==c.draft)await saveDraft()
  if(c?.protected&&!c.locked){endCall(true);await command('relock')}
  if(c?.protected){if(remote===c.id)disconnect();output=outputPeer=null;$('out').value=$('incoming').value=$('alias').value=$('file').value='';report('')}
  active=null;cancel();field.value=$('filter').value=$('query').value=''
  for(const id of ['actions','settings','secret'])$(id).close()
  clearPlayers();discardClip();resetPicture()
  $('detailName').textContent=$('contactMark').textContent=$('info').textContent=''
  $('messages').replaceChildren();$('emojis').replaceChildren()
  $('name').textContent=$('identity').textContent=''
  $('exchange').close()
  hide('findbar',true);render()
}
async function openChat(id){
  hide('account',true)
  if(active)await home()
  $('filter').value='';active=id;say('')
  if(!current().locked)await command('read',{id})
  field.value=current().draft;render()
}
click('back',home)
$('name').onclick=$('status').onclick=()=>$('info').click()
let startEdge
$('thread').addEventListener('touchstart',e=>{startEdge=e.touches[0]},{passive:true})
$('thread').addEventListener('touchend',e=>{
  const end=e.changedTouches[0]
  if(startEdge?.clientX<32&&end.clientX-startEdge.clientX>80&&Math.abs(end.clientY-startEdge.clientY)<40)home().catch(closeAll)
  startEdge=null
},{passive:true})
click('chats',()=>{archived=false;calls=contacts=false;hide('account',true);$('filter').value='';render()})
click('calls',()=>{calls=true;contacts=false;hide('account',true);$('filter').value='';render()})
click('contacts',()=>{calls=false;contacts=true;hide('account',true);$('filter').value='';render()})
$('filter').oninput=()=>{say('');list()}
let pickerTimer,pickerDeadline=0
function clearSpace(){
  clearTimeout(pickerTimer);pickerDeadline=0
  $('members').replaceChildren();$('spacePicker').close()
}
$('spacePicker').onclose=()=>{if(!$('spacePicker').open)clearSpace()}
async function enterMember(ticket){
  if(document.hidden||active||Date.now()>=pickerDeadline)return clearSpace()
  clearSpace()
  try{
    await command('open',{session:ticket})
    if(document.hidden||active){await command('relock');return}
    await openChat(ticket.id)
    if(document.hidden)return home()
    secretTimer=setTimeout(()=>home().catch(closeAll),60000)
  }catch{closeAll()}
}
submit('lookup',async()=>{
  const pass=$('filter').value
  if(searching||pass.trim().length<12||active)return
  $('filter').value='';$('filter').blur()
  if(Date.now()<retry){say('Подождите несколько секунд и повторите поиск.');return}
  searching=true
  try{
    const tickets=await command('openspace',{pass})
    if(document.hidden||active||!$('account').hidden)return
    failures=0
    pickerDeadline=Date.now()+30000
    if(tickets.length===1)return await enterMember(tickets[0])
    for(const ticket of tickets){
      const btn=el('button',title(find(ticket.id)))
      btn.onclick=()=>enterMember(ticket)
      $('members').append(btn)
    }
    modal('spacePicker')
    pickerTimer=setTimeout(clearSpace,30000)
  }catch{
    clearSpace()
    retry=Date.now()+Math.min(15000,450*2**failures++)
    say('Ничего не найдено')
  }finally{searching=false;render()}
})
click('search',()=>{$('settings').close();hide('findbar',false);$('query').focus()})
$('query').oninput=render
click('done',()=>{$('query').value='';hide('findbar',true);render()})
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>b.closest('dialog').close()
function cancel(){
  if(mode==='edit')field.value=current()?.draft||''
  chosen=null;mode='';hide('context',true);$('context').querySelector('span').textContent=''
}
async function saveDraft(){
  clearTimeout(draftTimer)
  if(current()&&!current().locked&&mode!=='edit'&&field.value!==current().draft)await command('draft',{id:active,text:field.value})
}
field.oninput=()=>{
  send.disabled=!field.value.trim()||editing
  clearTimeout(draftTimer)
  draftTimer=setTimeout(()=>saveDraft().catch(error),400)
}
field.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('composer').requestSubmit()}}
submit('composer',async()=>{
  if(editing||!current()||!field.value.trim())return
  const text=field.value,id=active
  editing=true;send.disabled=true;clearTimeout(draftTimer)
  try{
    if(mode==='edit')await command('action',{id,event:{kind:'edit',message:chosen,text}})
    else await command('send',{id,text,reply:mode==='reply'?chosen:null})
    if(active===id){if(field.value===text)field.value='';cancel()}
    pump()
  }catch{say('Не отправлено. Проверьте длину текста и очередь.')}
  finally{editing=false;render()}
})
async function act(event){
  $('actions').close()
  await command('action',{id:active,event})
  cancel();render();pump()
}
function actions(line){
  cancel();chosen=line.id
  hide('edit',!line.mine||!!line.clip||!!line.whisper);hide('remove',!line.mine)
  $('emojis').replaceChildren()
  for(const emoji of ['❤️','👍','🔥','😂','🦆','😮']){
    const b=el('button',emoji)
    b.onclick=()=>act({kind:'reaction',message:line.id,emoji:line.reaction===emoji?'':emoji}).catch(error)
    $('emojis').append(b)
  }
  modal('actions')
}
click('remove',()=>{if(confirm('Запросить удаление? Чужие копии могут остаться.'))return act({kind:'delete',message:chosen})})
for(const k of ['reply','edit'])click(k,async()=>{
  const line=current().messages.find(m=>m.id===chosen)
  if(!line)return
  await saveDraft()
  mode=k;hide('context',false)
  $('context').querySelector('span').textContent=(k==='reply'?'Ответ · ':'Изменить · ')+line.text
  if(k==='edit')field.value=line.text
  $('actions').close();field.focus()
})
click('cancel',()=>{cancel();render()})
const effectiveTTL=c=>limit(c)?Math.min(c.lifetime||limit(c),limit(c)):c.lifetime
click('info',()=>{
  const c=current()
  $('detailName').textContent=title(c)
  avatar($('contactMark'),c)
  refreshDial()
  hide('archiveChat',c.protected);$('archiveChat').textContent=c.archived?'Вернуть из архива':'В архив'
  $('pin').textContent=c.pinned?'Открепить':'Закрепить'
  $('securityInfo').textContent=localOnly(c.id)?'Локальное зашифрованное хранилище. Сообщения остаются здесь.':'Сквозное шифрование MLS · Сверьте этот ключ Ed25519 с ключом в настройках собеседника лично.'
  $('identity').textContent=c.key
  hide('unprotect',!c.protected)
  modal('settings')
})
click('clearChat',async()=>{
  if(!confirm('Очистить историю и черновик на этом устройстве? Пакеты в очереди будут доставлены. Копии собеседника сохранятся.'))return
  clearTimeout(draftTimer)
  await command('clear',{id:active})
  cancel();field.value='';$('settings').close();render()
})
click('pin',async()=>{await command('pin',{id:active});$('settings').close()})
$('ttl').onchange=()=>command('lifetime',{id:active,seconds:Number($('ttl').value)}).then(render).catch(()=>{$('ttl').value=effectiveTTL(current());error()})
click('unprotect',async()=>{
  if(confirm('Убрать дополнительное шифрование истории?')){
    await command('unprotect',{id:active});clearTimeout(secretTimer);$('settings').close();render()
  }
})
click('protect',async()=>{
  $('settings').close()
  const c=current()
  if(c.protected&&!c.locked){endCall(true);return home()}
  $('phrase').reset();$('warning').textContent=''
  hide('spaceLabel',c.locked);hide('again',c.locked);$('again').required=!c.locked
  $('phrase').querySelector('button').textContent=c.locked?'Открыть':'Закрыть чат'
  modal('secret')
})
click('reveal',()=>$('protect').click())
$('secret').onclose=()=>$('phrase').reset()
submit('phrase',async()=>{
  const pass=$('word').value,id=active,opening=current().locked
  if(Date.now()<retry)return $('warning').textContent='Подождите перед новой попыткой.'
  if(!opening&&pass!==$('again').value)return $('warning').textContent='Фразы не совпадают'
  try{
    await saveDraft()
    await command(opening?'unlock':$('joinSpace').checked?'joinspace':'protect',{id,pass})
    $('secret').close()
    if(!opening){endCall(true);cancel();field.value=$('query').value='';hide('findbar',true);await home();return}
    else{
      field.value=current().draft
      secretTimer=setTimeout(()=>{endCall(true);home().catch(closeAll)},60000)
    }
    failures=0;render()
  }catch{
    $('warning').textContent='Проверьте фразу и повторите.'
    retry=Date.now()+Math.min(30000,500*2**failures++)
  }
})

let output=null,outputPeer=null,joining=false,deadline
const report=t=>$('result').textContent=t
function packet(data){
  output={ducky:1,from:me(),...data}
  outputPeer=data.to||null
  $('out').value=JSON.stringify(output)
  hide('output',false);$('output').scrollIntoView({block:'nearest'});$('copy').textContent='Скопировать код'
}
function exchange(){
  const id=current()?.id
  const saved=localOnly(id)
  const related=id&&!saved&&!current()?.locked
  hide('offer',!related||online(id)||prefs().files_only)
  hide('disconnect',!pc)
  hide('invite',!!related);hide('choice',!!related||prefs().files_only)
  const queued=related&&pending(id).length>0
  hide('export',!queued)
  hide('bundleLink',!queued||online(id)||prefs().files_only)
  hide('output',!output||!!(id&&outputPeer&&outputPeer!==id))
  $('guide').textContent=prefs().files_only?'Включён обмен только файлами и кодами. Прямая связь и звонки отключены в настройках.':related?
    (pending(id).length?'Чтобы доставить очередь, нажмите «Передать сообщения», отправьте файл и примите подтверждение. ':'')+(online(id)?'Прямая связь установлена.':'Для звонков оба откройте Ducky. Передайте предложение связи и вставьте ответ. Собеседник может узнать ваш IP.'):
    'Создайте приглашение и передайте код лично. Второй человек вставляет его здесь, вводит имя и возвращает ответ. Приглашение может содержать сетевые адреса. Не публикуйте коды. Оба устройства должны оставаться на странице.'
  if(queued&&!online(id)){
    $('guide').textContent='GitHub Pages не доставляет сообщения. Нажмите «Передать сообщения» и отправьте файл через AirDrop или другой мессенджер. Собеседнику нужно открыть файл здесь и вернуть подтверждение.'+
      (prefs().files_only?' Прямая связь отключена.':' Для переписки вживую можно добавить предложение связи. Оно может раскрыть ваш IP.')
  }
  hide('mailSetup',!related||!current()?.group)
  if(related&&current()?.courier)$('guide').textContent='Автодоставка включена. Для больших пакетов используйте файл или прямую связь.'
  $('incoming').value=$('alias').value=$('file').value=''
  $('verify').checked=false
  report('');modal('exchange');$('exchange').scrollTop=0
}
for(const k of ['transfer','connect'])click(k,exchange)
click('copy',async()=>{
  try{await navigator.clipboard.writeText($('out').value);$('copy').textContent='Скопировано'}
  catch{$('out').focus();$('out').select();report('Скопируйте выделенный код вручную.')}
})
function shareFile(){return new File([$('out').value],'Ducky.json',{type:'application/json'})}
if(navigator.canShare?.({files:[shareFile()]})){
  hide('share',false)
  click('share',async()=>{
    try{await navigator.share({files:[shareFile()]})}
    catch(e){if(e.name!=='AbortError')report('Не удалось поделиться. Сохраните файл вручную.')}
  })
}
click('download',()=>{
  const a=el('a','')
  a.download='Ducky.json'
  a.href=URL.createObjectURL(new Blob([$('out').value],{type:'application/json'}))
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000)
})
$('incoming').oninput=()=>$('verify').checked=false
$('file').onchange=async()=>{
  const f=$('file').files[0]
  $('verify').checked=false
  if(f&&f.size<=6000000)$('incoming').value=await f.text()
  else report('Файл слишком большой.')
}
function online(id){return !!id&&remote===id&&channel?.readyState==='open'}
function disconnect(){
  clearTimeout(deadline);clearTimeout(ackTimer)
  endCall(false)
  const old=pc
  channel=pc=remote=flight=null
  old?.close()
  if(state())render()
}
click('disconnect',()=>{disconnect();output=null;$('out').value='';exchange()})
function pump(){
  if(!online(remote)||flight||find(remote)?.locked)return
  const envelope=pending(remote)[0]
  if(!envelope)return
  try{
    const wire=JSON.stringify(envelope)
    if(wire.length<=46000)channel.send(wire)
    else for(let i=0;i<wire.length;i+=15000){
      channel.send((i+15000<wire.length?'+':'!')+wire.slice(i,i+15000))
    }
    flight=envelope.packet
    clearTimeout(ackTimer)
    ackTimer=setTimeout(()=>{
      if(flight!==envelope.packet)return
      disconnect()
      say('Нет ответа. Сообщения сохранены. Подключитесь снова или передайте файл.')
    },45000)
  }
  catch{disconnect();say('Связь прервалась. Пакеты остались в очереди.')}
}
async function receive(item,peer){
  if(!item||item.recipient!==me()||typeof item.body!=='string'||typeof item.packet!=='string')throw Error('recipient')
  const sig=await command('receive',{body:item.body,receipt:item.packet})
  await command('acked',{receipt:item.packet})
  if(sig&&sig.id===peer&&online(peer))incomingCall(sig)
  if(active===peer&&!document.hidden&&current()?.unread)await command('read',{id:peer})
}
function connect(peer){
  disconnect()
  remote=peer
  const conn=pc=new RTCPeerConnection({iceServers:[]})
  render()
  const ch=channel=conn.createDataChannel('Ducky',{negotiated:true,id:0,ordered:true})
  ch.onopen=()=>{
    if(channel!==ch)return
    clearTimeout(deadline);render();pump()
    report('Связь установлена')
  }
  let partial=''
  ch.onmessage=({data})=>{
    chain=chain.then(async()=>{
      if(channel!==ch||!remote||typeof data!=='string'||data.length>46000)return
      if(data.startsWith('+')||data.startsWith('!')){
        partial+=data.slice(1)
        if(partial.length>1201000)throw Error('size')
        if(data.startsWith('+'))return
        data=partial;partial=''
      }else if(partial)throw Error('fragment')
      const id=remote,item=JSON.parse(data)
      if(item.ack){
        if(flight!==item.ack)return
        await command('delivered',{id,packet:flight})
        if(ch===channel){clearTimeout(ackTimer);flight=null}
      }else{
        await receive(item,id)
        if(ch===channel)ch.send(JSON.stringify({ack:item.packet}))
      }
      render();pump()
    }).catch(reason=>{
      if(ch!==channel)return
      if(reason==='locked'){disconnect();say('Откройте секретный чат и повторите соединение.');return}
      disconnect();say('Не удалось проверить пакет. Проверьте контакт и повторите соединение.')
    })
  }
  ch.onclose=()=>{if(channel===ch)disconnect()}
  conn.onconnectionstatechange=()=>{if(conn===pc&&conn.connectionState==='failed')disconnect()}
  deadline=setTimeout(()=>{if(pc===conn&&!online(remote))disconnect()},(prefs().idle||180)*1000)
  return conn
}
async function describe(conn,offer){
  if(offer)await conn.setRemoteDescription(offer)
  await conn.setLocalDescription(offer?await conn.createAnswer():await conn.createOffer())
  if(conn.iceGatheringState!=='complete')await new Promise(ok=>{
    const t=setTimeout(ok,3800)
    conn.onicegatheringstatechange=()=>{if(conn.iceGatheringState==='complete'){clearTimeout(t);ok()}}
  })
  if(conn!==pc||!conn.localDescription.sdp.includes('a=candidate:'))throw Error('route')
  return conn.localDescription.toJSON()
}
async function localSdp(id,offer){
  if(prefs().files_only)return null
  try{return await describe(connect(id),offer)}
  catch{disconnect();return null}
}
function validateSdp(desc,type){
  if(!desc)return
  if(desc.type!==type||typeof desc.sdp!=='string'||desc.sdp.length>22000||
    !desc.sdp.includes('a=fingerprint:sha-256 ')||!/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m.test(desc.sdp)||
    desc.sdp.split('\n').filter(l=>l.startsWith('m=')).length!==1)throw Error('SDP')
}
async function offer(fresh){
  if(joining)return
  if(pc&&!confirm('Завершить предыдущее соединение?'))return
  joining=true;report('Подготовка…')
  try{
    const to=fresh?null:active
    if(fresh)await command('card')
    if(pc)disconnect()
    const desc=prefs().files_only||(fresh&&!$('withRTC').checked)?null:await localSdp(to)
    if(!desc&&!fresh)return report('Нет прямого маршрута. Используйте передачу зашифрованных сообщений.')
    packet({kind:fresh?'invite':'connect',card:fresh?state().card:undefined,to,desc})
    report('Передайте код лично и вставьте здесь ответ.'+(desc?'':' Прямой маршрут недоступен, можно обмениваться пакетами.'))
  }finally{joining=false;render()}
}
click('invite',()=>offer(true))
click('offer',()=>offer(false))
function batch(id){
  const items=[]
  let remaining=5850000
  for(const item of pending(id)){
    remaining-=JSON.stringify(item).length+1
    if(remaining<0||items.length===128)break
    items.push(item)
  }
  return items
}
async function exportBatch(link){
  const id=active
  if(joining||!id||current()?.locked||!pending(id).length)return
  if(link&&(prefs().files_only||!confirm('Добавить предложение прямой связи? Оно может раскрыть ваш IP и заменит текущее соединение.')))return
  joining=true
  try{
    report('Подготовка…')
    const desc=link?await localSdp(id):null
    if(!state()||active!==id||!current()||current().locked||!$('exchange').open||deadlinePassed(current()))return
    const items=batch(id)
    if(!items.length)return report('Нет пакетов для передачи.')
    packet({kind:'messages',to:id,items,...(desc?{desc}:{})})
    report((desc?'Предложение связи добавлено. ':link?'Прямой маршрут недоступен. Файл готов без него. ':'')+
      'Передайте файл собеседнику и откройте здесь его ответ.'+(items.length<pending(id).length?' Затем передайте следующую часть.':''))
  }finally{joining=false;render()}
}
click('export',()=>exportBatch(false))
click('bundleLink',()=>exportBatch(true))
async function accept(){
  const raw=$('incoming').value.trim()
  if(!raw||raw.length>6000000||!$('verify').checked)return report('Вставьте код и проверьте его источник.')
  const msg=JSON.parse(raw)
  if(msg.ducky!==1||localOnly(msg.from)||typeof msg.from!=='string'||(msg.kind!=='invite'&&msg.to!==me()))throw Error('address')
  const name=$('alias').value.trim()
  const id=msg.from
  let bundledAnswer=false
  if(prefs().files_only){
    if(['connected','connect'].includes(msg.kind))return report('Прямая связь отключена в настройках.')
    msg.desc=null
  }
  if(msg.desc&&['invite','connect'].includes(msg.kind)&&!confirm('Принять прямое соединение? Собеседник может узнать ваш IP. Для обмена только файлами нажмите «Отмена».')) {
    if(msg.kind==='connect')return report('Соединение отклонено.')
    msg.desc=null
  }
  if(msg.kind==='invite'||msg.kind==='response'){
    if(!name&&!find(id))return report('Укажите имя для нового контакта.')
    if(typeof msg.card!=='string')throw Error('card')
    const answer=msg.kind==='response'
    validateSdp(msg.desc,answer?'answer':'offer')
    if(!find(id)){
      if(!answer)await command('card')
      await command('pair',{name,expected:id,card:msg.card,initiate:!answer,verified:true})
      if(state().chats.at(-1).id!==id)throw Error('card')
    }else if(!answer)throw Error('already paired')
    if(!answer){
      const desc=msg.desc?await localSdp(id,msg.desc):null
      packet({kind:'response',to:id,card:state().card,items:pending(id),desc})
      report('Контакт добавлен. Обязательно верните этот код отправителю приглашения.')
      render();return
    }
  }else if(!find(id))throw Error('unknown')
  if(msg.kind==='connect'){
    validateSdp(msg.desc,'offer')
    if(!msg.desc)throw Error('route')
    const desc=await localSdp(id,msg.desc)
    if(!desc)return report('Нет прямого маршрута. Доступен обмен файлами.')
    packet({kind:'connected',to:id,desc})
    return report('Верните ответ собеседнику для установки связи.')
  }
  if(['messages','response'].includes(msg.kind)){
    if(!Array.isArray(msg.items)||msg.items.length>128)throw Error('count')
    const receipts=[]
    for(const item of msg.items){await receive(item,id);receipts.push(item.packet)}
    let desc=null
    if(msg.kind==='messages'&&msg.desc&&!prefs().files_only&&find(id)&&!find(id).locked&&
       confirm('Сообщения приняты. Также установить прямую связь? Собеседник может узнать ваш IP. Это заменит текущее соединение.')){
      try{validateSdp(msg.desc,'offer');desc=await localSdp(id,msg.desc)}catch{}
    }
    packet({kind:'receipt',to:id,receipts,...(desc?{desc}:{})})
    report(desc?'Верните файл с подтверждением и ответом для подключения.':'Принято. Верните файл подтверждения отправителю.')
  }else if(msg.kind==='receipt'){
    if(!Array.isArray(msg.receipts)||msg.receipts.length>128)throw Error('count')
    for(const p of msg.receipts)if(pending(id)[0]?.packet===p)await command('delivered',{id,packet:p})
    report('Подтверждение принято.')
    if(outputPeer===id&&output?.kind==='messages'&&output.items.some(item=>msg.receipts.includes(item.packet))){
      bundledAnswer=!!output.desc&&remote===id&&output.desc.sdp===pc?.localDescription?.sdp
      if(bundledAnswer&&!msg.desc&&pc?.signalingState==='have-local-offer')disconnect()
      output=outputPeer=null;$('out').value='';hide('output',true)
    }
    if(flight&&!pending(id).some(p=>p.packet===flight)&&remote===id){
      clearTimeout(ackTimer);flight=null;pump()
    }
  }else if(msg.kind!=='connected')throw Error('kind')
  if((['response','connected'].includes(msg.kind)||bundledAnswer)&&msg.desc&&pc?.signalingState==='have-local-offer'){
    validateSdp(msg.desc,'answer')
    if(remote&&remote!==id)throw Error('peer')
    remote=id
    try{await pc.setRemoteDescription(msg.desc);pump()}
    catch{disconnect();report('Контакт сохранён. Создайте новое предложение связи.')}
  }
  render()
}
click('import',async()=>{
  if(joining)return
  joining=true
  try{await accept();$('verify').checked=false;$('incoming').value=''}
  catch(e){report(e==='locked'?'Откройте секретный чат и повторите.':'Проверьте код, выбранный профиль и контакт. Не используйте старые приглашения.')}
  finally{joining=false}
})

function endCall(notify=true){
  const c=call;call=null
  c?.peer.end(notify)
  for(const key of ['remote','local'])$(key).srcObject=null
  hide('verification',true)
  $('symbols').textContent=$('fingerprints').textContent=''
  $('calling').close()
}
function beginCall(id,video,offer){
  if(viewing||$('whEditor').open||voiceTask||find(id)?.dial===2||deadlinePassed(find(id))||prefs().files_only||call||$('recorder').open||!online(id)||find(id).locked||document.hidden)return
  collapseClip()
  quietAudio()
  const peer=new DuckyPeer(async event=>{
    if(!online(id))throw Error('offline')
    await command('action',{id,event});pump()
  },(event,stream)=>{
    if(call?.peer!==peer)return
    if(event==='ended'){call=null;endCall(false);return}
    if(event==='connected'){
      $('calltitle').textContent=title(find(id))
      $('calltext').textContent='На связи · WebRTC'
      try{showFingerprints(peer.pc)}catch{endCall();say('Не удалось проверить отпечатки звонка. Вызов завершён.');return}
      hide('controls',false)
    }
    if(event==='local'||event==='remote'){
      $(event).srcObject=stream
      $(event).play().catch(()=>hide('play',false))
    }
  })
  if(offer&&!peer.incoming(offer))return
  call={id,video,peer,offer}
  $('calltitle').textContent=title(find(id))+(video?' · Видео':' · Аудио')
  $('calltext').textContent='Прямая связь раскрывает IP собеседнику. При сворачивании звонок завершится.'
  $('accept').textContent=offer?'Принять':'Позвонить'
  $('mic').textContent='Выкл. микрофон'
  $('cam').textContent='Выкл. камеру'
  hide('screen',!video);hide('cam',!video);hide('flip',!video)
  hide('controls',true);hide('play',true);hide('accept',false)
  modal('calling')
}
function incomingCall({id,event}){
  if(event.action==='offer'&&(prefs().reject_calls||find(id)?.dial===2)){
    command('action',{id,event:{...event,action:'end',sent:Math.floor(Date.now()/1000),sdp:''}}).then(pump).catch(error)
    return
  }
  if(event.action==='offer')beginCall(id,event.video,event)
  else if(call?.id===id)call.peer.handle(event).catch(()=>endCall())
}
click('audio',()=>{$('settings').close();beginCall(active,false)})
click('camera',()=>{$('settings').close();beginCall(active,true)})
click('accept',async()=>{
  const c=call
  hide('accept',true);$('calltext').textContent='Соединяем…'
  try{await c.peer.start(c.video,!!c.offer)}
  catch{if(call===c){endCall();say('Проверьте разрешения и доступность прямого маршрута.')}}
})
click('play',()=>$('remote').play())
click('mic',()=>{$('mic').textContent=call.peer.toggle('audio')?'Выкл. микрофон':'Вкл. микрофон'})
click('cam',()=>{$('cam').textContent=call.peer.toggle('video')?'Выкл. камеру':'Вкл. камеру'})
click('flip',()=>call.peer.flip())
click('hang',()=>endCall())
$('calling').oncancel=()=>endCall()
function tick(node){
  const left=Math.max(0,Math.ceil(Number(node.dataset.expires)-Date.now()/1000))
  node.textContent='◷ '+(left<60?left+' с':left<3600?Math.ceil(left/60)+' мин':Math.ceil(left/3600)+' ч')+' · '
}
async function expire(){
  if(!state()?.profile||document.hidden)return
  for(const node of $('messages').querySelectorAll('[data-expires]'))tick(node)
  if(state().chats.some(c=>deadlinePassed(c)||c.messages.some(m=>m.expires&&m.expires<=Date.now()/1000))){
    try{
      await command('open')
      if(chosen&&!current()?.messages.some(m=>m.id===chosen)){cancel();$('actions').close()}
      render()
    }catch{closeAll()}
  }
}
setInterval(expire,1000)
document.addEventListener('visibilitychange',expire)
const players=new Set()
let capture=null,focusClip=null
const visibleClips=new Set()
const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)')
function previews(){
  for(const v of visibleClips){
    if(v===focusClip?.video)continue
    if(document.hidden||viewing||capture||voiceTask||call||current()?.protected||reduceMotion.matches||focusClip)v.pause()
    else v.play().catch(()=>{})
  }
}
const inView=new IntersectionObserver(entries=>{
  for(const {target,intersectionRatio} of entries){
    if(target.isConnected&&intersectionRatio>=.35)visibleClips.add(target)
    else{visibleClips.delete(target);if(target!==focusClip?.video)target.pause()}
  }
  previews()
},{root:$('thread'),threshold:.35})
reduceMotion.addEventListener('change',previews)
document.addEventListener('visibilitychange',previews)
function collapseClip(){
  if(!focusClip)return
  const {video,b}=focusClip
  focusClip=null
  video.pause();video.muted=true;video.loop=true;video.playbackRate=1
  video.currentTime=0
  if(b.classList.contains('sealed')){
    video.removeAttribute('src');video.load()
    b.setAttribute('aria-label','Открыть кружок со звуком')
  }
  $('clipSeek').oninput=null;$('clipSeek').value=0;$('played').value=0
  $('clipWave').getContext('2d').clearRect(0,0,480,50)
  $('clipName').textContent=''
  b.classList.remove('expanded')
  hide('player',true);previews()
}
click('collapse',collapseClip)
click('toggleClip',()=>focusClip?.b.click())
click('speed',()=>{
  if(!focusClip)return
  const v=focusClip.video
  v.playbackRate=v.playbackRate>=2?1:v.playbackRate+.5
  $('speed').textContent=v.playbackRate+'×'
})
function clearPlayers(keep=null){
  for(const a of document.querySelectorAll('.spoken audio'))if(a!==keep?.audio)a.dispose()
  if(!keep)collapseClip()
  for(const v of document.querySelectorAll('.disc video')){
    if(v===keep?.video)continue
    inView.unobserve(v);visibleClips.delete(v);v.pause()
  }
  for(const url of players)if(url!==keep?.url){URL.revokeObjectURL(url);players.delete(url)}
}
function showClip(row,line){
  row.classList.add('clip')
  const bytes=Uint8Array.from(atob(line.clip.data),v=>v.charCodeAt(0))
  const url=URL.createObjectURL(new Blob([bytes],{type:line.clip.mime}))
  players.add(url)
  const sealed=current().protected||!!current().dial
  if(line.clip.mime.startsWith("audio/"))return showVoice(row,url,sealed,line.clip,line.id)
  if(line.clip.mime==='image/jpeg'){
    const photo=el('img','')
    photo.alt='Фото';photo.draggable=false;photo.className='still'
    if(sealed){
      const reveal=el('button','Показать фото','veilPhoto')
      reveal.onkeydown=e=>e.stopPropagation()
      reveal.onclick=e=>{
        e.stopPropagation()
        if(photo.isConnected){
          photo.remove();photo.removeAttribute('src');reveal.textContent='Показать фото'
        }else{
          photo.src=url;row.prepend(photo);reveal.textContent='Скрыть фото'
        }
      }
      row.append(reveal)
    }else{photo.src=url;row.append(photo)}
    return
  }
  const b=el('button','','disc'),video=el('video','')
  video.playsInline=video.muted=video.loop=true
  video.preload='metadata'
  if(!sealed)video.src=url
  b.setAttribute('aria-label','Воспроизвести или приостановить кружок')
  if(sealed){
    b.classList.add('sealed')
    b.setAttribute('aria-label','Открыть кружок со звуком')
  }
  const ring=$('lens').querySelector('.ring').cloneNode(true)
  const duration=el('span','','duration')
  const levels=line.clip.peaks?.map(n=>n/510)
  const totalTime=()=>Number.isFinite(video.duration)&&video.duration>0?video.duration:(line.clip.duration_ms||0)/1000
  const timeline=$('clipSeek')
  let frame,drag=null,longPress,held=false
  function update(){
    const total=totalTime(),expanded=focusClip?.video===video
    const label=total?clock(Math.ceil(Math.max(0,expanded?total-video.currentTime:total))):'Кружок'
    if(duration.textContent!==label)duration.textContent=label
    if(expanded){
      const fraction=total?Math.min(1,video.currentTime/total):0
      progress(ring,fraction);$('played').value=fraction
      timeline.value=Math.round(fraction*1000)
      timeline.disabled=!total
      waveform($('clipWave'),levels||new Float32Array(60),fraction)
      $('toggleClip').classList.toggle('paused',video.paused)
      $('toggleClip').setAttribute('aria-label',video.paused?'Продолжить':'Пауза')
    }
    b.classList.toggle('playing',!video.paused)
  }
  function draw(){
    if(focusClip?.video!==video)return
    update()
    if(!video.paused&&!reduceMotion.matches)frame=requestAnimationFrame(draw)
  }
  function seek(f){
    if(focusClip?.video!==video||!totalTime())return
    video.currentTime=Math.max(0,Math.min(totalTime()-.02,totalTime()*f))
    update()
  }
  function position(e){
    const rect=b.getBoundingClientRect()
    const x=(e.clientX-rect.left)/rect.width-.5,y=(e.clientY-rect.top)/rect.height-.5
    return {radius:Math.hypot(x,y),fraction:(1+Math.atan2(x,-y)/(Math.PI*2))%1}
  }
  video.ontimeupdate=video.ondurationchange=video.onseeked=update
  video.onplay=()=>{cancelAnimationFrame(frame);update();draw()}
  video.onpause=()=>{cancelAnimationFrame(frame);update()}
  video.onended=()=>{if(focusClip?.video===video&&!drag)collapseClip()}
  b.append(video,ring);row.append(duration,b);update()
  inView.observe(video)
  b.onpointerdown=e=>{
    if(!e.isPrimary||e.button!==0)return
    held=false
    const point=position(e)
    if(focusClip?.video===video&&point.radius>=.38&&totalTime()){
      held=true;drag={id:e.pointerId,resume:!video.paused}
      b.setPointerCapture(e.pointerId)
      video.pause();b.classList.add('scrubbing');seek(point.fraction)
      return
    }
    longPress=setTimeout(()=>{if(b.isConnected){held=true;video.pause();actions(line)}},480)
  }
  b.onpointermove=e=>{
    if(drag?.id!==e.pointerId)return
    const point=position(e)
    if(point.radius>.18)seek(point.fraction)
  }
  b.onpointerup=b.onpointercancel=b.onlostpointercapture=e=>{
    clearTimeout(longPress)
    if(drag?.id!==e.pointerId)return
    const resume=drag.resume
    drag=null;b.classList.remove('scrubbing')
    if(resume&&e.type==='pointerup'&&focusClip?.video===video&&!document.hidden)video.play().catch(()=>{})
  }
  b.onpointerleave=()=>clearTimeout(longPress)
  b.onkeydown=e=>{held=false;e.stopPropagation()}
  b.onclick=e=>{
    e.stopPropagation()
    if(held&&e.detail){held=false;return}
    quietAudio()
    if(focusClip?.video!==video){
      collapseClip()
      focusClip={video,b,row,url,id:line.id,chat:active}
      timeline.oninput=()=>seek(timeline.value/1000)
      previews()
      if(sealed){video.src=url;b.setAttribute('aria-label','Пауза или продолжение')}
      video.loop=false;video.currentTime=0;video.muted=false
      b.classList.add('expanded')
      $('clipName').textContent=line.mine?'Вы':title(current())
      $('speed').textContent='1×';hide('player',false)
      const reveal=()=>{if(focusClip?.video===video)row.scrollIntoView({block:'nearest'})}
      reveal();b.ontransitionend=reveal
    }else if(!video.paused){video.pause();return}
    cancelAnimationFrame(frame);draw()
    video.play().catch(err=>{
      if(err.name!=='AbortError'&&focusClip?.video===video){collapseClip();say('Не удалось воспроизвести кружок.')}
    })
    update()
  }
}
function clock(seconds){return Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0')}
function progress(ring,fraction){
  ring.querySelector('circle').setAttribute('stroke-dashoffset',String(100-100*Math.min(1,fraction||0)))
}
function elapsed(c){
  return c.spent+(c.started==null?0:(performance.now()-c.started)/1000)
}
function stopTracks(c){
  clearInterval(c.timer);cancelAnimationFrame(c.frame)
  if(c.ctx){c.ctx.close().catch(()=>{});c.ctx=null}
  if(c.started!=null){c.spent=elapsed(c);c.started=null}
  if(c.rec&&c.rec.state!=='inactive')c.rec.stop()
  for(const stream of [c.stream,c.camera,c.output])stream?.getTracks().forEach(t=>t.stop())
  if(c===capture){
    holding=false
    for(const id of ['stop','pauseClip','switchLens','torch'])hide(id,true)
    $('sendclip').disabled=true
  }
}
function discardClip(){
  clearTimeout(holdTimer);holding=false
  const c=capture;capture=null
  if(c){
    stopTracks(c)
    if(c.url)URL.revokeObjectURL(c.url)
    const v=$('preview');v.pause();v.srcObject=null;v.removeAttribute('src');v.load()
  }
  $('recorder').close();previews()
}
let holdTimer,holding=false,skipClick=false,startY
$('record').onpointerdown=e=>{
  if(!e.isPrimary||e.button!==0||mode||field.value)return
  skipClick=false;startY=e.clientY
  holdTimer=setTimeout(()=>{
    if(!active||document.hidden)return
    holding=skipClick=true;openLens()
  },340)
}
document.addEventListener('pointermove',e=>{
  if(holding&&e.isPrimary&&startY-e.clientY>75&&e.clientX>innerWidth*.45){
    holding=false;$('recHint').textContent=''
  }
},true)
function releaseHold(e){
  if(!e.isPrimary)return
  clearTimeout(holdTimer)
  if(!holding)return
  holding=false
  if(e.type==='pointercancel'||!capture?.rec||e.clientX<innerWidth*.45)discardClip()
  else stopTracks(capture)
}
document.addEventListener('pointerup',releaseHold,true)
document.addEventListener('pointercancel',releaseHold,true)
click('record',()=>{
  if(skipClick){skipClick=false;return}
  openLens()
})
const cameraOptions={width:{ideal:480},height:{ideal:480},aspectRatio:{ideal:1},frameRate:{ideal:20}}
function torchButton(c){
  const track=c.camera.getVideoTracks()[0]
  hide('torch',!track.getCapabilities?.().torch)
  $('torch').setAttribute('aria-pressed',String(!!track.getSettings().torch))
}
click('torch',async()=>{
  const c=capture,track=c.camera.getVideoTracks()[0]
  try{
    await track.applyConstraints({advanced:[{torch:!track.getSettings().torch}]})
    if(c===capture&&!c.blob)torchButton(c)
  }catch{if(c===capture)$('recHint').textContent='Фонарик недоступен'}
})
click('switchLens',async()=>{
  const c=capture,v=$('preview')
  const facing=c.camera.getVideoTracks()[0].getSettings().facingMode==='environment'?'user':'environment'
  $('switchLens').disabled=true
  try{
    const next=await navigator.mediaDevices.getUserMedia({video:{...cameraOptions,facingMode:{exact:facing}}})
    if(c!==capture||c.rec.state==='inactive'||document.hidden){next.getTracks().forEach(t=>t.stop());return}
    c.camera.getVideoTracks().forEach(t=>t.stop())
    c.camera=next;v.srcObject=next;torchButton(c);await v.play()
  }catch{if(c===capture)$('recHint').textContent='Камера недоступна'}
  finally{if(c===capture)$('switchLens').disabled=false}
})
// Feed the encoder only masked pixels. The microphone stays on its original track.
function maskedStream(c,v){
  const canvas=document.createElement('canvas')
  canvas.width=canvas.height=352
  const ctx=canvas.getContext('2d',{alpha:false})
  ctx.fillRect(0,0,352,352)
  ctx.beginPath();ctx.arc(176,176,175,0,Math.PI*2);ctx.clip()
  function draw(){
    const side=Math.min(v.videoWidth,v.videoHeight)
    if(v.readyState>=2&&side)ctx.drawImage(v,(v.videoWidth-side)/2,(v.videoHeight-side)/2,side,side,0,0,352,352)
    c.frame=requestAnimationFrame(draw)
  }
  draw()
  c.output=canvas.captureStream(20)
  c.output.addTrack(c.stream.getAudioTracks()[0])
  return c.output
}
async function openLens(once=false){
  if(capture||voiceTask||call||document.hidden||!current()||current().locked)return
  if(!window.MediaRecorder||!navigator.mediaDevices||!HTMLCanvasElement.prototype.captureStream)return say('Браузер не поддерживает запись с обрезкой кадра.')
  if(field.value||mode)return say('Завершите редактирование текста перед записью.')
  quietAudio()
  hide('circleOnceMark',!once)
  const c=capture={id:active,spent:0,once},v=$('preview')
  collapseClip();previews()
  for(const id of ['watch','retake','preview','stop','pauseClip','sendclip','torch','switchLens'])hide(id,true)
  $('switchLens').disabled=false
  $('recorder').classList.remove('paused','review')
  $('pauseClip').setAttribute('aria-label','Пауза')
  progress($('lens'),0)
  $('elapsed').textContent='0:00,00'
  $('recHint').textContent='До минуты · зависит от размера'
  modal('recorder')
  try{
    if(window.AudioContext){
      try{c.ctx=new AudioContext();c.ctx.resume().catch(()=>{})}catch{}
    }
    const stream=await navigator.mediaDevices.getUserMedia({audio:true,video:{...cameraOptions,facingMode:'user'}})
    if(c!==capture||document.hidden){stream.getTracks().forEach(t=>t.stop());return}
    c.stream=c.camera=stream;v.controls=false;v.muted=true;v.srcObject=stream;hide('preview',false)
    await v.play()
    if(c!==capture)return
    const type=['video/mp4;codecs=avc1.42E01E,mp4a.40.2','video/webm;codecs=vp8,opus','video/mp4','video/webm'].find(t=>MediaRecorder.isTypeSupported(t))
    if(!type)throw Error('codec')
    const rec=c.rec=new MediaRecorder(maskedStream(c,v),{mimeType:type,videoBitsPerSecond:215000,audioBitsPerSecond:32000})
    const chunks=[],history=[]
    let sample
    if(c.ctx)try{sample=inputMeter(c.ctx,stream)}catch{}
    let size=0
    rec.ondataavailable=e=>{
      chunks.push(e.data);size+=e.data.size
      if(size>490000&&rec.state!=='inactive')stopTracks(c)
    }
    rec.onerror=()=>{if(c===capture){discardClip();say('Не удалось записать видео.')}}
    rec.onstop=()=>{
      stopTracks(c)
      if(c!==capture)return
      $('recorder').classList.add('review')
      hide('retake',false)
      if(!size||size>635000||c.spent<.35){hide('sendclip',true);$('recHint').textContent='Запишите заново · от 1 до 60 секунд';return}
      c.blob=new Blob(chunks,{type:type.split(';')[0]})
      c.url=URL.createObjectURL(c.blob)
      v.pause();v.muted=false;v.srcObject=null;v.src=c.url
      hide('watch',false)
      c.length=c.spent
      if(history.length)c.wave={peaks:compactLevels(history),duration_ms:Math.min(61000,Math.round(c.length*1000))}
      progress($('lens'),0)
      $('recHint').textContent=''
      $('sendclip').disabled=false
      if(c.send)sendRecording(c)
    }
    rec.start(300);c.started=performance.now()
    hide('stop',false);hide('pauseClip',false);hide('sendclip',false)
    $('sendclip').disabled=false
    torchButton(c)
    navigator.mediaDevices.enumerateDevices().then(devices=>{
      if(c===capture&&rec.state!=='inactive')hide('switchLens',devices.filter(d=>d.kind==='videoinput').length<2)
    }).catch(()=>{})
    $('recHint').textContent=holding?'← Отмена · ↑ Без рук · Отпустите для просмотра':''
    c.timer=setInterval(()=>{
      if(sample&&rec.state==='recording'&&c.ctx?.state==='running')history.push(sample())
      const sec=elapsed(c)
      progress($('lens'),sec/60)
      $('elapsed').textContent=clock(sec)+','+String(Math.floor(sec*100)%100).padStart(2,'0')
      if(sec>=60)stopTracks(c)
    },40)
  }catch{if(c===capture){discardClip();say('Проверьте разрешения камеры, микрофона и поддержку видеозаписи.')}}
}
click('pauseClip',()=>{
  const c=capture
  if(!c?.rec||c.rec.state==='inactive')return
  const pause=c.rec.state==='recording'
  if(pause){c.spent=elapsed(c);c.started=null;c.rec.pause()}
  else{c.started=performance.now();c.rec.resume()}
  $('recorder').classList.toggle('paused',pause)
  $('pauseClip').setAttribute('aria-label',pause?'Продолжить':'Пауза')
  $('recHint').textContent=pause?'Пауза · камера включена':''
})
click('watch',async()=>{
  const v=$('preview')
  if(v.paused)await v.play()
  else v.pause()
})
$('preview').onplay=()=>$('watch').textContent='Ⅱ'
$('preview').onpause=()=>$('watch').textContent='▶'
$('preview').ontimeupdate=()=>{
  if(capture?.blob)progress($('lens'),$('preview').currentTime/capture.length)
}
click('retake',()=>{const once=capture.once;discardClip();openLens(once)})
click('stop',()=>stopTracks(capture))
click('discard',discardClip)
$('recorder').oncancel=discardClip
click('sendclip',()=>{
  const c=capture
  if(!c||c.sending||c.id!==active)return
  if(c.blob)return sendRecording(c)
  if(c.rec&&c.rec.state!=='inactive'){c.send=true;stopTracks(c)}
})
async function sendRecording(c){
  c.sending=true;$('sendclip').disabled=true
  try{
    const data=await encodeBlob(c.blob)
    if(c!==capture||c.id!==active||document.hidden)return
    await command('send',{id:c.id,text:'Видеосообщение',whisper:c.once?'once':null,clip:{mime:c.blob.type,data,...c.wave}})
    if(c===capture)discardClip()
    render();pump()
  }catch{
    if(c!==capture)return
    c.sending=false;$('recHint').textContent='Не отправлено. Проверьте память и очередь.';$('sendclip').disabled=false
  }
}

try{
  creating=!(await start())
  gate()
}catch{$('intro').textContent='Не удалось загрузить хранилище. Нужны HTTPS, WebAssembly и доступ к данным сайта.'}
