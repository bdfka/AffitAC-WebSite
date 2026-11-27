let mode="login", me=null, socket=null, aiHistory=[];
const $=id=>document.getElementById(id);
function toast(msg){$("toast").textContent=msg;$("toast").classList.add("show");setTimeout(()=>$("toast").classList.remove("show"),2600)}
function modal(open){$("authModal").classList.toggle("hidden",!open);if(open)$("authUsername").focus()}
function setMode(m){mode=m;$("authEyebrow").textContent=m==="login"?"WELCOME BACK":"JOIN AFFITAC";$("authTitle").textContent=m==="login"?"Войти в аккаунт":"Создать аккаунт";$("authDesc").textContent=m==="login"?"Продолжи работу с AffitAC.":"Зарегистрируй аккаунт за пару секунд.";$("authSubmit").innerHTML=(m==="login"?"Войти":"Зарегистрироваться")+" <b>↗</b>";$("authPassword").autocomplete=m==="login"?"current-password":"new-password";$("authPassword").placeholder="Пароль (от 10 символов)";$("authError").textContent="";modal(true)}
["loginOpen"].forEach(id=>$(id).onclick=()=>setMode("login"));
["registerOpen","heroRegister","freeRegister"].forEach(id=>$(id).onclick=()=>setMode("register"));
$("closeModal").onclick=()=>modal(false);
$("switchAuth").onclick=()=>setMode(mode==="login"?"register":"login");
$("proButton").onclick=()=>me?toast("Онлайн-оплата пока не подключена. Pro может активировать администратор."):setMode("register");
$("authForm").onsubmit=async e=>{e.preventDefault();$("authError").textContent="";try{const r=await fetch("/api/"+mode,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:$("authUsername").value.trim(),password:$("authPassword").value})});const d=await r.json();if(!r.ok)throw Error(d.error||"Ошибка");me=d.user;modal(false);updateCabinetButton();toast("Добро пожаловать в AffitAC");}catch(err){$("authError").textContent=err.message}};
async function api(url,body){const r=await fetch(url,{method:body?"POST":"GET",headers:{"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});const d=await r.json();if(!r.ok)throw Error(d.error||"Ошибка");return d}
function updateCabinetButton(){$("cabinetOpen").textContent="Личный кабинет";$("cabinetOpen").setAttribute("aria-label",me?"Открыть личный кабинет":"Войти в личный кабинет")}function openDashboard(){$("dashboard").classList.remove("hidden");$("who").textContent=me.username;$("plan").textContent=me.plan;$("balance").textContent=me.balance;loadLicenseStatus();loadAiUsage();if(me.isAdmin){$("admin").classList.remove("hidden");loadAdmin();if(!socket){socket=io();socket.on("stats",s=>{$("totalUsers").textContent=s.users;$("totalPro").textContent=s.pro})}}$("dashboard").scrollIntoView({behavior:"smooth",block:"start"})}
async function loadAdmin(){try{const [s,u]=await Promise.all([api("/api/stats"),api("/api/admin/users")]);loadSiteSettings();$("totalUsers").textContent=s.users;$("totalPro").textContent=s.pro;$("usersList").innerHTML=u.users.map(x=>`<div class="user-row"><span><b>${escapeHtml(x.username)}</b> <small>· ${x.plan} · баланс ${x.balance}</small></span><button class="btn btn-ghost" data-user="${escapeHtml(x.username)}" data-ban="${x.banned?0:1}">${x.banned?"Разблокировать":"Заблокировать"}</button></div>`).join("");document.querySelectorAll("[data-ban]").forEach(b=>b.onclick=async()=>{try{await api("/api/admin/ban",{username:b.dataset.user,banned:b.dataset.ban==="1"});loadAdmin();toast("Статус пользователя обновлён")}catch(e){toast(e.message)}})}catch(e){toast(e.message)}}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
$("grantPro").onclick=async()=>{try{await api("/api/admin/grant-pro",{username:$("proUser").value.trim()});loadAdmin();toast("Pro успешно выдан")}catch(e){toast(e.message)}};
$("grantBalance").onclick=async()=>{try{await api("/api/admin/balance",{username:$("balanceUser").value.trim(),amount:Number($("balanceAmount").value)});toast("Баланс начислен")}catch(e){toast(e.message)}};
async function loadLicenseStatus(){try{const d=await api("/api/license/status");$("licenseStatus").textContent=d.active?"Лицензия активна · сервер: "+(d.license.server_name||"ещё не подключался"):"Активной лицензии пока нет"}catch(e){$("licenseStatus").textContent=e.message}}
$("createLicense").onclick=async()=>{try{const d=await api("/api/license/create",{});$("licenseOutput").textContent=d.key;$("licenseOutput").classList.remove("hidden");await loadLicenseStatus();toast("Ключ создан. Скопируй его сейчас!")}catch(e){toast(e.message)}};
$("revokeLicense").onclick=async()=>{if(!confirm("Отозвать ключ? Подключённые серверы потеряют Pro после следующей проверки."))return;try{await api("/api/license/revoke",{});$("licenseOutput").classList.add("hidden");await loadLicenseStatus();toast("Лицензия отозвана")}catch(e){toast(e.message)}};
$("logout").onclick=async()=>{await api("/api/logout",{});location.reload()};
$("cabinetOpen").onclick=()=>{if(me)openDashboard();else setMode("login")};$("dashboardClose").onclick=()=>{$("dashboard").classList.add("hidden");window.scrollTo({top:0,behavior:"smooth"})};(async()=>{try{const d=await api("/api/me");me=d.user;updateCabinetButton()}catch{}})();


// AffitAC AI chat UI
function addAiMessage(role, text) {
  const wrap=document.createElement("div");
  wrap.className="ai-message "+role;
  const title=document.createElement("b");
  title.textContent=role==="user"?"Ты":"AffitAC AI";
  const body=document.createElement("p");
  body.textContent=text;
  wrap.append(title,body);
  $("aiMessages").appendChild(wrap);
  $("aiMessages").scrollTop=$("aiMessages").scrollHeight;
}
async function loadAiUsage(){
  try{
    const d=await api("/api/ai/usage");
    $("aiUsage").textContent=`Сегодня использовано: ${d.used} из ${d.limit} вопросов`;
  }catch(e){$("aiUsage").textContent=e.message}
}
$("aiForm").onsubmit=async e=>{
  e.preventDefault();
  const message=$("aiInput").value.trim();
  if(!message)return;
  addAiMessage("user",message);
  $("aiInput").value="";
  $("aiSend").disabled=true;
  $("aiSend").textContent="Думаю…";
  const pending=document.createElement("div");
  pending.className="ai-message assistant";pending.id="aiPending";
  pending.textContent="AffitAC AI печатает…";
  $("aiMessages").appendChild(pending);
  try {
    const d=await api("/api/ai/chat",{message,history:aiHistory});
    pending.remove();
    aiHistory.push({role:"user",content:message},{role:"assistant",content:d.answer});
    aiHistory=aiHistory.slice(-8);
    addAiMessage("assistant",d.answer);
    $("aiUsage").textContent=`Сегодня использовано: ${d.used} из ${d.limit} вопросов`;
  } catch(err) {
    pending.remove();
    addAiMessage("assistant","Ошибка: "+err.message);
  } finally {
    $("aiSend").disabled=false;
    $("aiSend").textContent="Отправить ↗";
    $("aiInput").focus();
  }
};


async function loadSiteSettings(){
  try{
    const d=await api("/api/admin/settings");
    $("settingAiEnabled").checked=d.settings.ai_enabled;
    $("settingRegistrationEnabled").checked=d.settings.registration_enabled;
    $("settingFreeLimit").value=d.settings.ai_free_daily_limit;
    $("settingProLimit").value=d.settings.ai_pro_daily_limit;
    $("settingsStatus").textContent="Настройки загружены";
  }catch(e){$("settingsStatus").textContent=e.message}
}
$("saveSettings").onclick=async()=>{
  const payload={
    ai_enabled:$("settingAiEnabled").checked,
    registration_enabled:$("settingRegistrationEnabled").checked,
    ai_free_daily_limit:Number($("settingFreeLimit").value),
    ai_pro_daily_limit:Number($("settingProLimit").value)
  };
  $("saveSettings").disabled=true;
  try{
    await api("/api/admin/settings",payload);
    $("settingsStatus").textContent="✓ Настройки сохранены";
    toast("Настройки сайта обновлены");
  }catch(e){$("settingsStatus").textContent=e.message;toast(e.message)}
  finally{$("saveSettings").disabled=false}
};
