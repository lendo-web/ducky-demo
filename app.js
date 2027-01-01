import {start,unlock,change,state,epoch,lock} from './store.js'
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
const pending=id=>state().outbox.filter(p=>p.recipient===id)
const me=()=>state().mailbox
const command=(op,fields={})=>change({op,...fields})
const modal=id=>{if(!$(id).open)$(id).showModal()}
const hide=(id,flag)=>$(id).hidden=flag
const field=$('composer').querySelector('textarea')
const send=$('composer').querySelector('[type=submit]')
let creating=false,active=null,contacts=false,chosen,mode='',timer,secretTimer,draftTimer,channel,pc,remote,call,failures=0,retry=0
let flight=null,chain=Promise.resolve(),editing=false
const error=()=>say('Не удалось выполнить действие. Проверьте данные и состояние чата.')
function click(id,fn){$(id).onclick=()=>Promise.resolve().then(fn).catch(error)}
function submit(id,fn){$(id).onsubmit=event=>{event.preventDefault();Promise.resolve().then(fn).catch(error)}}
function theme(v){
  const dark=v==='dark'||(v==='system'&&matchMedia('(prefers-color-scheme:dark)').matches)
  document.body.className=dark?'dark':'light'
}
theme('system')
function gate(){
  $('intro').textContent=creating?'Создайте личный профиль на этом устройстве. Имя и почта останутся здесь.':'Откройте личное хранилище'
  $('loginName').placeholder=creating?'Имя · латиница, цифры, _':'Имя пользователя или почта'
  $('pass').autocomplete=creating?'new-password':'current-password'
  $('enter').textContent=creating?'Создать профиль':'Войти'
  hide('confirm',!creating);hide('email',!creating);hide('login',false)
}
function closeAll(){
  clearTimeout(timer);clearTimeout(secretTimer);clearTimeout(draftTimer)
  endCall(false);disconnect();lock()
  // Replace the document so old DOM listeners and WebAssembly state are released.
  document.body.replaceChildren()
  location.reload()
}
function resetIdle(){
  clearTimeout(timer)
  if(state())timer=setTimeout(()=>{if(call?.peer?.pc?.connectionState==='connected')resetIdle();else closeAll()},180000)
}
window.addEventListener('storagefailure',closeAll)
window.addEventListener('pagehide',()=>{if(state()){lock();document.body.replaceChildren()}})
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
for(const e of ['pointerdown','keydown','input'])document.addEventListener(e,resetIdle)
document.addEventListener('visibilitychange',()=>{
  document.body.classList.toggle('covered',document.hidden)
  if(document.hidden){
    endCall(true)
    if(current()?.protected)home().catch(closeAll)
    $('phrase').reset()
    $('login').reset()
  }
})
click('lock',closeAll)
submit('login',async()=>{
  if($('enter').disabled||Date.now()<retry)return say('Подождите несколько секунд перед следующей попыткой.')
  const name=$('loginName').value.trim().replace(/^@/,'')
  const pass=$('pass').value
  if(creating&&(!/^[A-Za-z0-9_]{3,32}$/.test(name)||pass!==$('confirm').value||pass.trim().length<14))return say('Нужны имя из 3–32 символов и два одинаковых пароля от 14 символов.')
  $('enter').disabled=true
  try{
    await unlock(pass,creating,name,$('email').value.trim())
    creating=false
    $('login').reset();hide('gate',true)
    document.querySelector('header').hidden=false
    theme(state().preferences.theme)
    if(state().ack)await command('acked',{receipt:state().ack})
    resetIdle();await home()
  }catch{
    if(state())return closeAll()
    retry=Date.now()+Math.min(30000,400*2**failures++)
    say(creating?'Проверьте имя, почту и доступ к данным сайта.':'Проверьте имя или почту и пароль.')
  }finally{$('enter').disabled=false}
})
click('dark',async()=>{
  const value=document.body.classList.contains('dark')?'light':'dark'
  await command('settings',{preferences:{...state().preferences,theme:value}})
  theme(value)
})
click('profile',()=>{
  const p=state().profile
  $('who').textContent='@'+p.name+(p.email?' · '+p.email:'')
  $('pubkey').textContent=state().identity
  modal('account')
})
function list(){
  const q=$('filter').value.toLowerCase()
  $('list').replaceChildren()
  $('home').querySelector('h1').textContent=contacts?'Контакты':'Чаты'
  for(const k of ['contacts','chats'])$(k).classList.toggle('active',contacts===(k==='contacts'))
  hide('hint',state().chats.length>1||!!q)
  for(const c of [...state().chats].sort((a,b)=>Number(b.pinned)-Number(a.pinned)||(b.messages.at(-1)?.time||0)-(a.messages.at(-1)?.time||0))){
    if(contacts&&c.id===me())continue
    if(q&&!title(c).toLowerCase().includes(q)&&(c.protected||!c.messages.some(l=>l.text.toLowerCase().includes(q))))continue
    const row=el('button','','row')
    const name=el('span',title(c))
    const status=c.protected?'Секретный чат':c.id===me()?'Личные заметки':!c.group?'Ждём ответ':online(c.id)?'Прямая связь':pending(c.id).length?'В очереди · '+pending(c.id).length:'Контакт сохранён'
    name.append(el('small',status))
    row.append(el('b',c.id===me()?'★':title(c)[0].toUpperCase()),name,el('em',c.unread&&!c.protected?c.unread:c.pinned?'◆':'›'))
    row.onclick=()=>openChat(c.id).catch(error)
    $('list').append(row)
  }
}
function render(){
  if(!state())return
  const c=current()
  hide('home',!!c);hide('chat',!c);document.querySelector('footer').hidden=!!c
  if(!c)return list()
  const notes=c.id===me(),blocked=c.locked||(!notes&&!c.group)
  $('name').textContent=c.locked?'Секретный чат':title(c)
  $('status').textContent=c.locked?'Закрыт':notes?'На устройстве':online(c.id)?'На связи · MLS':c.group?'Без связи · MLS':'Ждём ответ'
  hide('connect',notes||c.locked)
  $('connect').textContent=online(c.id)?'На связи · параметры':'Обмен и прямая связь'+(pending(c.id).length?' · '+pending(c.id).length:'')
  for(const key of ['audio','camera']){hide(key,notes||blocked);$(key).disabled=!online(c.id)}
  $('protect').disabled=false
  $('protect').classList.toggle('active',c.protected)
  $('info').disabled=blocked
  hide('composer',blocked);hide('reveal',!c.locked)
  field.disabled=blocked;$('search').disabled=blocked
  send.disabled=blocked||!field.value.trim()||editing
  const q=$('query').value.toLowerCase()
  const lines=c.messages.filter(l=>l.text.toLowerCase().includes(q))
  $('messages').replaceChildren()
  hide('empty',c.locked||!!lines.length)
  $('empty').textContent=q?'Ничего не найдено':notes?'Запишите то, что важно':'Напишите первое сообщение'
  for(const line of lines){
    const row=el('div','',line.mine?'mine':'theirs')
    row.tabIndex=0;row.setAttribute('role','button')
    if(line.reply)row.append(el('blockquote',c.messages.find(m=>m.id===line.reply)?.text||'Сообщение недоступно'))
    row.append(document.createTextNode(line.text))
    const queued=state().outbox.some(m=>m.packet===line.packet)
    row.append(el('time',[line.reaction,line.peer_reaction,line.edited?'изм.':'',line.expires?'◷':'',queued?'В очереди':'',new Date(line.time*1000).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})].filter(Boolean).join(' ')))
    row.onclick=()=>actions(line)
    row.onkeydown=e=>{if(e.key==='Enter')row.click()}
    $('messages').append(row)
  }
  if(chosen&&!c.messages.some(m=>m.id===chosen)){cancel();$('actions').close()}
  $('thread').scrollTop=$('thread').scrollHeight
}
async function home(){
  say('')
  clearTimeout(secretTimer);clearTimeout(draftTimer)
  const c=current()
  if(c&&!c.locked&&mode!=='edit'&&field.value!==c.draft)await saveDraft()
  if(c?.protected&&!c.locked){endCall(true);await command('relock')}
  active=null;cancel();field.value=$('filter').value=$('query').value=''
  for(const id of ['actions','settings','secret'])$(id).close()
  $('messages').replaceChildren();$('emojis').replaceChildren()
  hide('findbar',true);render()
}
async function openChat(id){
  if(active)await home()
  active=id;say('')
  if(!current().locked)await command('read',{id})
  field.value=current().draft;render()
}
click('back',home)
click('chats',()=>{contacts=false;list()})
click('contacts',()=>{contacts=true;list()})
$('filter').oninput=list
click('search',()=>{hide('findbar',false);$('query').focus()})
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
  hide('edit',!line.mine);hide('remove',!line.mine)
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
click('info',()=>{
  const c=current()
  $('ttl').value=c.lifetime
  $('pin').textContent=c.pinned?'Открепить':'Закрепить'
  $('identity').textContent=c.key
  hide('unprotect',!c.protected)
  modal('settings')
})
click('pin',async()=>{await command('pin',{id:active});$('settings').close()})
$('ttl').onchange=()=>command('lifetime',{id:active,seconds:Number($('ttl').value)}).catch(error)
click('unprotect',async()=>{
  if(confirm('Убрать дополнительное шифрование истории?')){
    await command('unprotect',{id:active});clearTimeout(secretTimer);$('settings').close();render()
  }
})
click('protect',async()=>{
  const c=current()
  if(c.protected&&!c.locked){endCall(true);return home()}
  $('phrase').reset();$('warning').textContent=''
  hide('again',c.locked);$('again').required=!c.locked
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
    await command(opening?'unlock':'protect',{id,pass})
    $('secret').close()
    if(!opening){endCall(true);cancel();field.value=$('query').value='';hide('findbar',true)}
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
  const saved=id===me()
  const related=id&&!saved&&!current()?.locked
  hide('offer',!related||online(id))
  hide('disconnect',!pc)
  hide('invite',!!related);hide('choice',!!related)
  hide('export',!related||!pending(id).length)
  hide('output',!output||!!(id&&outputPeer&&outputPeer!==id))
  $('guide').textContent=related?
    'Для связи в одной сети передайте предложение и получите ответ. Если связь не проходит, передайте зашифрованные сообщения файлом. Прямое соединение раскрывает контактам сетевые адреса.':
    'Создайте приглашение и передайте код лично. Второй человек вставляет его здесь, вводит имя и возвращает ответ. Приглашение может содержать сетевые адреса. Не публикуйте коды. Оба устройства должны оставаться на странице.'
  $('incoming').value=$('alias').value=$('file').value=''
  $('verify').checked=false
  report('');modal('exchange');$('exchange').scrollTop=0
}
for(const k of ['add','join','transfer','connect'])click(k,exchange)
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
  clearTimeout(deadline)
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
  try{channel.send(JSON.stringify(envelope));flight=envelope.packet}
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
  const ch=channel=conn.createDataChannel('Ducky',{negotiated:true,id:0,ordered:true})
  ch.onopen=()=>{
    if(channel!==ch)return
    clearTimeout(deadline);render();pump()
    report('Связь установлена')
  }
  ch.onmessage=({data})=>{
    chain=chain.then(async()=>{
      if(channel!==ch||!remote||typeof data!=='string'||data.length>46000)return
      const id=remote,item=JSON.parse(data)
      if(item.ack){
        if(flight!==item.ack)return
        await command('delivered',{id,packet:flight})
        if(ch===channel)flight=null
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
  deadline=setTimeout(()=>{if(pc===conn&&!online(remote))disconnect()},180000)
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
    const desc=fresh&&!$('withRTC').checked?null:await localSdp(to)
    if(!desc&&!fresh)return report('Нет прямого маршрута. Используйте передачу зашифрованных сообщений.')
    packet({kind:fresh?'invite':'connect',card:fresh?state().card:undefined,to,desc})
    report('Передайте код лично и вставьте здесь ответ.'+(desc?'':' Прямой маршрут недоступен, можно обмениваться пакетами.'))
  }finally{joining=false}
}
click('invite',()=>offer(true))
click('offer',()=>offer(false))
click('export',()=>{
  packet({kind:'messages',to:active,items:pending(active)})
  report('Передайте файл собеседнику. Импортируйте ответ для очистки очереди.')
})
async function accept(){
  const raw=$('incoming').value.trim()
  if(!raw||raw.length>6000000||!$('verify').checked)return report('Вставьте код и проверьте его источник.')
  const msg=JSON.parse(raw)
  if(msg.ducky!==1||msg.from===me()||typeof msg.from!=='string'||(msg.kind!=='invite'&&msg.to!==me()))throw Error('address')
  const name=$('alias').value.trim()
  const id=msg.from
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
    packet({kind:'receipt',to:id,receipts})
    report('Принято. Верните подтверждение, если нет прямой связи.')
  }else if(msg.kind==='receipt'){
    if(!Array.isArray(msg.receipts)||msg.receipts.length>128)throw Error('count')
    for(const p of msg.receipts)if(pending(id)[0]?.packet===p)await command('delivered',{id,packet:p})
    report('Подтверждение принято.')
    hide('output',true)
  }else if(msg.kind!=='connected')throw Error('kind')
  if(['response','connected'].includes(msg.kind)&&msg.desc&&pc?.signalingState==='have-local-offer'){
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
  $('calling').close()
}
function beginCall(id,video,offer){
  if(call||!online(id)||find(id).locked||document.hidden)return
  const peer=new DuckyPeer(async event=>{
    if(!online(id))throw Error('offline')
    await command('action',{id,event});pump()
  },(event,stream)=>{
    if(call?.peer!==peer)return
    if(event==='ended'){call=null;endCall(false);return}
    if(event==='connected'){
      $('calltitle').textContent=title(find(id))
      $('calltext').textContent='На связи · WebRTC'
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
  if(event.action==='offer')beginCall(id,event.video,event)
  else if(call?.id===id)call.peer.handle(event).catch(()=>endCall())
}
click('audio',()=>beginCall(active,false))
click('camera',()=>beginCall(active,true))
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
setInterval(async()=>{
  if(!state()?.profile||document.hidden)return
  if(state().chats.some(c=>c.messages.some(m=>m.expires&&m.expires<=Date.now()/1000))){
    try{await command('open');render()}catch{closeAll()}
  }
},1000)
try{
  creating=!(await start())
  gate()
}catch{$('intro').textContent='Не удалось загрузить хранилище. Нужны HTTPS, WebAssembly и доступ к данным сайта.'}
