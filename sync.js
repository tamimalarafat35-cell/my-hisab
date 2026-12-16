// Cloud sync, daily cloud snapshots and device sign-out, using Firebase.
// Each record (entry, person, tender…) is its own cloud document, so edits made on
// the phone and the Mac at the same time don't overwrite each other.
// Loaded as a module after the main script; it uses the main script's globals (db, save, render…).
import { FIREBASE_CONFIG } from './firebase-config.js';
if(!FIREBASE_CONFIG || !FIREBASE_CONFIG.apiKey) throw new Error('Cloud sync is not set up yet (firebase-config.js)');
const V = '13.5.1', CDN = `https://www.gstatic.com/firebasejs/${V}`;
const { initializeApp } = await import(`${CDN}/firebase-app.js`);
const { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } = await import(`${CDN}/firebase-auth.js`);
const { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, getDoc, getDocs,
  getDocsFromServer, onSnapshot, writeBatch, setDoc, deleteDoc, serverTimestamp, terminate, clearIndexedDbPersistence }
  = await import(`${CDN}/firebase-firestore.js`);

const COLLS = ['accounts','people','entries','cats','tenders','securities','partners','recurring'];
const K = { shadow:'hisab-cloud-shadow', uid:'hisab-cloud-uid', dev:'hisab-device-id', snap:'hisab-snap-day' };
const KEEP_SNAPS = 30;

const app = initializeApp(FIREBASE_CONFIG);
const auth = getAuth(app);
const fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });

let user = null, shadow = null, unsubItems = null, unsubDev = null, status = 'off', busy = false;
let devId = localStorage.getItem(K.dev) || (localStorage.setItem(K.dev, uid()), localStorage.getItem(K.dev));
const col = name => collection(fs, 'users', user.uid, name);
const ref = (name, id) => doc(fs, 'users', user.uid, name, id);

/* ---------- record map: one key per record ---------- */
function hash(s){ let h1=0x811c9dc5, h2=0x2545f491; for(let i=0;i<s.length;i++){ const c=s.charCodeAt(i); h1=Math.imul(h1^c,16777619); h2=Math.imul(h2^c,2246822519); } return (h1>>>0).toString(36)+(h2>>>0).toString(36)+s.length.toString(36); }
function flatten(d){
  const m = {};
  d.spaces.forEach((s,i) => {
    const meta = {_i:i}; for(const k in s) if(!COLLS.includes(k)) meta[k] = s[k];
    m['s~'+s.id] = JSON.stringify(meta);
    for(const c of COLLS) (s[c]||[]).forEach((it,j) => { if(it && it.id) m[`r~${s.id}~${c}~${it.id}`] = JSON.stringify(c==='entries' ? it : {...it, _i:j}); });
  });
  return m;
}
function unflatten(m, prev){
  const metas = {}, items = {};
  for(const [k,v] of Object.entries(m)){
    const p = k.split('~');
    if(p[0]==='s') metas[p[1]] = JSON.parse(v);
    else ((items[p[1]] ??= {})[p[2]] ??= []).push(JSON.parse(v));
  }
  return Object.values(metas).sort((a,b)=>a._i-b._i).map(meta => {
    const s = {...meta}; delete s._i;
    for(const c of COLLS){
      let arr = items[s.id]?.[c] || [];
      if(c==='entries'){ const pos = new Map((prev?.spaces.find(x=>x.id===s.id)?.entries||[]).map((e,i)=>[e.id,i])); arr.sort((a,b)=>(pos.get(a.id)??1e9)-(pos.get(b.id)??1e9)); }
      else arr = arr.sort((a,b)=>(a._i??0)-(b._i??0)).map(o => { const x={...o}; delete x._i; return x; });
      s[c] = arr;
    }
    return s;
  });
}
// Replace the local records with a record map, keeping this device's own settings
function applyMap(m){
  const spaces = unflatten(m, db);
  if(!spaces.length) return false;
  db = migrate({v:db.v, current:db.current, lastBackup:db.lastBackup, pinHash:db.pinHash, spaces});
  localStorage.setItem(KEY, JSON.stringify(db));
  return true;
}
const hashAll = m => Object.fromEntries(Object.entries(m).map(([k,v])=>[k,hash(v)]));
const saveShadow = () => localStorage.setItem(K.shadow, JSON.stringify(shadow));
function loadShadow(){ try{ return JSON.parse(localStorage.getItem(K.shadow)); }catch(e){ return null; } }

/* ---------- upload local changes ---------- */
function push(){
  if(!user || !shadow) return;
  const cur = flatten(db), ops = [];
  for(const k in cur){ const h = hash(cur[k]); if(h !== shadow[k]){ ops.push([k, {d:cur[k], t:serverTimestamp(), dev:devId}]); shadow[k] = h; } }
  for(const k in shadow) if(!(k in cur)){ ops.push([k, {del:true, t:serverTimestamp(), dev:devId}]); delete shadow[k]; }
  if(!ops.length) return;
  saveShadow();
  for(let i=0; i<ops.length; i+=400){
    const b = writeBatch(fs);
    ops.slice(i,i+400).forEach(([k,v]) => b.set(ref('items',k), v));
    b.commit().catch(e => { console.error(e); setStatus('error'); });
  }
  if(status==='synced') setStatus('saving');
}
window.__onSave = push;

/* ---------- download changes from other devices ---------- */
function subscribe(){
  unsubItems?.();
  unsubItems = onSnapshot(col('items'), {includeMetadataChanges:true}, snap => {
    let m = null;
    for(const ch of snap.docChanges()){
      if(ch.type==='removed' || ch.doc.metadata.hasPendingWrites) continue;
      const k = ch.doc.id, v = ch.doc.data();
      if(v.del){ if(k in shadow){ (m ??= flatten(db)); delete m[k]; delete shadow[k]; } continue; }
      const h = hash(v.d);
      if(shadow[k] === h) continue;
      (m ??= flatten(db))[k] = v.d; shadow[k] = h;
    }
    if(m){ applyMap(m); saveShadow(); render(); }
    setStatus(snap.metadata.hasPendingWrites ? 'saving' : snap.metadata.fromCache ? 'offline' : 'synced');
  }, e => { console.error(e); setStatus('error'); });
  unsubDev?.();
  unsubDev = onSnapshot(ref('devices', devId), s => { if(s.exists() && s.data().revoked) wipeDevice('This device was signed out from another device. Your records are safe in the cloud.'); });
}
function setStatus(s){ if(s===status) return; status = s; if(['home','settings'].includes(state.tab) && !busy) render(); }

/* ---------- first sign-in on a device ---------- */
const recordCount = d => d.spaces.reduce((a,s)=>a+s.entries.length+s.people.length+s.tenders.length+s.securities.length+s.recurring.length+s.partners.length,0);
const isEmpty = d => recordCount(d)===0 && d.spaces.every(s=>s.accounts.every(a=>!+a.opening));
function askChoice(local, cloudN){
  return new Promise(res => {
    window.__cloudChoice = c => { closeSheet(); res(c); };
    openSheet(`<h3>Records found in both places</h3>
    <p style="font-size:14px">Your cloud already has <b>${cloudN}</b> records, and this device has <b>${local}</b> records that aren't in the cloud yet.</p>
    <button class="btn block" onclick="__cloudChoice('merge')">Combine both (recommended)</button>
    <div class="note" style="margin-top:8px">Keeps everything from the cloud and adds this device's records to it.</div>
    <button class="btn ghost block" onclick="__cloudChoice('cloud')">Use only the cloud records</button>
    <div class="note" style="margin-top:8px">This device's own records are replaced by the cloud ones.</div>`);
  });
}
async function firstSync(){
  busy = true; setStatus('connecting'); render();
  let snap;
  try{ snap = await getDocsFromServer(col('items')); }
  catch(e){ busy = false; toast('No internet. Connect and tap Sign in again.'); await signOut(auth); return false; }
  const cloud = {}; snap.forEach(d => { const v=d.data(); if(!v.del) cloud[d.id] = v.d; });
  const local = flatten(db);
  if(!Object.keys(cloud).length){
    shadow = {}; saveShadow(); push();                                    // first device: upload everything
  } else if(isEmpty(db)){
    applyMap(cloud); shadow = hashAll(cloud); saveShadow();               // new device: take the cloud records
  } else {
    const extra = Object.keys(local).filter(k => k.startsWith('r~') && !(k in cloud)).length;
    const choice = extra ? await askChoice(extra, Object.keys(cloud).filter(k=>k.startsWith('r~')).length) : 'cloud';
    let m = {...cloud};
    if(choice==='merge'){
      const cloudSpaces = Object.entries(cloud).filter(([k])=>k.startsWith('s~')).map(([,v])=>JSON.parse(v));
      // An empty default section with the same name as a cloud section would just be a duplicate
      const skip = new Set(db.spaces.filter(s => !s.entries.length && !s.people.length && !s.tenders.length && !s.securities.length
        && cloudSpaces.some(c => c.kind===s.kind && c.name===s.name && c.id!==s.id)).map(s=>s.id));
      for(const [k,v] of Object.entries(local)) if(!skip.has(k.split('~')[1])) m[k] = v;
      // Likewise drop an empty cloud section that duplicates a section this device has records in
      const hasRecords = id => Object.keys(cloud).some(k => k.startsWith(`r~${id}~`) && !/~(cats|accounts)~/.test(k));
      const dupCloud = cloudSpaces.filter(c => !hasRecords(c.id) && db.spaces.some(s => s.kind===c.kind && s.name===c.name && s.id!==c.id && !skip.has(s.id)));
      for(const c of dupCloud) for(const k of Object.keys(m)) if(k.split('~')[1]===c.id) delete m[k];
    }
    applyMap(m); shadow = hashAll(cloud); saveShadow(); push();
  }
  localStorage.setItem(K.uid, user.uid);
  busy = false;
  return true;
}

/* ---------- sign in / out ---------- */
async function connect(u){
  user = u;
  if(localStorage.getItem(K.uid) !== u.uid || !(shadow = loadShadow())){ if(!(await firstSync())) return; }
  else push();                                                            // changes made while sync wasn't running
  // A device that was signed out remotely keeps that record; a fresh id lets it sign in again cleanly
  const dev = await getDoc(ref('devices', devId)).catch(()=>null);
  if(dev?.exists() && (dev.data().revoked || dev.data().signedOut)){ devId = uid(); localStorage.setItem(K.dev, devId); }
  setDoc(ref('devices', devId), {name:deviceName(), lastSeen:serverTimestamp(), revoked:false}, {merge:true}).catch(()=>{}); // not awaited: offline it waits for the internet
  subscribe();
  setTimeout(dailySnapshot, 4000);
  render();
}
onAuthStateChanged(auth, u => {
  if(u && (!user || user.uid!==u.uid)) connect(u);
  if(!u && user){ user = null; unsubItems?.(); unsubDev?.(); setStatus('off'); }
  if(!u) render();
});
window.cloudSignIn = async () => {
  try{ await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch(e){ if(e.code!=='auth/popup-closed-by-user' && e.code!=='auth/cancelled-popup-request') toast(e.code==='auth/popup-blocked' ? 'Allow pop-ups for this site, then try again' : e.code==='auth/network-request-failed' ? 'No internet connection' : 'Sign-in failed: '+e.code); }
};
async function wipeDevice(msg){
  unsubItems?.(); unsubDev?.();
  [KEY, K.shadow, K.uid, K.snap, K.dev].forEach(k => localStorage.removeItem(k));
  try{ await signOut(auth); }catch(e){}
  try{ await terminate(fs); await clearIndexedDbPersistence(fs); }catch(e){}
  if(msg) alert(msg);
  location.reload();
}
window.cloudSignOutHere = () => {
  if(!confirm('Sign out of this device? Your records stay safe in the cloud, and this device\'s copy will be removed. Sign in again any time to get them back.')) return;
  setDoc(ref('devices', devId), {revoked:false, signedOut:serverTimestamp()}, {merge:true}).catch(()=>{});
  wipeDevice();
};
// Called by "Forgot PIN": stop syncing so erasing this phone doesn't erase the cloud
window.cloudForget = async () => { if(!user) return; unsubItems?.(); unsubDev?.(); [K.shadow, K.uid].forEach(k=>localStorage.removeItem(k)); user = null; shadow = null; try{ await signOut(auth); }catch(e){} };

function deviceName(){
  const u = navigator.userAgent;
  const os = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android phone' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows PC' : 'Computer';
  const br = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : /Firefox\//.test(u) ? 'Firefox' : '';
  return br ? `${os} · ${br}` : os;
}

/* ---------- daily cloud snapshot (last 30 days) ---------- */
async function dailySnapshot(){
  const day = today();
  if(!user || localStorage.getItem(K.snap)===day || !navigator.onLine || isEmpty(db)) return;
  try{
    const json = JSON.stringify({...db, pinHash:null}), size = 250000, parts = Math.ceil(json.length/size);
    const b = writeBatch(fs);
    for(let i=0;i<parts;i++) b.set(doc(fs,'users',user.uid,'snaps',day,'c',String(i)), {d: json.slice(i*size,(i+1)*size)});
    b.set(ref('snaps', day), {t:serverTimestamp(), parts, records:recordCount(db), dev:deviceName()});
    await b.commit();
    localStorage.setItem(K.snap, day);
    const all = (await getDocs(col('snaps'))).docs.map(d=>d.id).sort().reverse();
    for(const old of all.slice(KEEP_SNAPS)) await deleteSnap(old);
  }catch(e){ console.error('snapshot', e); }
}
async function deleteSnap(id){
  const cs = await getDocs(collection(fs,'users',user.uid,'snaps',id,'c'));
  const b = writeBatch(fs); cs.forEach(c=>b.delete(c.ref)); b.delete(ref('snaps',id)); await b.commit();
}
window.cloudSnaps = async () => {
  openSheet(`<h3>Earlier days in the cloud<button class="icon-btn" onclick="closeSheet()" aria-label="Close">✕</button></h3><p class="muted">Loading…</p>`);
  try{
    const list = (await getDocsFromServer(col('snaps'))).docs.map(d=>({id:d.id, ...d.data()})).sort((a,b)=>b.id.localeCompare(a.id));
    openSheet(`<h3>Earlier days in the cloud<button class="icon-btn" onclick="closeSheet()" aria-label="Close">✕</button></h3>
    <div class="note">A full copy of all your records is saved to the cloud once a day, for the last ${KEEP_SNAPS} days. If something was deleted or changed by mistake, go back to an earlier day.</div>
    ${list.length ? `<div class="list">${list.map(s=>`<button class="row" onclick="cloudRestore('${s.id}')"><div class="av">🗓️</div><div class="mid"><div class="t">${fmtDate(s.id)}</div><div class="s">${s.records} records · saved from ${esc(s.dev||'')}</div></div><div class="amt">Restore</div></button>`).join('')}</div>`
      : '<div class="card" style="font-size:13px">No saved days yet. The first one is made today.</div>'}`);
  }catch(e){ openSheet(`<h3>Earlier days in the cloud<button class="icon-btn" onclick="closeSheet()" aria-label="Close">✕</button></h3><div class="note warn">Needs an internet connection.</div>`); }
};
window.cloudRestore = async id => {
  if(!confirm(`Go back to your records as they were on ${fmtDate(id)}? Everything added or changed after that day will be replaced, on every device.`)) return;
  try{
    const meta = (await getDoc(ref('snaps',id))).data();
    const cs = await getDocsFromServer(collection(fs,'users',user.uid,'snaps',id,'c'));
    const parts = cs.docs.sort((a,b)=>+a.id - +b.id).map(d=>d.data().d);
    if(parts.length !== meta.parts) throw new Error('incomplete');
    const d = JSON.parse(parts.join(''));
    db = migrate({...d, current:db.current, pinHash:db.pinHash, lastBackup:db.lastBackup});
    save(); closeSheet(); toast(`Restored to ${fmtDate(id)} ✓`); go('home');
  }catch(e){ console.error(e); toast("Couldn't restore. Check the internet and try again."); }
};

/* ---------- devices ---------- */
window.cloudDevices = async () => {
  openSheet(`<h3>Signed-in devices<button class="icon-btn" onclick="closeSheet()" aria-label="Close">✕</button></h3><p class="muted">Loading…</p>`);
  try{
    const list = (await getDocsFromServer(col('devices'))).docs.map(d=>({id:d.id, ...d.data()})).filter(d=>!d.revoked && !d.signedOut || d.id===devId);
    openSheet(`<h3>Signed-in devices<button class="icon-btn" onclick="closeSheet()" aria-label="Close">✕</button></h3>
    <div class="note">Lost a phone or computer? Sign it out here. The next time it connects to the internet, its copy of your records is removed. Your records stay safe in the cloud.</div>
    <div class="list">${list.map(d=>`<div class="row"><div class="av">${/phone|iPhone/.test(d.name)?'📱':'💻'}</div>
      <div class="mid"><div class="t">${esc(d.name||'Device')}${d.id===devId?' <span class="badge">This device</span>':''}</div><div class="s">Last used ${d.lastSeen?fmtDate(d.lastSeen.toDate().toISOString().slice(0,10)):'—'}</div></div>
      ${d.id===devId?'':`<button class="mini ghost" onclick="cloudRevoke('${d.id}')">Sign out</button>`}</div>`).join('')}</div>`);
  }catch(e){ openSheet(`<h3>Signed-in devices<button class="icon-btn" onclick="closeSheet()" aria-label="Close">✕</button></h3><div class="note warn">Needs an internet connection.</div>`); }
};
window.cloudRevoke = async id => {
  if(!confirm('Sign out that device? Its copy of your records will be removed the next time it goes online.')) return;
  try{ await setDoc(ref('devices',id), {revoked:true}, {merge:true}); toast('Device signed out ✓'); cloudDevices(); }
  catch(e){ toast('Needs an internet connection'); }
};

/* ---------- what the app shows ---------- */
const STATUS_TEXT = {connecting:['⏳','Connecting…'], synced:['✅','All records saved to the cloud'], saving:['⏳','Saving to the cloud…'],
  offline:['📴','No internet. Saved on this device; uploads when you are online.'], error:['⚠️',"Couldn't reach the cloud. Will keep trying."]};
window.cloudCard = () => {
  if(!user) return `<div class="install" style="border-color:#f59e0b"><div class="av" style="font-size:26px">☁️</div>
    <div class="mid"><b>Keep your records safe</b>Sign in with Google to save everything online and use it on your phone and Mac.</div>
    <button class="mini" onclick="cloudSignIn()">Sign in</button></div>`;
  if(status==='synced') return '';
  const [ic,t] = STATUS_TEXT[status] || STATUS_TEXT.connecting;
  return `<div class="note" style="display:flex;gap:8px;align-items:center">${ic} ${t}</div>`;
};
window.cloudSettingsHTML = () => {
  if(!user) return `<div class="sec-h"><h2>Cloud backup and sync</h2></div>
  <div class="card" style="font-size:13.5px">Sign in with your Google account and every record is saved online as you enter it. Your phone and Mac show the same records, and nothing is lost if a device is lost.
  <button class="btn block" style="margin-top:12px" onclick="cloudSignIn()">Sign in with Google</button></div>`;
  const [ic,t] = STATUS_TEXT[status] || STATUS_TEXT.connecting;
  return `<div class="sec-h"><h2>Cloud backup and sync</h2></div>
  <div class="list">
    <div class="row"><div class="av">☁️</div><div class="mid"><div class="t">${esc(user.email||user.displayName||'Signed in')}</div><div class="s">${ic} ${t}</div></div></div>
    <button class="row" onclick="cloudSnaps()"><div class="av">🗓️</div><div class="mid"><div class="t">Go back to an earlier day</div><div class="s">Daily copies for the last ${KEEP_SNAPS} days</div></div></button>
    <button class="row" onclick="cloudDevices()"><div class="av">📱</div><div class="mid"><div class="t">Signed-in devices</div><div class="s">Sign out a lost phone or computer</div></div></button>
    <button class="row" onclick="cloudSignOutHere()"><div class="av">🚪</div><div class="mid"><div class="t">Sign out of this device</div><div class="s">Records stay in the cloud</div></div></button>
  </div>`;
};
window.cloudOn = () => !!user;
render();
