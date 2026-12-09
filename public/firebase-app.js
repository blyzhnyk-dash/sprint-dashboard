import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore, doc, getDoc, setDoc, onSnapshot, runTransaction, serverTimestamp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
const $=s=>document.querySelector(s);
const show=(el,v)=>{if(typeof el==='string')el=$(el);if(el)el.hidden=!v};
const message=t=>{$('#authMessage').textContent=t};
const cfg=window.FIREBASE_CONFIG;
if(!cfg?.apiKey||cfg.apiKey.startsWith('PASTE_')||!cfg.projectId||cfg.projectId.startsWith('PASTE_')){
 message('Откройте public/firebase-config.js и вставьте параметры Firebase Web App перед публикацией.');
 show('#signIn',false);
 throw new Error('Firebase config is missing');
}
const app=initializeApp(cfg),auth=getAuth(app),db=getFirestore(app),ref=doc(db,'reports','current');
let mounted=false,stopListener=null,cloudRevision=0,pending=0,writeQueue=Promise.resolve();
const provider=new GoogleAuthProvider();provider.setCustomParameters({prompt:'select_account'});
$('#signIn').addEventListener('click',async()=>{try{message('Открываем вход через Google…');await signInWithPopup(auth,provider)}catch(e){message('Не удалось войти через Google: '+e.message)}});
const logout=async()=>{if(stopListener)stopListener();stopListener=null;show('#reportApp',false);show('#authGate',true);await signOut(auth);location.reload()};
$('#signOut').addEventListener('click',logout);$('#cloudLogout').addEventListener('click',logout);
const hasSeed=s=>s&&Array.isArray(s.records)&&Array.isArray(s.nextPlan)&&s.teams&&s.rules?.completed;
function noteSync(txt){$('#cloudSaveStatus').textContent=txt}
const cloud={
 initialPatch:null,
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
   noteSync('Сохранено в Firestore');
  }).catch(async e=>{
   noteSync(e.message==='EDIT_CONFLICT'?'Конфликт изменений':'Ошибка сохранения');
   if(e.message==='EDIT_CONFLICT'){
    const latest=await getDoc(ref);
    if(latest.exists()){
      cloudRevision=latest.data().revision||0;
      window.applySprintCloudPatch?.(latest.data().patch);
    }
    alert('Другой сотрудник изменил отчёт одновременно с вами. Показана актуальная версия из Firestore. Повторите своё изменение.');
   }else alert('Не удалось сохранить изменение в Firestore: '+e.message);
   throw e;
  }).finally(()=>{pending=Math.max(0,pending-1)});
  writeQueue=task;
  return task;
 }
};
async function boot(){
 const snap=await getDoc(ref);
 if(!snap.exists()){
  message('База отчёта ещё пуста. Вы можете загрузить исходный JSON из папки private.');
  show('#seedPanel',true);return;
 }
 const data=snap.data();
 if(!hasSeed(data.snapshot))throw new Error('Недопустимый формат базового отчёта в Firestore');
 cloudRevision=data.revision||0;
 cloud.initialPatch=data.patch||null;
 if(!mounted){
  mounted=true;
  show('#authGate',false);show('#reportApp',true);
  window.initSprintDashboard(data.snapshot,cloud);
  $('#cloudSignedUser').textContent=auth.currentUser?.email||'';
  noteSync('Firestore подключён');
 }
 stopListener=onSnapshot(ref,s=>{
  if(!s.exists()||!mounted||pending>0||s.metadata.hasPendingWrites)return;
  const d=s.data(),rev=d.revision||0;
  if(rev>cloudRevision){cloudRevision=rev;window.applySprintCloudPatch?.(d.patch);noteSync('Обновлено коллегой')}
 },e=>{console.error('Firestore subscription failed',e);noteSync('Ошибка синхронизации')});
}
$('#seedUpload').addEventListener('click',async()=>{
 try{
  const file=$('#seedFile').files?.[0];if(!file)throw new Error('Выберите JSON из папки private.');
  const seed=JSON.parse(await file.text());if(!hasSeed(seed))throw new Error('Это не файл report_seed_PRIVATE.json.');
  if(!confirm('Загрузить защищённый отчёт в Firestore? Это действие создаст общую исходную версию для всех приглашённых сотрудников.'))return;
  const exists=await getDoc(ref);if(exists.exists())throw new Error('Отчёт уже существует; первоначальный импорт отменён.');
  message('Загружаем отчёт в Firestore…');
  await setDoc(ref,{snapshot:seed,patch:null,revision:0,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),updatedBy:auth.currentUser?.email||''});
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
