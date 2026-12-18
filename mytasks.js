/* ============================================================
   員工打卡畫面：「我還沒完成的事」
   - 資料來自任務追蹤表（ttcistanbul.github.io/task）的 taskTracker 集合，同一個 Firebase 專案。
   - 只讀指派給自己 email 的任務（Firestore 規則本來就只允許這樣讀），這裡不會修改任何任務。
   - 打完卡（上班或下班）會自動捲到這張卡並閃一下，提醒還有哪些事沒做。
   - 主控端用「員工預覽」時，會顯示那位員工的任務。
   這支檔案跟 index.html 共用全域變數（CURRENT、AUTH、DB、LANG、isPreviewing…）。
   ============================================================ */
(function(){
const TASK_URL = 'https://ttcistanbul.github.io/task/';
let unsub=null, subEmail='', tasks=[], loaded=false, failed=false;

const $=id=>document.getElementById(id);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const zh=()=>typeof LANG!=='undefined' && LANG==='zh-Hant';
const L=(a,b)=>zh()?a:b;
/* 中文介面先用中文欄位，英文介面先用英文欄位（跟任務追蹤表的同事畫面一樣） */
const tx=(t,f)=>zh() ? (t[f]||t[f+'En']||'') : (t[f+'En']||t[f]||'');

function myEmail(){
  if(typeof isPreviewing==='function' && isPreviewing()) return String((CURRENT&&CURRENT.email)||'').trim().toLowerCase();
  try{ return String((AUTH.currentUser&&AUTH.currentUser.email)||'').trim().toLowerCase(); }catch(e){ return ''; }
}

/* 預計完成日：有 deadlineDate（YYYY-MM-DD）就用它；舊資料只有文字（例如 12/20），沿用任務追蹤表的判斷 */
function parseDueText(text){
  if(!text) return Infinity;
  let month, day, m=String(text).match(/(\d{1,2})\/(\d{1,2})/);
  if(m){ month=+m[1]; day=+m[2]; }
  else if((m=String(text).match(/(\d{1,2})\.(\d{1,2})/))){ day=+m[1]; month=+m[2]; }
  else return Infinity;
  if(month<1||month>12||day<1||day>31) return Infinity;
  const now=Date.now(), y=new Date().getFullYear();
  return [y-1,y,y+1].map(yy=>new Date(yy,month-1,day).getTime()).sort((a,b)=>Math.abs(a-now)-Math.abs(b-now))[0];
}
function dueTs(t){
  const iso=t.deadlineDate;
  if(iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)){ const [y,m,d]=iso.split('-').map(Number); return new Date(y,m-1,d).getTime(); }
  return parseDueText(t.deadline);
}
function pendingDays(t){
  let s=Number(t.pendingSince)||0;
  if(!s){ const e=[...(t.log||[])].reverse().find(x=>x&&x.status==='Pending'); s=e?Number(e.at)||0:0; }
  return s ? Math.floor((Date.now()-s)/864e5) : 0;
}
function statusLabel(s){
  return ({ 'Not Started':L('尚未開始','Not started'), 'In Progress':L('進行中','In progress'), 'Pending':L('等待中','Waiting') })[s] || s || '';
}

function subscribe(){
  const email=myEmail();
  const want = !!(CURRENT && CURRENT.role==='employee' && email);
  if(!want){ stop(); return; }
  if(unsub && email===subEmail) return;
  stop();
  subEmail=email; loaded=false; failed=false;
  try{
    unsub = DB.collection('taskTracker').where('assigneeEmail','==',email).onSnapshot(snap=>{
      tasks=[]; snap.forEach(d=>{ if(d.id.charAt(0)!=='_') tasks.push({ id:d.id, ...d.data() }); });
      loaded=true; failed=false; render();
    }, err=>{ console.warn('[mytasks]',err); failed=true; loaded=true; render(); });
  }catch(err){ console.warn('[mytasks]',err); failed=true; loaded=true; }
}
function stop(){ if(unsub){ try{unsub();}catch(e){} } unsub=null; subEmail=''; tasks=[]; loaded=false; }

function groups(){
  const t0=new Date(); t0.setHours(0,0,0,0);
  const open=tasks.filter(t=>!t.deleted && t.status!=='Completed').map(t=>{
    const ts=dueTs(t), days=isFinite(ts)?Math.round((ts-t0.getTime())/864e5):null;
    return { t, ts, days, stars:Number(t.stars)||0 };
  });
  const byDue=(a,b)=>(a.ts-b.ts)||(b.stars-a.stars);
  const take=f=>open.filter(x=>!x._g && f(x)).map(x=>{ x._g=1; return x; });
  const out=[
    { cls:'over',  name:L('已過期','Overdue'),        items:take(x=>x.days!==null && x.days<0).sort(byDue) },
    { cls:'today', name:L('今天到期','Due today'),    items:take(x=>x.days===0).sort(byDue) },
    { cls:'soon',  name:L('3 天內到期','Due within 3 days'), items:take(x=>x.days!==null && x.days>0 && x.days<=3).sort(byDue) },
    { cls:'wait',  name:L('等待中','Waiting on someone'), items:take(x=>x.t.status==='Pending').sort((a,b)=>pendingDays(b.t)-pendingDays(a.t)) },
    { cls:'later', name:L('其他進行中','Other open tasks'), items:take(()=>true).sort((a,b)=>(a.ts===b.ts?0:(a.ts-b.ts))||(b.stars-a.stars)) }
  ];
  return { list:out.filter(g=>g.items.length), total:open.length, urgent:out[0].items.length+out[1].items.length };
}
function whenText(x){
  if(x.days===null) return L('沒有預計完成日','No deadline');
  const d=new Date(x.ts), md=(d.getMonth()+1)+'/'+d.getDate();
  if(x.days<0) return L(`${md} · 已過 ${-x.days} 天`,`${md} · ${-x.days} day(s) overdue`);
  if(x.days===0) return L(`${md} · 今天`,`${md} · today`);
  return L(`${md} · 還有 ${x.days} 天`,`${md} · in ${x.days} day(s)`);
}
function itemHtml(x){
  const t=x.t, title=tx(t,'title')||L('（沒有標題）','(untitled)');
  const wait = t.status==='Pending' ? (tx(t,'waitingFor') ? L(`等：${tx(t,'waitingFor')}`,`Waiting for: ${tx(t,'waitingFor')}`) : '') : '';
  const pd = t.status==='Pending' && pendingDays(t) ? L(`（已等 ${pendingDays(t)} 天）`,` (${pendingDays(t)} days)`) : '';
  return `<li class="mt-item">
    <div class="mt-top"><span class="mt-stars" title="${L('重要性','Importance')} ${x.stars}/5">${'★'.repeat(x.stars)}<span>${'☆'.repeat(Math.max(0,5-x.stars))}</span></span>
      <span class="mt-st mt-${esc(String(t.status||'').replace(/\s+/g,'').toLowerCase())}">${esc(statusLabel(t.status))}</span></div>
    <div class="mt-title">${esc(title)}${t.company?`<span class="mt-co"> · ${esc(t.company)}</span>`:''}</div>
    <div class="mt-when">${esc(whenText(x))}${wait?` · ${esc(wait)}${esc(pd)}`:''}</div>
  </li>`;
}
function render(){
  const box=$('myTasksCard'); if(!box) return;
  if(!(CURRENT && CURRENT.role==='employee')){ box.style.display='none'; return; }
  box.style.display='';
  const head=`<div class="mt-head"><div><p class="section-title" style="margin:0">${L('我還沒完成的事','What I still need to do')}</p>
      <div class="mt-sub" id="myTasksSub"></div></div>
      <a class="btn-mini mt-open" href="${TASK_URL}" target="_blank" rel="noopener">${L('打開任務追蹤表 ↗','Open task tracker ↗')}</a></div>`;
  if(!myEmail()){ box.innerHTML=head+`<p class="hint">${L('這個帳號沒有設定 email，抓不到任務。','No email on this account, so tasks cannot be loaded.')}</p>`; return; }
  if(!loaded){ box.innerHTML=head+`<p class="hint">${L('讀取中…','Loading…')}</p>`; return; }
  if(failed){ box.innerHTML=head+`<p class="hint">${L('暫時讀不到任務，請直接打開任務追蹤表。','Could not load your tasks right now. Please open the task tracker.')}</p>`; return; }
  const g=groups();
  if(!g.total){ box.innerHTML=head+`<p class="mt-empty">${L('目前沒有未完成的任務 🎉','Nothing open right now 🎉')}</p>`; return; }
  box.innerHTML=head+g.list.map(s=>`<div class="mt-sec mt-${s.cls}"><div class="mt-sname">${esc(s.name)} · ${s.items.length}</div><ul>${s.items.map(itemHtml).join('')}</ul></div>`).join('');
  $('myTasksSub').textContent = L(`共 ${g.total} 項未完成`,`${g.total} open`) + (g.urgent?L(`，其中 ${g.urgent} 項今天到期或已過期`,` · ${g.urgent} due today or overdue`):'');
}

window.myTasksSync=function(){ subscribe(); render(); };
window.myTasksStop=function(){ stop(); const box=$('myTasksCard'); if(box){ box.innerHTML=''; box.style.display='none'; } };
/* 打卡成功後：捲到任務卡、閃一下 */
window.myTasksAfterPunch=function(){
  const box=$('myTasksCard'); if(!box || box.style.display==='none') return;
  setTimeout(()=>{
    box.scrollIntoView({behavior:'smooth',block:'start'});
    box.classList.remove('mt-flash'); void box.offsetWidth; box.classList.add('mt-flash');
  },600);
};
})();
