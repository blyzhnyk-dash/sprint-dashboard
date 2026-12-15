import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore, doc, getDoc, setDoc, onSnapshot, runTransaction, serverTimestamp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
const $=s=>document.querySelector(s);
const show=(el,v)=>{if(typeof el==='string')el=$(el);if(el)el.hidden=!v};
const message=t=>{$('#authMessage').textContent=t};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cfg=window.FIREBASE_CONFIG;
if(!cfg?.apiKey||cfg.apiKey.startsWith('PASTE_')||!cfg.projectId||cfg.projectId.startsWith('PASTE_')){
 message('Відкрийте public/firebase-config.js і вставте параметри Firebase Web App перед публікацією.');
 show('#signIn',false);
 throw new Error('Firebase config is missing');
}
const app=initializeApp(cfg),auth=getAuth(app),db=getFirestore(app);
const ARCHIVE={id:'current',title:'Архів: Sprint 148 → 149 (знімок 30.11)',archive:true};
let ref=null,reportId=null,loadedGenerated=null,mounted=false,stopListener=null,stopIndex=null,cloudRevision=0,pending=0,writeQueue=Promise.resolve();
const provider=new GoogleAuthProvider();provider.setCustomParameters({prompt:'select_account'});
$('#signIn').addEventListener('click',async()=>{try{message('Відкриваємо вхід через Google…');await signInWithPopup(auth,provider)}catch(e){message('Не вдалося увійти через Google: '+e.message)}});
const logout=async()=>{if(stopListener)stopListener();if(stopIndex)stopIndex();stopListener=stopIndex=null;show('#reportApp',false);show('#authGate',true);await signOut(auth);location.reload()};
$('#signOut').addEventListener('click',logout);$('#cloudLogout').addEventListener('click',logout);
const hasSeed=s=>s&&Array.isArray(s.records)&&s.teams&&s.rules?.completed;
function noteSync(txt){$('#cloudSaveStatus').textContent=txt}
const fmtTime=iso=>{if(!iso)return'';const d=new Date(iso);return d.toLocaleString('uk-UA',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})};
const wantedReport=()=>{const m=/(?:^|[#&])r=([\w-]+)/.exec(location.hash);return m?m[1]:null};

const cloud={
 initialPatch:null,
 userEmail:null,
 savePatch(nextPatch){
  const expectedRevision=cloudRevision+pending;
  pending++; noteSync('Збереження…');
  const task=writeQueue.catch(()=>{}).then(async()=>{
   const revision=await runTransaction(db,async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists())throw new Error('REPORT_NOT_FOUND');
    const current=snap.data().revision||0;
    if(current!==expectedRevision)throw new Error('EDIT_CONFLICT');
    tx.update(ref,{patch:nextPatch,revision:current+1,updatedAt:serverTimestamp(),updatedBy:auth.currentUser?.email||''});
    return current+1;
   });
   cloudRevision=revision;
   noteSync('Збережено');
  }).catch(async e=>{
   noteSync(e.message==='EDIT_CONFLICT'?'Конфлікт змін':'Помилка збереження');
   if(e.message==='EDIT_CONFLICT'){
    const latest=await getDoc(ref);
    if(latest.exists()){
      cloudRevision=latest.data().revision||0;
      window.applySprintCloudPatch?.(latest.data().patch);
    }
    alert('Інший співробітник змінив звіт одночасно з вами. Показано актуальну версію. Повторіть свою зміну.');
   }else alert('Не вдалося зберегти зміну: '+e.message);
   throw e;
  }).finally(()=>{pending=Math.max(0,pending-1)});
  writeQueue=task;
  return task;
 }
};

// ---- Report picker and Jira sync controls -------------------------------------------
let pendingNewReport=null;
function renderNewSprintBtn(list){
 const b=$('#newSprintBtn');if(!b)return;
 const snap=window.__reportSnapshot,n=snap?.format==='sprint-report-v2'?snap.nextSprint:null;
 const top=Math.max(...list.filter(r=>!r.archive).map(r=>r.sprint||0));
 const show=isSyncAdmin()&&!!n&&!!window.SYNC_ENDPOINT&&snap.sprint===top&&!list.some(r=>r.sprint===n);
 b.hidden=!show;if(show)b.textContent='＋ Новий звіт: Sprint '+n;
 if(pendingNewReport&&list.some(r=>r.id===pendingNewReport)){const id=pendingNewReport;pendingNewReport=null;location.hash='r='+id;location.reload()}
}
function renderReportPicker(list){
 renderNewSprintBtn(list);
 const sel=$('#reportSelect');if(!sel)return;
 sel.innerHTML=list.map(r=>'<option value="'+esc(r.id)+'"'+(r.id===reportId?' selected':'')+'>'+esc(r.title||r.id)+'</option>').join('');
 sel.hidden=list.length<2;
}
$('#reportSelect')?.addEventListener('change',e=>{location.hash='r='+e.target.value;location.reload()});

const isSyncAdmin=()=>(window.SYNC_ADMINS||[]).map(x=>x.toLowerCase()).includes(String(auth.currentUser?.email||'').toLowerCase());
const reportLocked=()=>!!(window.__reportMeta?.frozen||window.__reportSnapshot?.sprintState==='closed');
function renderSyncState(sync){
 const box=$('#syncStatus'),btn=$('#syncBtn');if(!box||!btn)return;
 const endpoint=window.SYNC_ENDPOINT;
 btn.hidden=!isSyncAdmin();
 btn.disabled=!endpoint||sync?.state==='running'||reportLocked();
 btn.title=reportLocked()?'Спринт закрито — дані зафіксовано, оновлення з Jira заблоковано':endpoint?'Завантажити актуальні дані з Jira. Ручні правки зберігаються.':'Кнопка запрацює після налаштування Cloudflare Worker';
 if(reportLocked())btn.textContent='🔒 Спринт закрито';
 box.className='sync-state '+(sync?.state||'none');
 if(!sync){box.textContent='Jira: ще не синхронізувалося';return}
 const last=sync.lastSuccessAt?'останнє оновлення '+fmtTime(sync.lastSuccessAt):'успішних оновлень ще не було';
 if(sync.state==='running'){box.textContent='Оновлюємо з Jira…'+(sync.requestedBy?' (запустив '+sync.requestedBy+')':'');return}
 if(sync.state==='requested'){box.textContent='Запит надіслано, чекаємо запуску…';return}
 if(sync.state==='error'){box.innerHTML='Помилка синхронізації: '+esc(sync.error||'невідомо')+(sync.runUrl?' · <a href="'+esc(sync.runUrl)+'" target="_blank" rel="noopener">журнал</a>':'')+' · '+esc(last);return}
 box.textContent='Jira: '+last+(sync.summary?.warnings?' · попереджень: '+sync.summary.warnings:'');
}
let lastSyncState=null;
$('#syncBtn')?.addEventListener('click',async()=>{
 const endpoint=window.SYNC_ENDPOINT;if(!endpoint)return;
 const btn=$('#syncBtn');btn.disabled=true;
 renderSyncState({...(lastSyncState||{}),state:'requested'});
 try{
  const token=await auth.currentUser.getIdToken();
  const sprint=window.__reportSnapshot?.format==='sprint-report-v2'?String(window.__reportSnapshot.sprint):'';
  const res=await fetch(endpoint.replace(/\/$/,'')+'/sync',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({sprint})});
  const body=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(body.error||('HTTP '+res.status));
 }catch(e){
  renderSyncState({...(lastSyncState||{}),state:'error',error:'запит не надіслано: '+e.message});
  btn.disabled=false;
 }
});

$('#newSprintBtn')?.addEventListener('click',async()=>{
 const n=window.__reportSnapshot?.nextSprint;if(!n)return;
 if(!confirm('Створити звіт за Sprint '+n+'?\n\nСпершу поточний спринт отримає фінальне оновлення з Jira (якщо він уже закритий у Jira) і буде зафіксований. Правки плану на Sprint '+n+' перенесуться в новий звіт. Ручні правки поточного звіту не зміняться.'))return;
 const b=$('#newSprintBtn');b.disabled=true;
 renderSyncState({...(lastSyncState||{}),state:'requested'});
 try{
  const token=await auth.currentUser.getIdToken();
  const res=await fetch(window.SYNC_ENDPOINT.replace(/\/$/,'')+'/sync',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({sprint:String(n),mode:'new'})});
  const body=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(body.error||('HTTP '+res.status));
  pendingNewReport='sprint-'+n;
 }catch(e){renderSyncState({...(lastSyncState||{}),state:'error',error:'запит не надіслано: '+e.message});b.disabled=false}
});

function watchIndex(){
 stopIndex=onSnapshot(doc(db,'reports','index'),s=>{
  const d=s.exists()?s.data():{};
  lastSyncState=d.sync||null;
  renderSyncState(lastSyncState);
  renderReportPicker(d.reports?.length?d.reports:[ARCHIVE]);
 },e=>{console.warn('index subscription failed',e)});
}

// Snapshots are stored gzip-compressed (base64), possibly split into parts (Firestore 1 MiB limit).
async function unpackSnapshot(id,d){
 if(d.encoding!=='gzip-base64')return d;
 let b64=d.data||'';
 for(let i=1;i<(d.parts||1);i++){const p=await getDoc(doc(db,'reports',id,'jira','snapshot-'+i));if(!p.exists())throw new Error('Частина знімка '+i+' відсутня');b64+=p.data().data}
 const bin=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
 const text=await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
 return JSON.parse(text);
}

// ---- Boot ---------------------------------------------------------------------------
async function loadIndex(){
 try{const s=await getDoc(doc(db,'reports','index'));return s.exists()?s.data():{}}
 catch(e){if(e.code==='permission-denied')throw e;return{}}
}
async function boot(){
 const index=await loadIndex();
 const list=index.reports?.length?index.reports:[ARCHIVE];
 const wanted=wantedReport();
 reportId=list.some(r=>r.id===wanted)?wanted:(index.latest&&list.some(r=>r.id===index.latest)?index.latest:'current');
 ref=doc(db,'reports',reportId);
 const snap=await getDoc(ref);
 if(!snap.exists()){
  if(reportId==='current'){
   message('База звіту ще порожня. Ви можете завантажити вихідний JSON із папки private.');
   show('#seedPanel',true);return;
  }
  throw new Error('Звіт '+reportId+' не знайдено');
 }
 const data=snap.data();
 let base=data.snapshot;
 if(reportId!=='current'){
  const j=await getDoc(doc(db,'reports',reportId,'jira','snapshot'));
  if(!j.exists())throw new Error('Дані Jira для звіту '+reportId+' ще не завантажені');
  base=await unpackSnapshot(reportId,j.data());
 }
 if(!hasSeed(base))throw new Error('Неприпустимий формат звіту у Firestore');
 loadedGenerated=data.meta?.snapshotGenerated||base.generated||null;
 window.__reportSnapshot=base;
 window.__reportMeta=data.meta||{};
 cloudRevision=data.revision||0;
 cloud.initialPatch=data.patch||null;
 cloud.userEmail=auth.currentUser?.email||null;
 if(!mounted){
  mounted=true;
  show('#authGate',false);show('#reportApp',true);
  window.initSprintDashboard(base,cloud);
  $('#cloudSignedUser').textContent=auth.currentUser?.email||'';
  noteSync('Firestore підключено');
  renderReportPicker(list);
  watchIndex();
 }
 stopListener=onSnapshot(ref,s=>{
  if(!s.exists()||!mounted||pending>0||s.metadata.hasPendingWrites)return;
  const d=s.data(),rev=d.revision||0;
  if(rev>cloudRevision){cloudRevision=rev;window.applySprintCloudPatch?.(d.patch);noteSync('Оновлено колегою')}
  const gen=d.meta?.snapshotGenerated;
  if(gen&&loadedGenerated&&gen!==loadedGenerated){
   loadedGenerated=gen;
   if(document.body.classList.contains('is-editing')){noteSync('Дані Jira оновлено — перезавантажте сторінку після правок')}
   else location.reload();
  }
 },e=>{console.error('Firestore subscription failed',e);noteSync('Помилка синхронізації')});
}
$('#seedUpload').addEventListener('click',async()=>{
 try{
  const file=$('#seedFile').files?.[0];if(!file)throw new Error('Виберіть JSON із папки private.');
  const seed=JSON.parse(await file.text());if(!hasSeed(seed))throw new Error('Це не файл report_seed_PRIVATE.json.');
  if(!confirm('Завантажити захищений звіт у Firestore? Це створить спільну вихідну версію для всіх запрошених співробітників.'))return;
  const r=doc(db,'reports','current');
  const exists=await getDoc(r);if(exists.exists())throw new Error('Звіт уже існує; початковий імпорт скасовано.');
  message('Завантажуємо звіт у Firestore…');
  await setDoc(r,{snapshot:seed,patch:null,revision:0,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),updatedBy:auth.currentUser?.email||''});
  show('#seedPanel',false);await boot();
 }catch(e){message('Не вдалося завантажити звіт: '+e.message)}
});
onAuthStateChanged(auth,async user=>{
 if(!user){show('#reportApp',false);show('#authGate',true);show('#seedPanel',false);show('#signOut',false);show('#signIn',true);message('Увійдіть через Google, щоб відкрити звіт.');return}
 $('#authEmail').textContent=user.email||'';
 show('#signIn',false);show('#signOut',true);
 message('Перевіряємо доступ до звіту…');
 try{await boot()}catch(e){
  console.warn('Dashboard access/initialization failed',e);
  message(e.code==='permission-denied'?'Доступ заборонено. Перевірте, що цей email є у Firestore → allowedUsers з active=true.':'Не вдалося завантажити звіт: '+e.message);
 }
});
