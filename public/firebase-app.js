import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore, doc, getDoc, setDoc, onSnapshot, runTransaction, serverTimestamp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
const $=s=>document.querySelector(s);
const show=(el,v)=>{if(typeof el==='string')el=$(el);if(el)el.hidden=!v};
const message=t=>{$('#authMessage').textContent=t};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cfg=window.FIREBASE_CONFIG;
if(!cfg?.apiKey||cfg.apiKey.startsWith('PASTE_')||!cfg.projectId||cfg.projectId.startsWith('PASTE_')){
 message('Откройте public/firebase-config.js и вставьте параметры Firebase Web App перед публикацией.');
 show('#signIn',false);
 throw new Error('Firebase config is missing');
}
const app=initializeApp(cfg),auth=getAuth(app),db=getFirestore(app);
const ARCHIVE={id:'current',title:'Архив: Sprint 148 → 149 (снимок 30.11)',archive:true};
let ref=null,reportId=null,loadedGenerated=null,mounted=false,stopListener=null,stopIndex=null,cloudRevision=0,pending=0,writeQueue=Promise.resolve();
const provider=new GoogleAuthProvider();provider.setCustomParameters({prompt:'select_account'});
$('#signIn').addEventListener('click',async()=>{try{message('Открываем вход через Google…');await signInWithPopup(auth,provider)}catch(e){message('Не удалось войти через Google: '+e.message)}});
const logout=async()=>{if(stopListener)stopListener();if(stopIndex)stopIndex();stopListener=stopIndex=null;show('#reportApp',false);show('#authGate',true);await signOut(auth);location.reload()};
$('#signOut').addEventListener('click',logout);$('#cloudLogout').addEventListener('click',logout);
const hasSeed=s=>s&&Array.isArray(s.records)&&s.teams&&s.rules?.completed;
function noteSync(txt){$('#cloudSaveStatus').textContent=txt}
const fmtTime=iso=>{if(!iso)return'';const d=new Date(iso);return d.toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})};
const wantedReport=()=>{const m=/(?:^|[#&])r=([\w-]+)/.exec(location.hash);return m?m[1]:null};

const cloud={
 initialPatch:null,
 userEmail:null,
 savePatch(nextPatch){
  const expectedRevision=cloudRevision+pending;
  pending++; noteSync('Сохранение…');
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
   noteSync('Сохранено');
  }).catch(async e=>{
   noteSync(e.message==='EDIT_CONFLICT'?'Конфликт изменений':'Ошибка сохранения');
   if(e.message==='EDIT_CONFLICT'){
    const latest=await getDoc(ref);
    if(latest.exists()){
      cloudRevision=latest.data().revision||0;
      window.applySprintCloudPatch?.(latest.data().patch);
    }
    alert('Другой сотрудник изменил отчёт одновременно с вами. Показана актуальная версия. Повторите своё изменение.');
   }else alert('Не удалось сохранить изменение: '+e.message);
   throw e;
  }).finally(()=>{pending=Math.max(0,pending-1)});
  writeQueue=task;
  return task;
 }
};

// ---- Report picker and Jira sync controls -------------------------------------------
function renderReportPicker(list){
 const sel=$('#reportSelect');if(!sel)return;
 sel.innerHTML=list.map(r=>'<option value="'+esc(r.id)+'"'+(r.id===reportId?' selected':'')+'>'+esc(r.title||r.id)+'</option>').join('');
 sel.hidden=list.length<2;
}
$('#reportSelect')?.addEventListener('change',e=>{location.hash='r='+e.target.value;location.reload()});

function renderSyncState(sync){
 const box=$('#syncStatus'),btn=$('#syncBtn');if(!box||!btn)return;
 const endpoint=window.SYNC_ENDPOINT;
 btn.disabled=!endpoint||sync?.state==='running';
 btn.title=endpoint?'Загрузить актуальные данные из Jira. Ручные правки сохраняются.':'Кнопка заработает после настройки Cloudflare Worker';
 box.className='sync-state '+(sync?.state||'none');
 if(!sync){box.textContent='Jira: ещё не синхронизировалось';return}
 const last=sync.lastSuccessAt?'последнее обновление '+fmtTime(sync.lastSuccessAt):'успешных обновлений ещё не было';
 if(sync.state==='running'){box.textContent='Обновляем из Jira…'+(sync.requestedBy?' (запустил '+sync.requestedBy+')':'');return}
 if(sync.state==='requested'){box.textContent='Запрос отправлен, ждём запуска…';return}
 if(sync.state==='error'){box.innerHTML='Ошибка синхронизации: '+esc(sync.error||'неизвестно')+(sync.runUrl?' · <a href="'+esc(sync.runUrl)+'" target="_blank" rel="noopener">журнал</a>':'')+' · '+esc(last);return}
 box.textContent='Jira: '+last+(sync.summary?.warnings?' · предупреждений: '+sync.summary.warnings:'');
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
  renderSyncState({...(lastSyncState||{}),state:'error',error:'запрос не отправлен: '+e.message});
  btn.disabled=false;
 }
});

function watchIndex(){
 stopIndex=onSnapshot(doc(db,'reports','index'),s=>{
  const d=s.exists()?s.data():{};
  lastSyncState=d.sync||null;
  renderSyncState(lastSyncState);
  renderReportPicker(d.reports?.length?d.reports:[ARCHIVE]);
 },e=>{console.warn('index subscription failed',e)});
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
   message('База отчёта ещё пуста. Вы можете загрузить исходный JSON из папки private.');
   show('#seedPanel',true);return;
  }
  throw new Error('Отчёт '+reportId+' не найден');
 }
 const data=snap.data();
 let base=data.snapshot;
 if(reportId!=='current'){
  const j=await getDoc(doc(db,'reports',reportId,'jira','snapshot'));
  if(!j.exists())throw new Error('Данные Jira для отчёта '+reportId+' ещё не загружены');
  base=j.data();
 }
 if(!hasSeed(base))throw new Error('Недопустимый формат отчёта в Firestore');
 loadedGenerated=data.meta?.snapshotGenerated||base.generated||null;
 window.__reportSnapshot=base;
 cloudRevision=data.revision||0;
 cloud.initialPatch=data.patch||null;
 cloud.userEmail=auth.currentUser?.email||null;
 if(!mounted){
  mounted=true;
  show('#authGate',false);show('#reportApp',true);
  window.initSprintDashboard(base,cloud);
  $('#cloudSignedUser').textContent=auth.currentUser?.email||'';
  noteSync('Firestore подключён');
  renderReportPicker(list);
  watchIndex();
 }
 stopListener=onSnapshot(ref,s=>{
  if(!s.exists()||!mounted||pending>0||s.metadata.hasPendingWrites)return;
  const d=s.data(),rev=d.revision||0;
  if(rev>cloudRevision){cloudRevision=rev;window.applySprintCloudPatch?.(d.patch);noteSync('Обновлено коллегой')}
  const gen=d.meta?.snapshotGenerated;
  if(gen&&loadedGenerated&&gen!==loadedGenerated){
   loadedGenerated=gen;
   if(document.body.classList.contains('is-editing')){noteSync('Данные Jira обновлены — перезагрузите страницу после правок')}
   else location.reload();
  }
 },e=>{console.error('Firestore subscription failed',e);noteSync('Ошибка синхронизации')});
}
$('#seedUpload').addEventListener('click',async()=>{
 try{
  const file=$('#seedFile').files?.[0];if(!file)throw new Error('Выберите JSON из папки private.');
  const seed=JSON.parse(await file.text());if(!hasSeed(seed))throw new Error('Это не файл report_seed_PRIVATE.json.');
  if(!confirm('Загрузить защищённый отчёт в Firestore? Это действие создаст общую исходную версию для всех приглашённых сотрудников.'))return;
  const r=doc(db,'reports','current');
  const exists=await getDoc(r);if(exists.exists())throw new Error('Отчёт уже существует; первоначальный импорт отменён.');
  message('Загружаем отчёт в Firestore…');
  await setDoc(r,{snapshot:seed,patch:null,revision:0,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),updatedBy:auth.currentUser?.email||''});
  show('#seedPanel',false);await boot();
 }catch(e){message('Не удалось загрузить отчёт: '+e.message)}
});
onAuthStateChanged(auth,async user=>{
 if(!user){show('#reportApp',false);show('#authGate',true);show('#seedPanel',false);show('#signOut',false);show('#signIn',true);message('Войдите через Google, чтобы открыть отчёт.');return}
 $('#authEmail').textContent=user.email||'';
 show('#signIn',false);show('#signOut',true);
 message('Проверяем доступ к отчёту…');
 try{await boot()}catch(e){
  console.warn('Dashboard access/initialization failed',e);
  message(e.code==='permission-denied'?'Доступ запрещён. Проверьте, что этот email есть в Firestore → allowedUsers с active=true.':'Не удалось загрузить отчёт: '+e.message);
 }
});
