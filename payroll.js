/* ============================================================
   薪資計算（結合打卡）
   - 只有 PAYROLL_EMAIL 登入時才看得到這個分頁；資料存在 Firestore 的 payrolls/{YYYY-MM}，
     Firestore 規則也只允許這個 email 讀寫（見 firestore.rules）。
   - 當地雇員連結到打卡系統的員工後，「計薪天數」和「午餐津貼天數」依打卡自動帶入：
       午餐津貼：當天上班卡在 12:00 以前（伊斯坦堡時間）才給；公出／出差那天不給
       病假（有證明）：照付薪水，不扣
       公出／出差：照付薪水，不給午餐
       公假：不計薪（扣一天），也不給午餐
       曠職：扣一天
       事假超出特休餘額的時數：按 8 小時＝1 天扣
       到職日之前、最後工作日之後：不計薪
   - 月份勾選「已發薪・鎖定」後，就不會再跟著打卡資料變動。
   - 總部覆核頁（payroll-review.html）也用這支檔案：REVIEW 模式只讀「已鎖定」的月份，
     所有欄位都不能改，也絕對不會寫入資料庫。
   這支檔案跟 index.html 共用全域變數（EMPLOYEES、ATT、dayStatus、leaveLedger…）。
   ============================================================ */
(function(){
const PAYROLL_EMAIL = 'evatzeng@taitra.org.tw';
const TZ = 'Europe/Istanbul';
const REVIEW = window.PAYROLL_REVIEW===true;   // 總部覆核頁：唯讀

const DEF_SET={ceiling:297270,stampRate:0.759,stampEx:250.70,lunchUSD:10,lunchEx:300,transport:3628,erN:21.75,eeN:15,erR:24.75,eeR:7.5,};
const SET_LAB={ceiling:'SGK 基數上限（TL）',stampRate:'印花稅率（%）',stampEx:'印花稅免稅額（TL）',lunchUSD:'午餐津貼（USD／天）',lunchEx:'午餐免稅額（TL／天）',transport:'交通補助（TL／月）',erN:'雇主負擔 %（一般）',eeN:'員工自付 %（一般）',erR:'雇主負擔 %（退休）',eeR:'員工自付 %（退休）'};

let S=null, PDB=null, months={}, loaded=false, loading=false, timer=null, writing=false, again=false, built=false;

const $=id=>document.getElementById(id);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const n=v=>{const x=parseFloat(v);return isFinite(x)?x:0};
const f2=v=>v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const r2=v=>Math.round(v*100)/100;
const status=t=>{const el=$('prStatus'); if(el) el.textContent=t;};
const toast=t=>{const el=$('prToast'); if(!el) return; el.textContent=t; el.style.opacity=1; setTimeout(()=>el.style.opacity=0,1800);};
const clone=o=>JSON.parse(JSON.stringify(o));
const norm=s=>String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/ı/g,'i').replace(/[^a-z0-9]+/g,' ').trim();

function signedEmail(){
  try{ const u=AUTH && AUTH.currentUser; return ((u&&u.email)||'').toLowerCase(); }catch(e){ return ''; }
}
function allowed(){
  if(REVIEW) return !!signedEmail();   // 能讀到什麼由 Firestore 規則決定
  const previewing = typeof isPreviewing==='function' && isPreviewing();
  return !previewing && typeof CURRENT!=='undefined' && CURRENT && CURRENT.role==='admin' && signedEmail()===PAYROLL_EMAIL;
}

/* ---------- 打卡 → 天數 ---------- */
function todayIst(){ return new Intl.DateTimeFormat('en-CA',{timeZone:TZ}).format(new Date()); }

function attFor(empId, ym){
  const e=(typeof EMPLOYEES!=='undefined' && EMPLOYEES[empId]) || null;
  if(!e) return null;
  const dates=monthDates(ym);
  const c={employed:0,lunch:0,late:0,biz:0,sick:0,official:0,absent:0,excessH:0};
  dates.forEach(date=>{
    if(e.hireDate && date<e.hireDate) return;
    if(e.lastDay && date>e.lastDay) return;
    c.employed++;
    const st=dayStatus(empId,date);
    if(st==='business'){ c.biz++; return; }
    if(st==='sick_doc'){ c.sick++; return; }
    if(st==='official'){ c.official++; return; }   // 公假：不計薪、無午餐
    if(st==='absent'){ c.absent++; return; }
    const ls=lunchStatus(empId,date);   // 跟月總表同一個判斷（index.html）
    if(ls==='yes') c.lunch++; else if(ls==='late') c.late++;
  });
  /* 事假（或特休）超出特休餘額的部分 */
  try{
    leaveLedger(empId).detail.forEach(d=>{
      if(d.why==='short' && d.r.date && d.r.date.startsWith(ym) && (d.r.type==='personal'||d.r.type==='annual'))
        c.excessH += d.r.hours - d.from;
    });
  }catch(err){ console.warn('[payroll ledger]',err); }
  const unpaid = c.absent + c.official + c.excessH/HOURS_PER_DAY;
  const base = c.employed>=dates.length ? 30 : Math.min(30,c.employed);
  return { paid:Math.max(0,r2(base-unpaid)), work:c.lunch, c, base };
}
function attNote(a){
  if(!a) return '';
  const c=a.c, parts=[];
  parts.push(`午餐 ${c.lunch} 天（12 點前到）`);
  if(c.late) parts.push(`12 點後才到 ${c.late} 天`);
  if(c.biz) parts.push(`公出 ${c.biz} 天（不給午餐）`);
  if(c.sick) parts.push(`病假 ${c.sick} 天（照付）`);
  if(c.official) parts.push(`公假 ${c.official} 天（扣薪、無午餐）`);
  if(c.absent) parts.push(`曠職 ${c.absent} 天（扣薪）`);
  if(c.excessH) parts.push(`超額事假 ${r2(c.excessH)} 小時（扣薪）`);
  if(a.base<30) parts.push(`在職 ${a.base} 天`);
  return parts.join(' · ');
}
function guessEmp(name){
  const nm=norm(name); if(!nm) return '';
  const list=Object.values(EMPLOYEES||{});
  let hit=list.filter(e=>norm(e.name)===nm);
  if(hit.length!==1) hit=list.filter(e=>{const en=norm(e.name); return en && (nm.split(' ')[0]===en.split(' ')[0]);});
  return hit.length===1?hit[0].id:'';
}
/* 依打卡更新自動欄位；有變動回傳 true */
function syncAuto(){
  if(REVIEW || !S || S.locked) return false;
  let ch=false;
  S.people.forEach(p=>{
    if(p.type!=='local' || !p.auto || !p.empId) return;
    const a=attFor(p.empId,S.month); if(!a) return;
    if(n(p.paid)!==a.paid){ p.paid=a.paid; ch=true; }
    if(n(p.work)!==a.work){ p.work=a.work; ch=true; }
  });
  return ch;
}

/* ---------- 計算（跟原本的薪資計算頁相同） ---------- */
function otUSD(p,o){if(o.usd!==''&&o.usd!=null)return Math.round(n(o.usd));const hr=n(p.salary)/30/8;return Math.round(hr*(1.5*n(o.n)+2*n(o.h)))}
/* 駐外人員月薪可以填淨額（總部 2026-12 起）：稅前 = 淨額 ÷ (1 − 員工自付 %)。印花稅另外處理，不從淨額扣，所以 Net salary 正好等於填的淨額 */
function isNet(p){ return p.type!=='local' && !!p.netSal; }
function toGross(p,usd){ return isNet(p) ? n(usd)/(1-n(p.retired?S.set.eeR:S.set.eeN)/100) : n(usd); }
function calc(p){
  const R=n(S.rate),s=S.set,loc=p.type==='local';
  const salUSD=toGross(p,p.salary)*n(p.paid)/30,salTL=salUSD*R;
  const bonusUSD=toGross(p,p.bonus),bonusTL=bonusUSD*R;   // 加發月薪（ikramiye）：不按天數比例，計入 SGK 基數與印花稅
  const lunchUSD=loc?n(p.work)*s.lunchUSD:0,lunchTL=lunchUSD*R;
  const lunchEx=loc?Math.min(n(p.work)*s.lunchEx,lunchTL):0;
  const transTL=loc&&p.trans?s.transport*n(p.paid)/30:0;
  const ot=loc?(p.ot||[]).reduce((a,o)=>a+otUSD(p,o),0):0,otTL=ot*R;
  const gross=salTL+bonusTL+lunchTL+transTL+otTL,taxable=gross-lunchEx;
  const base=Math.min(taxable,s.ceiling);
  const er=base*(p.retired?s.erR:s.erN)/100,ee=base*(p.retired?s.eeR:s.eeN)/100;
  const stamp=Math.max(0,taxable*s.stampRate/100-s.stampEx);
  const net=gross-ee-(isNet(p)?0:stamp);
  return {salUSD,salTL,bonusUSD,bonusTL,payUSD:isNet(p)?n(p.salary)*n(p.paid)/30+n(p.bonus):salUSD+bonusUSD,lunchUSD,lunchTL,lunchEx,transTL,ot,otTL,gross,base,er,ee,tot:er+ee,stamp,net,netUSD:R?net/R:0,
    refund:(isNet(p)?0:ee)+(p.stampSelf===false?0:stamp)};
}

/* ---------- 版面 ---------- */
function buildPanel(){
  if(built) return; built=true;
  $('panel-payroll').innerHTML=`
  <div class="pr${REVIEW?' pr-ro':''}">
    <p class="section-title">薪資計算 Payroll <span class="pr-lock">${REVIEW?'🔒 總部覆核・唯讀（只顯示已鎖定的月份）':`🔒 只有 ${esc(PAYROLL_EMAIL)} 和總部覆核看得到（總部只看得到已鎖定的月份）`}</span></p>
    <div class="pr-rate">
      <label class="pr-edit">薪資月份（換到新月份會沿用上個月的人員）<input id="prMonth" type="month"></label>
      <label>${REVIEW?'薪資月份':'已儲存的月份'}<select id="prSaved"><option value="">—</option></select></label>
      <label>TCMB USD 買入匯率（döviz alış）<input id="prRate" type="number" step="0.00001" inputmode="decimal" placeholder="例如 50.5376"></label>
      <div class="pr-note"><a href="https://www.tcmb.gov.tr/" target="_blank" rel="noopener">開啟 TCMB 首頁 ↗</a><br>「TCMB Döviz Kurları」的 USD <b>Alış</b>（左邊那欄）</div>
    </div>
    <label class="pr-chk pr-lockrow pr-edit"><input type="checkbox" id="prLocked"> 本月已發薪・鎖定（天數不再跟著打卡更新）</label>
    <p class="pr-warn" id="prRateWarn">請先輸入發薪日的 TCMB 匯率。</p>
    <p class="pr-note" id="prStatus" role="status">讀取中…</p>

    <div class="divider"></div>
    <p class="section-title">本月應發</p>
    <div class="pr-pay" id="prPay"></div>

    <div class="divider"></div>
    <p class="section-title">人員與本月資料</p>
    <div class="pr-tools pr-edit">
      <button class="btn-mini" id="prAddLocal">＋ 新增當地雇員</button>
      <button class="btn-mini" id="prAddExpat">＋ 新增駐外人員</button>
      <button class="btn-mini" id="prBonusAll">🎁 當地雇員加發一個月薪水</button>
      <button class="btn-mini" id="prBonusClear">清除加發</button>
    </div>
    <div class="pr-people" id="prPeople"></div>

    <div class="divider"></div>
    <p class="section-title">薪資明細表</p>
    <div class="pr-tools"><button class="btn-mini" id="prCopy">複製表格（貼到 Excel／Email）</button></div>
    <div class="pr-scroll"><table id="prSheet" class="pr-table"></table></div>

    <div class="divider"></div>
    <p class="section-title">社保費計算方式</p>
    <style>
      .pr-sgk{border-collapse:collapse;width:100%;max-width:760px;font-size:14px}
      .pr-sgk td{padding:8px 10px;vertical-align:middle}
      .pr-sgk .num{text-align:right;white-space:nowrap;font-weight:700;font-variant-numeric:tabular-nums}
      .pr-sgk .memo{font-size:13px;color:#4a5968}
      .pr-sgk .a td{background:#e4dfec}.pr-sgk .b td{background:#daeef3}.pr-sgk .c td{background:#fde9d9}.pr-sgk .d td{background:#ebf1de}
      .pr-sgk .sum td:first-child{text-align:right;font-weight:700}
      .pr-sgk .hl{background:#ffff00;color:#c00000}
      .pr-sgk .red{color:#c00000;font-weight:700}
    </style>
    <div style="overflow-x:auto"><table class="pr-sgk" id="prSgk"></table></div>
    <div class="pr-row" style="max-width:620px;margin-top:12px">
    <label>SGK 扣款日<input id="prDeduct" type="date"></label>
    <label>另需繳納文書稅、教育捐及特別捐（TL）<input id="prExtra" type="number" step="0.01" inputmode="decimal"></label>
    </div>

    <div class="divider"></div>
    <details class="pr-details">
      <summary>年度參數與規則${REVIEW?'':'（2027 年調整時修改這裡）'}</summary>
      <div class="pr-set" id="prSettings"></div>
      <p class="pr-note">午餐津貼：上班卡在 12:00 以前（伊斯坦堡時間）才算一天，跟月總表的 🍱 天數相同；公出／出差、公假、病假、休假當天不算。<br>
      計薪天數：每月固定 30 天，扣掉曠職、公假、事假超出特休餘額的時數（8 小時＝1 天）；病假、公出照付。到職或離職的月份按在職天數算。<br>
      加班費：月薪 ÷ 30 ÷ 8 × 時數 × 1.5（平日）或 × 2（國定假日），每一筆四捨五入到整數美元。<br>
      午餐津貼免稅額從 SGK 基數和印花稅基數扣除；SGK 基數有上限，印花稅不受上限影響。</p>
    </details>
    <div class="pr-tools pr-edit" style="margin-top:12px">
      <button class="btn-mini" id="prExport">下載備份（JSON）</button>
      <label class="btn-mini pr-file">匯入備份（JSON）<input type="file" id="prImport" accept="application/json,.json" hidden></label>
    </div>
  </div>
  <div id="prToast" class="pr-toast" role="status"></div>`;
  wire();
}

function fillSaved(){
  const ks=Object.keys(months).sort().reverse();
  $('prSaved').innerHTML='<option value="">—</option>'+ks.map(k=>`<option value="${esc(k)}"${k===S.month?' selected':''}>${esc(k)}${months[k].locked?' 🔒':''}</option>`).join('');
}
function empOptions(sel){
  const list=Object.values(EMPLOYEES||{}).sort((a,b)=>String(a.name).localeCompare(String(b.name)));
  return `<option value="">— 未連結 —</option>`+list.map(e=>`<option value="${esc(e.id)}"${e.id===sel?' selected':''}>${esc(e.name)}${e.empNo?' ('+esc(e.empNo)+')':''}</option>`).join('');
}
function renderSettings(){
  $('prSettings').innerHTML=Object.keys(SET_LAB).map(k=>`<label>${SET_LAB[k]}<input data-s="${k}" type="number" step="any" inputmode="decimal" value="${esc(S.set[k])}"></label>`).join('')
;
}
function renderPeople(){
  $('prPeople').innerHTML=S.people.map((p,i)=>{
    const loc=p.type==='local';
    const linked=loc && p.empId && EMPLOYEES[p.empId];
    const autoOn=loc && p.auto && linked && !S.locked;
    const a=linked?attFor(p.empId,S.month):null;
    const netRow=loc?'':`<label class="pr-chk"><input type="checkbox" data-k="netSal"${p.netSal?' checked':''}> 月薪填的是淨額（net），自動換算稅前</label>${isNet(p)?`<div class="pr-att" data-gross>稅前 gross：US$ ${f2(toGross(p,p.salary))}</div>`:''}`;
    return `<div class="pr-person" data-i="${i}">
      <div class="pr-row"><label>姓名<input data-k="name" value="${esc(p.name)}"></label>
        <label>身分<select data-k="type"><option value="local"${loc?' selected':''}>當地雇員（發 TL）</option><option value="expat"${loc?'':' selected'}>駐外人員（發 USD）</option></select></label></div>
      ${loc&&!REVIEW?`<div class="pr-row"><label>打卡系統的員工<select data-k="empId">${empOptions(p.empId)}</select></label>
        <label class="pr-chk" style="align-self:end"><input type="checkbox" data-k="auto"${p.auto?' checked':''}${linked?'':' disabled'}> 天數依打卡自動帶入</label></div>`:''}
      <div class="pr-row"><label>加發月薪 USD（ikramiye）<input data-k="bonus" type="number" step="0.01" inputmode="decimal" value="${esc(p.bonus)}" placeholder="0"></label><span></span></div>
      <div class="pr-row"><label>月薪 USD（${isNet(p)?'淨額 net':'稅前 gross'}）<input data-k="salary" type="number" step="0.01" inputmode="decimal" value="${esc(p.salary)}"></label>
        <label>計薪天數（/30）<input data-k="paid" type="number" step="0.01" inputmode="decimal" value="${esc(p.paid)}"${autoOn?' readonly class="pr-auto"':''}></label></div>
      ${loc?`<div class="pr-row"><label>午餐津貼天數<input data-k="work" type="number" step="1" inputmode="numeric" value="${esc(p.work)}"${autoOn?' readonly class="pr-auto"':''}></label>
        <label class="pr-chk" style="align-self:end"><input type="checkbox" data-k="trans"${p.trans?' checked':''}> 領交通補助</label></div>
        ${a?`<div class="pr-att${autoOn?'':' off'}" data-att="${i}">${esc(attNote(a))}${autoOn?'':`<br><span>打卡算出：計薪 ${a.paid} 天、午餐 ${a.work} 天${S.locked?'（本月已鎖定，沒有套用）':'（沒有勾自動帶入，沒有套用）'}</span>`}</div>`:''}`:''}
      ${netRow}
      <div class="pr-row"><label class="pr-chk"><input type="checkbox" data-k="retired"${p.retired?' checked':''}> 退休（SGK 費率不同）</label>
        ${loc?'':`<label class="pr-chk"><input type="checkbox" data-k="stampSelf"${p.stampSelf===false?'':' checked'}> 印花稅也由本人轉入</label>`}</div>
      ${loc?`<div><b style="font-size:13px">加班</b>
        ${(p.ot||[]).map((o,j)=>`<div class="pr-ot" data-j="${j}">
          <label class="lab">說明<input data-o="lab" value="${esc(o.lab)}"></label>
          <label>平日時數<input data-o="n" type="number" step="0.5" inputmode="decimal" value="${esc(o.n)}"></label>
          <label>假日時數<input data-o="h" type="number" step="0.5" inputmode="decimal" value="${esc(o.h)}"></label>
          <label>或金額 USD<input data-o="usd" type="number" step="1" inputmode="decimal" value="${esc(o.usd)}"></label>
          <button class="btn-mini pr-edit" data-del="${j}" aria-label="刪除這筆加班">✕</button></div>`).join('')}
        <button class="btn-mini pr-edit" data-addot style="margin-top:6px">＋ 加班</button></div>`:''}
      <button class="btn-mini pr-rm pr-edit" data-rm>移除此人</button>
    </div>`}).join('');
}
function renderResults(){
  const R=n(S.rate);
  $('prRateWarn').style.display=R>0?'none':'block';
  const P=bySalary(S.people), rs=P.map(calc);   // 依月薪由高到低排
  const sum=k=>rs.reduce((a,r)=>a+r[k],0);
  const hasBonus=rs.some(r=>r.bonusUSD), anyRet=P.some(p=>p.retired);
  const pct=v=>`${n(v)}%`;
  const taxF=hasBonus?'(1-1)+(1-3)+(2-1)+(3)+(4-1)−(2-2)':'(1-1)+(2-1)+(3)+(4-1)−(2-2)';
  $('prPay').innerHTML=P.map((p,i)=>{const r=rs[i];return p.type==='local'
    ?`<div class="pr-card"><b>${esc(p.name)}</b><div class="pr-big">₺ ${f2(r.net)}</div><small>實發 TL ≈ US$ ${f2(r.netUSD)}</small></div>`
    :`<div class="pr-card"><b>${esc(p.name)}</b><div class="pr-big">US$ ${f2(r.payUSD)}</div><small>發 USD${isNet(p)?'（淨額，15% 已扣）；印花稅應轉入中心':'；應轉入中心'} ₺ ${f2(r.refund)}</small></div>`}).join('')
    +`<div class="pr-card soft"><b>當地雇員 TL 合計</b><div class="pr-big">₺ ${f2(P.reduce((a,p,i)=>a+(p.type==='local'?rs[i].net:0),0))}</div><small>匯率 ${R?R:'—'}</small></div>`;
  const cols=P.map(p=>`<th>${esc(p.name)}${p.retired?'<br><span class="pr-note">Retired</span>':''}</th>`).join('');
  const L=(lab,k,cls='')=>`<tr class="${cls}"><td>${lab}</td>${rs.map(r=>`<td>${f2(r[k])}</td>`).join('')}<td>${f2(sum(k))}</td></tr>`;
  const sec=t=>`<tr class="sec"><td colspan="${P.length+2}">${t}</td></tr>`;
  const days=(lab,k)=>`<tr><td>${lab}</td>${P.map(p=>`<td>${p.type==='local'||k==='paid'?esc(p[k]):''}</td>`).join('')}<td></td></tr>`;
  $('prSheet').innerHTML=`<thead><tr><th>Payroll / ${esc(S.month)}</th>${cols}<th>Total</th></tr></thead><tbody>
    ${sec('Days')}${days('Paid days (/30)','paid')}${days('Lunch allowance days','work')}
    ${sec('Gross')}
    ${L('1 Gross Salary US$','salUSD')}${L('1-1 Gross Salary TL₺','salTL')}
    ${hasBonus?L('1-2 Extra Monthly Salary US$ (加發月薪)','bonusUSD')+L('1-3 Extra Monthly Salary TL₺','bonusTL'):''}
    ${L('2 Lunch Allowance US$','lunchUSD')}${L('2-1 Lunch Allowance TL₺','lunchTL')}${L('2-2 Lunch Exception TL₺','lunchEx')}
    ${L('3 Transportation TL₺','transTL')}${L('4 Overtime US$','ot')}${L('4-1 Overtime TL₺','otTL')}
    ${sec('SGK & Tax')}
    ${L(`5 SGK Base TL₺ ${taxF}<br><span class="pr-note">上限 ₺${f2(n(S.set.ceiling))}，超過以上限計</span>`,'base')}
    ${L(`6 Employer SGK share<br><span class="pr-note">(5) × ${pct(S.set.erN)}${anyRet?`（退休 ${pct(S.set.erR)}）`:''}</span>`,'er')}
    ${L(`7 Employee SGK share<br><span class="pr-note">(5) × ${pct(S.set.eeN)}${anyRet?`（退休 ${pct(S.set.eeR)}）`:''}</span>`,'ee')}
    ${L(`8 Total SGK premium<br><span class="pr-note">(6) + (7)</span>`,'tot')}
    ${L(`9 Stamp Tax TL₺<br><span class="pr-note">[ ${taxF} ] × ${pct(S.set.stampRate)} − ₺${f2(n(S.set.stampEx))}（不受 SGK 上限影響，最低 0）</span>`,'stamp')}
    ${sec('Net')}
    ${L('10 Net salary TL₺'+(P.some(isNet)?'<br><span class="pr-note">駐外人員為淨額，未扣 (9) 印花稅</span>':''),'net','key')}${L('10 Net salary US$','netUSD')}
    </tbody>`;
  /* 社保費：總部的格式。
     駐外人員發淨額（2026-12 起）：自付額已從薪資扣除，由中心代繳，列入經常費報銷 → ①+②+③
     以前發稅前薪水：自付額由總部核增付給個人，不算進本會報銷金額 → ①+③ */
  const ex=P.filter(p=>p.type==='expat'), netAll=ex.length>0 && ex.every(isNet);
  const part=(type,k)=>P.reduce((a,p,i)=>a+(p.type===type?rs[i][k]:0),0);
  const s1=part('expat','er'), s2=part('expat','ee'), s3=part('local','er'), s4=part('local','ee'), all=s1+s2+s3+s4;
  const dd=/^\d{4}-(\d{2})-(\d{2})$/.exec(S.deductDate||'');
  const row=(c,lab,v,memo='')=>`<tr class="${c}"><td>${lab}</td><td class="num">${f2(v)}</td><td>里拉</td><td class="memo">${memo}</td></tr>`;
  $('prSgk').innerHTML='<tbody>'
    +row('a','① 本會負擔駐外人員報銷額：',s1)
    +row('b','② 駐外人員自付額：',s2,netAll?'已從駐外人員薪資扣除（發淨額），列入經常費報銷，不核增給個人':'不入駐外系統，記得要核增付給個人')
    +row('c','③ 本會負擔當地雇員報銷額：',s3)
    +row('d','④ 當地雇員社保費自付額：',s4)
    +`<tr class="sum"><td>以上總計繳款①+②+③+④：</td><td class="num hl">${f2(all)}</td><td colspan="2">（另需繳納文書稅、教育捐及特別捐 <span class="red">${f2(n(S.extra))}</span> TL）</td></tr>
    <tr class="sum"><td>本會報銷金額${netAll?'①+②+③':'①+③'}：</td><td class="num">${f2(s1+s3+(netAll?s2:0))}</td><td colspan="2"></td></tr>
    <tr class="sum"><td>扣款</td><td class="num hl">${f2(all)}</td><td colspan="2" class="red">${dd?`${+dd[1]}/${+dd[2]} 扣款`:''}</td></tr></tbody>`;
}
function renderAllPr(){
  $('prMonth').value=S.month||''; $('prRate').value=S.rate||''; $('prExtra').value=S.extra||''; $('prDeduct').value=S.deductDate||'';
  $('prLocked').checked=!!S.locked;
  renderSettings(); syncAuto(); renderPeople(); renderResults(); fillSaved();
  if(REVIEW) document.querySelectorAll('.pr input,.pr select').forEach(el=>{ if(el.id!=='prSaved') el.disabled=true; });
}

/* ---------- 儲存 ---------- */
async function flush(){
  if(REVIEW) return;   // 唯讀：不寫入
  if(!PDB||!S||!/^\d{4}-\d{2}$/.test(S.month||'')||!allowed())return;
  if(writing){again=true;return}
  writing=true; status('儲存中…');
  const body=clone({...S,updatedAt:new Date().toISOString()});
  try{ await PDB.collection('payrolls').doc(S.month).set(body); months[S.month]=body; fillSaved(); status('已儲存 · '+new Date().toLocaleTimeString()); }
  catch(e){ console.error('[payroll save]',e); status(e&&e.code==='permission-denied'?'沒有權限儲存（請確認 Firestore 規則已更新）':'儲存失敗，請稍後再改一次'); }
  writing=false; if(again){again=false;flush()}
}
function changed(){ if(REVIEW) return; renderResults(); clearTimeout(timer); timer=setTimeout(flush,900); }

function bySalary(list){ return list.slice().sort((a,b)=>n(b.salary)-n(a.salary)); }
function blankMonth(m){
  const prev=Object.keys(months).filter(k=>k<m).sort().pop();
  const src=prev?months[prev]:null;
  if(!src) return {month:m,rate:'',extra:'',locked:false,set:{...DEF_SET},people:[]};
  return {month:m,rate:'',extra:src.extra||'',locked:false,set:{...DEF_SET,...src.set},
    people:bySalary(src.people).map(p=>({...p,ot:[],bonus:'',paid:30,work:0,empId:p.empId||(p.type==='local'?guessEmp(p.name):''),auto:p.type==='local'?(p.auto!==false):false}))};
}
function lastSaved(d){
  const t=new Date(d.updatedAt||''); if(isNaN(t)) return '';
  return ' · 最後修改 '+new Intl.DateTimeFormat('zh-TW',{timeZone:TZ,dateStyle:'medium',timeStyle:'short'}).format(t)+'（伊斯坦堡時間）';
}
function openMonth(m){
  if(months[m]){ S=clone(months[m]); S.set={...DEF_SET,...S.set}; S.people=bySalary(S.people); renderAllPr(); status(REVIEW?'已鎖定'+lastSaved(S):S.locked?'本月已鎖定':'已載入'); return; }
  if(REVIEW) return;
  S=blankMonth(m); renderAllPr(); changed();
}

async function load(){
  if(loaded||loading) return; loading=true;
  status('讀取中…');
  try{
    PDB=firebase.firestore();
    /* 覆核頁一定要帶 locked==true 的條件，Firestore 規則才會放行 */
    const col=PDB.collection('payrolls');
    const snap=await (REVIEW ? col.where('locked','==',true) : col).get();
    snap.forEach(d=>{ months[d.id]=d.data(); });
    loaded=true;
    const ks=Object.keys(months).sort();
    if(REVIEW){
      if(ks.length) openMonth(ks[ks.length-1]);
      else { $('panel-payroll').innerHTML='<p class="pr-note">目前沒有已鎖定的月份。伊斯坦堡中心鎖定當月薪資後，這裡就會出現。</p>'; }
      loading=false; return;
    }
    const cur=currentYm();
    if(ks.length) openMonth(cur);   // 本月還沒有資料時，自動沿用上個月的人員建立
    else { S={month:cur,rate:'',extra:'',locked:false,set:{...DEF_SET},people:[]}; renderAllPr(); status('還沒有資料：可以按下方「匯入備份」，或直接新增人員'); }
  }catch(e){
    console.error('[payroll load]',e);
    status(REVIEW&&e&&e.code==='permission-denied'?'這個帳號沒有覆核權限，請聯絡伊斯坦堡中心 Eva':e&&e.code==='permission-denied'?'沒有權限讀取薪資資料（請確認 Firestore 規則已更新）':'讀取失敗，請重新整理');
  }
  loading=false;
}

/* ---------- 事件 ---------- */
function wire(){
  $('prMonth').addEventListener('change',e=>{const m=e.target.value;if(/^\d{4}-\d{2}$/.test(m)&&m!==S.month)openMonth(m)});
  $('prSaved').addEventListener('change',e=>{const m=e.target.value;if(m&&m!==S.month)openMonth(m)});
  $('prRate').addEventListener('input',e=>{S.rate=e.target.value;changed()});
  $('prDeduct').addEventListener('input',e=>{S.deductDate=e.target.value;changed()});   // 不會帶到下個月
  $('prExtra').addEventListener('input',e=>{S.extra=e.target.value;changed()});
  $('prLocked').addEventListener('change',e=>{S.locked=e.target.checked; syncAuto(); renderPeople(); changed();});
  $('prSettings').addEventListener('input',e=>{
    const d=e.target.dataset;
    if(d.s){S.set[d.s]=n(e.target.value)}
    else if(d.st){S.set[d.st]=e.target.value}
    else if(d.sb){S.set[d.sb]=e.target.checked}
    else return;
    if(d.st||d.sb){ syncAuto(); renderPeople(); }
    changed();
  });
  const pe=$('prPeople');
  pe.addEventListener('input',e=>{
    const card=e.target.closest('.pr-person');if(!card)return;const p=S.people[+card.dataset.i];
    const k=e.target.dataset.k,o=e.target.dataset.o;
    if(o){const row=e.target.closest('.pr-ot');p.ot[+row.dataset.j][o]=e.target.value}
    else if(k){
      if(e.target.readOnly) return;
      p[k]=e.target.type==='checkbox'?e.target.checked:e.target.value;
      if(k==='type'){ if(p.type==='local'){p.trans=true;p.work=p.work||0;p.ot=p.ot||[];p.empId=p.empId||guessEmp(p.name);p.auto=!!p.empId}else{p.auto=false} }
      if(k==='empId'){ p.auto=!!p.empId; }
      if(k==='salary'||k==='retired'){ const g=card.querySelector('[data-gross]'); if(g) g.textContent='稅前 gross：US$ '+f2(toGross(p,p.salary)); }
      if(k==='type'||k==='empId'||k==='auto'||k==='netSal'){ syncAuto(); renderPeople(); }
    }
    changed();
  });
  pe.addEventListener('click',e=>{
    const card=e.target.closest('.pr-person');if(!card)return;const i=+card.dataset.i,p=S.people[i];
    if(e.target.closest('[data-addot]')){(p.ot=p.ot||[]).push({lab:'',n:0,h:0,usd:''})}
    else if(e.target.dataset.del!=null){p.ot.splice(+e.target.dataset.del,1)}
    else if(e.target.closest('[data-rm]')){ if(!confirm(`把 ${p.name||'這個人'} 從 ${S.month} 的薪資表移除？`))return; S.people.splice(i,1)}
    else return;
    renderPeople();changed();
  });
  $('prAddLocal').addEventListener('click',()=>{S.people.push({name:'',type:'local',retired:false,salary:0,paid:30,work:0,trans:true,ot:[],empId:'',auto:false});renderPeople();changed()});
  $('prBonusAll').addEventListener('click',()=>{
    S.people.forEach(p=>{ if(p.type==='local') p.bonus=n(p.salary); });
    renderPeople(); changed(); toast('已幫當地雇員填入一個月月薪；駐外人員需要的話請在卡片上自己填');
  });
  $('prBonusClear').addEventListener('click',()=>{ S.people.forEach(p=>{ p.bonus=''; }); renderPeople(); changed(); });
  $('prAddExpat').addEventListener('click',()=>{S.people.push({name:'',type:'expat',retired:false,salary:0,paid:30,work:0,trans:false,ot:[],stampSelf:true});renderPeople();changed()});
  $('prCopy').addEventListener('click',async()=>{
    const t=[...$('prSheet').rows].map(r=>[...r.cells].map(c=>c.innerText.replace(/\n/g,' ')).join('\t')).join('\n')+`\nUS$:TL = 1:${S.rate}`;
    try{await navigator.clipboard.writeText(t);toast('已複製，可貼到 Excel')}catch(e){toast('無法自動複製，請手動選取表格')}
  });
  $('prExport').addEventListener('click',()=>{
    const data=Object.keys(months).sort().map(id=>({id,data:months[id]}));
    const blob=new Blob([JSON.stringify(data,null,1)],{type:'application/json'});
    const url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download=`payroll-backup-${todayIst()}.json`;document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  });
  $('prImport').addEventListener('change',async e=>{
    const f=e.target.files[0]; e.target.value=''; if(!f) return;
    let list;
    try{ const j=JSON.parse(await f.text()); list=Array.isArray(j)?j:Object.entries(j).map(([id,data])=>({id,data})); }
    catch(err){ toast('檔案不是正確的 JSON'); return; }
    list=list.filter(x=>x&&/^\d{4}-\d{2}$/.test(x.id)&&x.data&&Array.isArray(x.data.people));
    if(!list.length){ toast('檔案裡沒有薪資月份'); return; }
    const over=list.filter(x=>months[x.id]).map(x=>x.id);
    if(!confirm(`匯入 ${list.map(x=>x.id).join('、')}？`+(over.length?`\n${over.join('、')} 已經有資料，會被覆蓋。`:''))) return;
    try{
      for(const x of list){
        const d=clone(x.data); d.month=x.id; d.set={...DEF_SET,...d.set};
        d.people.forEach(p=>{ if(p.type==='local'){ p.empId=p.empId||guessEmp(p.name); if(p.auto==null) p.auto=false; } });
        if(d.locked==null) d.locked=true;
        await PDB.collection('payrolls').doc(x.id).set(d); months[x.id]=d;
      }
      openMonth(list[list.length-1].id); toast('已匯入');
    }catch(err){ console.error(err); toast('匯入失敗：'+(err.code||err.message)); }
  });
}

/* ---------- 給 index.html 呼叫 ---------- */
window.payrollGate=function(){
  const btn=$('payrollTabBtn'), ok=allowed();
  if(btn) btn.style.display=ok?'':'none';
  if(!ok){
    const panel=$('panel-payroll');
    if(panel && panel.style.display!=='none'){ panel.style.display='none'; const ov=document.querySelector('#adminUI .tab[data-tab="overview"]'); if(ov) ov.click(); }
    return;
  }
  /* 打卡、假單資料變動時，更新自動帶入的天數（不重畫輸入欄，免得打字被打斷） */
  if(loaded && S && built){
    const ch=syncAuto();
    S.people.forEach((p,i)=>{
      const card=document.querySelector(`#prPeople .pr-person[data-i="${i}"]`); if(!card) return;
      ['paid','work'].forEach(k=>{ const el=card.querySelector(`input[data-k="${k}"]`); if(el && el.readOnly && document.activeElement!==el) el.value=p[k]; });
      const note=card.querySelector('.pr-att'); if(note && p.empId){ const a=attFor(p.empId,S.month); if(a && p.auto && !S.locked) note.textContent=attNote(a); }
    });
    if(ch) changed(); else renderResults();
  }
};
window.payrollOpen=function(){
  if(!allowed()) return;
  buildPanel(); load();
};
window.payrollSignOut=function(){
  S=null; months={}; loaded=false; PDB=null; built=false;
  const panel=$('panel-payroll'); if(panel) panel.innerHTML='';
};
})();
