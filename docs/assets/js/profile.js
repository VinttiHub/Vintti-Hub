// cache de los últimos balances calculados para la tabla de detalles
let LAST_BALANCES = null
let MY_REQUESTS = [];
// ===== Utilities =====
const $ = (sel, root=document) => root.querySelector(sel);
const $all = (sel, root=document) => [...root.querySelectorAll(sel)];
// --- Date-only helpers (local, sin UTC) ---
const _ISO_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// Local avatar overrides for the profile page.
// Images live in docs/assets/img — map lowercase emails or numeric IDs to filenames.
const PROFILE_AVATAR_BASE = (typeof AVATAR_BASE === "string" ? AVATAR_BASE : "./assets/img/");
const PROFILE_AVATAR_BY_EMAIL = {
  // 'name@vintti.com': 'avatar.png',
};
const PROFILE_AVATAR_BY_USER_ID = {
  // 123: 'avatar.png',
};

function parseISODateLocal(s){
  if (!s) return null;
  if (_ISO_ONLY.test(s)) {
    const [y,m,d] = s.split('-').map(Number);
    return new Date(y, m - 1, d); // <-- local midnight
  }
  // Si llega otro formato, normalizamos a fecha local (tirando hora)
  const d = new Date(s);
  if (isNaN(d)) return null;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function toLocalISO(d){
  if (!(d instanceof Date) || isNaN(d)) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isBirthdayToday(value){
  const raw = String(value || "").trim();
  if (!raw) return false;
  const iso = raw.slice(0, 10);
  if (!_ISO_ONLY.test(iso)) return false;
  return iso.slice(5, 10) === toLocalISO(new Date()).slice(5, 10);
}

// ===== US Federal Holidays (observed) for UI =====
// utilidades para calcular n-ésimo día de la semana y último lunes, etc.
function nthWeekday(year, month /*1-12*/, weekday /*0=Sun..6=Sat*/, n /*1..4*/){
  const first = new Date(year, month-1, 1);
  const firstW = first.getDay();
  const offset = (weekday - firstW + 7) % 7;
  const day = 1 + offset + (n - 1) * 7;
  return new Date(year, month-1, day);
}
function lastWeekday(year, month /*1-12*/, weekday){
  const last = new Date(year, month, 0); // last day of month
  const w = last.getDay();
  const offset = (w - weekday + 7) % 7;
  return new Date(year, month-1, last.getDate() - offset);
}
function observed(d){
  // Sat -> Fri, Sun -> Mon
  const w = d.getDay();
  if (w === 6) { const x=new Date(d); x.setDate(d.getDate()-1); return x; }
  if (w === 0) { const x=new Date(d); x.setDate(d.getDate()+1); return x; }
  return d;
}
function computeUSHolidaysObserved(year){
  const set = new Set();
  function add(dt){ set.add(toLocalISO(dt)); }
  // fijos con observancia
  add(observed(new Date(year,0,1)));   // New Year's Day
  add(observed(new Date(year,5,19)));  // Juneteenth
  add(observed(new Date(year,6,4)));   // Independence Day
  add(observed(new Date(year,10,11))); // Veterans Day
  add(observed(new Date(year,11,25))); // Christmas
  // móviles
  add(nthWeekday(year,1,1,3));  // MLK (Mon=1, 3rd)
  add(nthWeekday(year,2,1,3));  // Presidents (3rd Mon Feb)
  add(lastWeekday(year,5,1));   // Memorial (last Mon May)
  add(nthWeekday(year,9,1,1));  // Labor (1st Mon Sep)
  add(nthWeekday(year,10,1,2)); // Columbus/Indigenous (2nd Mon Oct)
  add(nthWeekday(year,11,4,4)); // Thanksgiving (4th Thu Nov)  (Thu=4)
  return set;
}
// Días libres que da Vintti a todo el equipo. Fecha exacta: valen sólo ese año.
// Misma lista en backend/profile_routes.py (VINTTI_COMPANY_DAYS_OFF): si tocás una, tocá la otra.
const VINTTI_COMPANY_DAYS_OFF = ["2026-12-24", "2026-12-31"];
// Cuenta business days (Mon-Fri, sin feriados US observados ni días libres de Vintti)
function businessDaysBetweenISO(startISO, endISO){
  const a = parseISODateLocal(startISO), b = parseISODateLocal(endISO);
  if (!a || !b || b < a) return 0;

  const years = [];
  for(let y=a.getFullYear(); y<=b.getFullYear(); y++) years.push(y);

  const hols = new Set();
  years.forEach(y=>{
    const s = computeUSHolidaysObserved(y);
    for (const d of s) hols.add(d);
  });
  VINTTI_COMPANY_DAYS_OFF.forEach(d => hols.add(d));

  let cnt = 0;
  const cur = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  while (cur <= b){
    const w = cur.getDay();
    const iso = toLocalISO(cur);
    if (w>=1 && w<=5 && !hols.has(iso)) cnt++;
    cur.setDate(cur.getDate()+1);
  }
  return cnt;
}
// Wrapper: si es vacation => business days; otro => inclusivo calendario
function daysForKind(kind, startISO, endISO){
  const k = String(kind || "").toLowerCase();
  if (k === "vacation") return businessDaysBetweenISO(startISO, endISO);
  // VD/Holiday: inclusivo calendario **en local**
  const da = parseISODateLocal(startISO);
  const db = parseISODateLocal(endISO);
  if (!da || !db || db < da) return 0;
  return Math.round((db - da)/86400000) + 1;
}

function floorToHalfDay(value){
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.floor(n * 2) / 2;
}

function proratedVacationDaysForYear(startDateValue, fallbackDays = 15){
  const fallback = _toNum(fallbackDays) || 15;
  const start = parseISODateLocal(startDateValue);
  if (!start) return floorToHalfDay(fallback);

  const currentYear = new Date().getFullYear();
  const startYear = start.getFullYear();
  if (startYear < currentYear) return floorToHalfDay(fallback);
  if (startYear > currentYear) return 0;

  const monthsWorked = Math.max(0, 12 - start.getMonth());
  return Math.floor((monthsWorked * 15 * 2) / 12) / 2;
}

function proratedHolidayDaysForYear(startDateValue){
  const start = parseISODateLocal(startDateValue);
  if (!start) return 4;

  const currentYear = new Date().getFullYear();
  const startYear = start.getFullYear();
  if (startYear < currentYear) return 4;
  if (startYear > currentYear) return 0;

  const quarter = Math.floor(start.getMonth() / 3) + 1;
  return Math.max(0, 5 - quarter);
}

function showToast(el, text, ok=true){
  el.textContent = text;
  el.style.color = ok ? "#0f766e" : "#b91c1c";
  setTimeout(()=> el.textContent = "", 3500);
}
function syncModalBodyLock(){
  const hasOpenModal = !!document.querySelector(".modal.active, .modal[open]");
  document.body.classList.toggle("modal-open", hasOpenModal);
}
function openTimeoffModal(){
  $("#timeoffModal").classList.add("active");
  $("#timeoffModal").setAttribute("open","");
  syncTimeoffLimitState();
  syncModalBodyLock();
}
function ensureMobileTimeoffButton(){
  const btn = document.getElementById("btnOpenTimeoffMobile");
  if (!btn) return () => {};
  btn.hidden = false;
  btn.onclick = (e) => {
    e.preventDefault();
    openTimeoffModal();
  };
  return () => {
    btn.hidden = false;
  };
}
function closeModal(modal){
  if (!modal) return;
  modal.classList.remove("active");
  modal.removeAttribute("open");
  syncModalBodyLock();
  if (modal.id === "adminDeleteModal"){
    ADMIN_DELETE_TARGET = null;
    setAdminDeleteStatus("");
  }
}
function closeTimeoffModal(){
  const m = $("#timeoffModal");
  closeModal(m);
}

function showSuccessSplash(){
  const s = $("#timeoffCongrats");
  if (!s) return;
  s.classList.add("active");
  setTimeout(()=> s.classList.remove("active"), 2200);
}

// Wire modal triggers
document.addEventListener("click", (e)=>{
  const t = e.target;
  const timeoffBtn = t.closest?.("#btnOpenTimeoff, #btnOpenTimeoffMobile, #btnOpenTimeoffInlineMobile");
  if (timeoffBtn) { e.preventDefault(); openTimeoffModal(); }
  if (t.matches("[data-close-modal]")) {
    e.preventDefault();
    closeModal(t.closest(".modal"));
  }
  const removeBtn = t.closest?.("[data-leaderof-remove]");
  if (removeBtn){
    e.preventDefault();
    const id = Number(removeBtn.getAttribute("data-leaderof-remove"));
    if (id){
      ADMIN_LEADER_OF_SELECTED.delete(id);
      renderLeaderOfTags();
    }
  }

  const adminColorOption = t.closest?.("#adminColorChoice .admin-color-option");
  if (adminColorOption){
    e.preventDefault();
    setAdminCreateColor(adminColorOption.getAttribute("data-color-value"));
    return;
  }

  const adminColorBtn = t.closest?.("[data-admin-color]");
  if (adminColorBtn){
    e.preventDefault();
    onAdminSetColor(adminColorBtn);
    return;
  }

  const adminResendBtn = t.closest?.("[data-admin-resend]");
  if (adminResendBtn){
    e.preventDefault();
    onAdminResendInvite(adminResendBtn);
    return;
  }

  const adminDeleteBtn = t.closest?.("[data-admin-delete]");
  if (adminDeleteBtn){
    e.preventDefault();
    const userId = Number(adminDeleteBtn.getAttribute("data-admin-delete"));
    if (!userId) return;
    const cached = ADMIN_USERS_CACHE.find((user)=> Number(user?.user_id) === userId);
    const user = cached || {
      user_id: userId,
      user_name: adminDeleteBtn.getAttribute("data-user-name") || "",
      email_vintti: adminDeleteBtn.getAttribute("data-user-email") || ""
    };
    openAdminDeleteModal(user);
  }
});

function initialsFromName(name=""){
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  return (parts[0]?.[0]||"").toUpperCase() + (parts[1]?.[0]||"").toUpperCase();
}
function resolveInitials(name="", provided=""){
  const clean = String(provided || "").trim();
  if (clean) return clean.toUpperCase();
  return initialsFromName(name);
}

const TEAM_MOOD_OPTIONS = [
  { key: "energetic", emoji: "🔋", label: "Energetic" },
  { key: "good", emoji: "🙂", label: "Good" },
  { key: "neutral", emoji: "⚪", label: "Neutral" },
  { key: "low_energy", emoji: "🪫", label: "Low Energy" },
  { key: "stressed", emoji: "🌪️", label: "Stressed" }
];
const TEAM_MOOD_BY_KEY = new Map(TEAM_MOOD_OPTIONS.map((opt) => [opt.key, opt]));

function escapeHtml(value){
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderTeamMoods(items){
  const host = document.getElementById("orgMoodBoard");
  if (!host) return;

  if (!Array.isArray(items) || items.length === 0){
    host.innerHTML = `<div class="org-mood-empty">No moods registered today yet.</div>`;
    return;
  }

  const cards = items.map((entry) => {
    const moodKey = String(entry.mood || "").trim();
    const info = TEAM_MOOD_BY_KEY.get(moodKey) || { emoji: "✨", label: moodKey || "Mood" };
    const nickname = entry.nickname || `User ${entry.user_id || ""}`.trim();
    return `
      <div class="org-mood-item" data-uid="${escapeHtml(entry.user_id || "")}">
        <div class="org-mood-emoji" aria-hidden="true">${escapeHtml(info.emoji)}</div>
        <div class="org-mood-meta">
          <div class="org-mood-name">${escapeHtml(nickname)}</div>
          <div class="org-mood-label">${escapeHtml(info.label)}</div>
        </div>
      </div>
    `;
  }).join("");

  host.innerHTML = cards;
}

async function loadTeamMoods(){
  const host = document.getElementById("orgMoodBoard");
  if (!host) return;
  host.innerHTML = `<div class="org-mood-empty">Loading moods...</div>`;
  try{
    const res = await api(`/moods/today/team`, { method: "GET", cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    renderTeamMoods(data);
  }catch(err){
    console.error("loadTeamMoods error:", err);
    host.innerHTML = `<div class="org-mood-empty">Could not load team moods.</div>`;
  }
}

function wireMonthlyMoodRecapButton(){
  const button = document.getElementById("viewMonthlyMoodRecapBtn");
  if (!button) return;

  button.addEventListener("click", async () => {
    if (typeof window.maybeShowMonthlyMoodRecap !== "function"){
      console.warn("Monthly mood recap is not available on this page.");
      return;
    }

    const previous = button.textContent;
    button.disabled = true;
    button.textContent = "Opening wrapped...";

    try {
      await window.maybeShowMonthlyMoodRecap({ force: true, delayMs: 0 });
    } catch (error) {
      console.warn("Could not open monthly mood recap", error);
      alert("We couldn't open your monthly wrapped right now.");
    } finally {
      button.disabled = false;
      button.textContent = previous;
    }
  });
}

const ORG_ROOT_USER_ID = 1;
const ORG_USER_DETAILS_CACHE = new Map();

function toLeaderId(raw){
  const id = Number(raw);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function sortOrgUsers(users){
  return [...users].sort((a, b)=>{
    const teamA = String(a?.team || "").toLowerCase();
    const teamB = String(b?.team || "").toLowerCase();
    if (teamA !== teamB) return teamA.localeCompare(teamB);
    return String(a?.user_name || "").localeCompare(String(b?.user_name || ""), undefined, { sensitivity: "base" });
  });
}

function safeOrgChildren(parentId, childrenByLeaderId, pathIds=new Set()){
  const rawChildren = sortOrgUsers(childrenByLeaderId.get(parentId) || []);
  return rawChildren.filter((child)=>{
    const cid = Number(child?.user_id);
    if (!Number.isFinite(cid) || cid <= 0) return false;
    if (cid === Number(parentId)) return false; // self-cycle
    return !pathIds.has(cid); // ancestor-cycle
  });
}

function getOrgRoleValue(user){
  const direct = String(user?.role ?? user?.rol ?? user?.role_type ?? "").trim();
  if (direct) return direct;
  const row = user && typeof user === "object" ? user : null;
  if (!row) return "";
  for (const [key, value] of Object.entries(row)){
    const normalized = String(key || "").trim().toLowerCase();
    if (normalized === "role" || normalized === "rol" || normalized === "role_type"){
      const found = String(value ?? "").trim();
      if (found) return found;
    }
  }
  return "";
}

function formatOrgRoleHtml(rawRole){
  const clean = String(rawRole || "").trim();
  if (!clean) return "Sin rol";
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 2){
    return `${escapeHtml(parts[0])}<br>${escapeHtml(parts[1])}`;
  }
  return escapeHtml(clean);
}

function hasOrgRole(user){
  return getOrgRoleValue(user).length > 0;
}

function mergeOrgUser(baseUser, nextUser){
  const base = baseUser && typeof baseUser === "object" ? baseUser : {};
  const next = nextUser && typeof nextUser === "object" ? nextUser : {};
  return { ...base, ...next };
}

async function fetchOrgUserDetails(userId){
  const uid = Number(userId);
  if (!Number.isFinite(uid) || uid <= 0) return null;
  if (ORG_USER_DETAILS_CACHE.has(uid)) return ORG_USER_DETAILS_CACHE.get(uid);
  try{
    const res = await api(`/users/${encodeURIComponent(uid)}`, { method: "GET", cache: "no-store" });
    if (!res.ok){
      ORG_USER_DETAILS_CACHE.set(uid, null);
      return null;
    }
    const row = await res.json();
    const payload = row && typeof row === "object" ? row : null;
    ORG_USER_DETAILS_CACHE.set(uid, payload);
    return payload;
  }catch(err){
    console.warn("fetchOrgUserDetails warning:", err);
    ORG_USER_DETAILS_CACHE.set(uid, null);
    return null;
  }
}

function renderOrgPersonCard(user, { isRoot=false, isLeader=false, isLeaf=false } = {}){
  const id = Number(user?.user_id);
  const rawNickname = String(user?.nickname || "").trim();
  const fallbackShortName = String(user?.user_name || "").trim().split(/\s+/)[0] || "";
  const displayName = rawNickname || fallbackShortName || `User ${id || ""}`.trim();
  const name = escapeHtml(displayName);
  const rawRole = getOrgRoleValue(user);
  const role = formatOrgRoleHtml(rawRole);
  const initials = escapeHtml(resolveInitials(displayName, user?.initials || ""));
  const avatarSrc = resolveProfileAvatarSource({
    avatar_url: user?.avatar_url,
    email_vintti: user?.email_vintti,
    user_id: id
  });
  const birthdayCardClass = isBirthdayToday(user?.fecha_nacimiento) ? " has-birthday-confetti" : "";
  const safeAvatarSrc = escapeHtml(avatarSrc || "");
  const avatarMarkup = safeAvatarSrc
    ? `
      <div class="org-avatar">
        <img data-org-avatar class="org-avatar-img" src="${safeAvatarSrc}" alt="${name}" loading="lazy" />
        <span class="org-avatar-fallback" style="display:none;">${initials}</span>
      </div>
    `
    : `<div class="org-avatar is-fallback"><span class="org-avatar-fallback">${initials}</span></div>`;
  const cardClasses = [
    "org-person",
    birthdayCardClass,
    isRoot ? "is-root" : "",
    !isRoot && isLeader ? "is-leader" : "",
    !isRoot && isLeaf ? "is-leaf" : ""
  ].filter(Boolean).join(" ");
  // El color de equipo se lee por el anillo del avatar y el borde de la tarjeta;
  // el puntito de la esquina quedaba de más.
  const teamColor = normalizeTeamColor(user?.color);
  return `
    <article class="${cardClasses}"${teamColorAttr(teamColor)} data-uid="${escapeHtml(id || "")}" role="button" tabindex="0" aria-label="Open profile for ${name}">
      ${avatarMarkup}
      <h3 class="org-person-name">${name}</h3>
      <div class="org-person-role">${role}</div>
    </article>
  `;
}

// Fila de hermanos: la usa renderOrgBranch para los reportes de alguien y
// renderOrgChartLayout para los jefes que comparten un mismo cartel de
// departamento. Es una sola implementación a propósito: las reglas de
// has-branches y de la barra que une hermanos viven acá y en profile.css, y
// duplicar el markup las dejaría desincronizadas.
// forceLeader: los jefes de departamento van siempre en azul, tengan o no gente
// a cargo (si no, uno sin reportes se dibujaría como hoja).
function renderOrgNodeRow(children, childrenByLeaderId, depth, pathIds, { forceLeader=false } = {}){
  if (!children.length) return "";
  const nodes = children.map((child)=>{
    const cid = Number(child?.user_id);
    const nextPath = new Set(pathIds);
    if (Number.isFinite(cid) && cid > 0) nextPath.add(cid);
    const hasChildren = safeOrgChildren(cid, childrenByLeaderId, nextPath).length > 0;
    return { child, cid, nextPath, hasChildren };
  });
  // Si algún hermano tiene su propio subárbol, la fila no puede envolver: los
  // que sobran caerían debajo de los hijos de ese hermano y parecerían sus
  // reportes. Con puras hojas, envolver es seguro y queda más compacto.
  const hasBranches = nodes.some((node)=> node.hasChildren);
  const cls = [
    "org-children",
    hasBranches ? "has-branches" : "",
    children.length >= 6 ? "is-dense" : ""
  ].filter(Boolean).join(" ");
  return `
    <div class="${cls}" data-depth="${depth}">
      ${nodes.map(({ child, cid, nextPath, hasChildren })=> `
          <div class="org-node">
            <span class="org-connector" aria-hidden="true"></span>
            ${renderOrgPersonCard(child, { isLeader: forceLeader || hasChildren, isLeaf: !forceLeader && !hasChildren })}
            ${renderOrgBranch(cid, childrenByLeaderId, depth + 1, nextPath)}
          </div>
        `).join("")}
    </div>
  `;
}

function renderOrgBranch(parentId, childrenByLeaderId, depth=1, pathIds=new Set()){
  if (depth > 10) return "";
  const children = safeOrgChildren(parentId, childrenByLeaderId, pathIds);
  return renderOrgNodeRow(children, childrenByLeaderId, depth, pathIds);
}

// El cartel morado sale del `team` del jefe de la columna, así que dos jefes con
// el mismo team comparten cartel (Founder's Office = Jaz + Lar). Sin `team` el
// cartel cae al nombre de la persona, y ahí fusionar mostraría el nombre de uno
// solo: esos quedan cada uno en su propia columna.
function orgDeptGroupKey(lead){
  const team = String(lead?.team || "").trim().toLowerCase();
  return team || `#uid:${Number(lead?.user_id) || 0}`;
}

// Agrupa respetando el orden en que vienen: safeOrgChildren ya los devuelve
// ordenados por team y después por user_name, así que las columnas salen
// alfabéticas solas.
function groupOrgDepartments(departmentLeads){
  const groups = new Map();
  departmentLeads.forEach((lead)=>{
    const key = orgDeptGroupKey(lead);
    const list = groups.get(key) || [];
    list.push(lead);
    groups.set(key, list);
  });
  return [...groups.values()];
}

function renderOrgChartLayout(root, childrenByLeaderId){
  const host = document.getElementById("orgChartTree");
  if (!host) return;
  if (!root){
    host.innerHTML = `<div class="org-mood-empty">Could not resolve an org chart root.</div>`;
    return;
  }

  const rootId = Number(root?.user_id);
  const rootPath = new Set();
  if (Number.isFinite(rootId) && rootId > 0) rootPath.add(rootId);
  const departmentLeads = safeOrgChildren(rootId, childrenByLeaderId, rootPath);

  if (!departmentLeads.length){
    host.innerHTML = `
      <div class="org-board">
        <div class="org-root-wrap">${renderOrgPersonCard(root, { isRoot: true })}</div>
      </div>
    `;
    return;
  }

  host.innerHTML = `
    <div class="org-board">
      <div class="org-root-wrap">${renderOrgPersonCard(root, { isRoot: true, isLeader: true })}</div>
      <div class="org-root-stem" aria-hidden="true"></div>
      <div class="org-dept-grid">
        ${groupOrgDepartments(departmentLeads).map((leads)=>{
          const head = leads[0];
          const deptLabel = escapeHtml(String(head?.team || head?.user_name || "Team").toUpperCase());
          let body;
          if (leads.length === 1){
            const leadId = Number(head?.user_id);
            const path = new Set(rootPath);
            if (Number.isFinite(leadId) && leadId > 0) path.add(leadId);
            body = `
              ${renderOrgPersonCard(head, { isLeader: true, isLeaf: false })}
              ${renderOrgBranch(leadId, childrenByLeaderId, 1, path)}
            `;
          } else {
            // Varios jefes bajo un mismo cartel: se dibujan como la fila de
            // hermanos de cualquier otro nivel, cada uno con su propio subárbol.
            body = renderOrgNodeRow(leads, childrenByLeaderId, 1, rootPath, { forceLeader: true });
          }
          return `
            <section class="org-dept">
              <div class="org-dept-pill">${deptLabel}</div>
              <span class="org-dept-stem" aria-hidden="true"></span>
              ${body}
            </section>
          `;
        }).join("")}
      </div>
    </div>
  `;
  hydrateOrgAvatars(host);
  syncOrgSiblingLines(host);
  watchOrgSiblingLines(host);
}

// La barra que une a los hermanos se dibuja por RENGLÓN VISUAL, no por fila del
// DOM: una fila que envuelve tiene dos renglones y una sola barra cruzaría el
// hueco entre ellos, atando tarjetas que no van juntas. Cuál es el primero y el
// último de cada renglón sólo se sabe después del layout, así que se marca acá
// y no en el HTML. Una tarjeta sola en su renglón no lleva barra: no hay a quién
// unirla, y sin esto quedaría un tramo suelto sobre ella.
function syncOrgSiblingLines(host){
  if (!host) return;
  host.querySelectorAll(".org-children").forEach((row)=>{
    const nodes = Array.from(row.children).filter((el)=> el.classList.contains("org-node"));
    nodes.forEach((node)=> node.classList.remove("has-sibling-bar", "is-line-start", "is-line-end"));
    // Con el panel oculto todo mide 0 y los renglones no se pueden distinguir.
    // No se marca nada: el ResizeObserver vuelve a llamar al abrir la pestaña.
    if (!nodes.length || !row.offsetWidth) return;

    let line = [];
    const flush = ()=>{
      if (line.length > 1){
        line.forEach((node)=> node.classList.add("has-sibling-bar"));
        line[0].classList.add("is-line-start");
        line[line.length - 1].classList.add("is-line-end");
      }
      line = [];
    };
    let top = null;
    nodes.forEach((node)=>{
      if (top !== null && Math.abs(node.offsetTop - top) > 1) flush();
      top = node.offsetTop;
      line.push(node);
    });
    flush();
  });
}

let ORG_LINE_OBSERVER = null;
let ORG_LINE_FRAME = 0;

// Re-marca cuando el host cambia de ancho: al abrir la pestaña (pasa de 0 a su
// tamaño) y en cada resize, que es cuando cambia dónde envuelve cada fila.
function watchOrgSiblingLines(host){
  if (!host || typeof ResizeObserver === "undefined") return;
  if (ORG_LINE_OBSERVER) ORG_LINE_OBSERVER.disconnect();
  ORG_LINE_OBSERVER = new ResizeObserver(()=>{
    // Las clases no afectan el layout (la barra es un ::before absoluto), pero
    // el rAF evita reentrar en el mismo frame que dispara el observer.
    cancelAnimationFrame(ORG_LINE_FRAME);
    ORG_LINE_FRAME = requestAnimationFrame(()=> syncOrgSiblingLines(host));
  });
  ORG_LINE_OBSERVER.observe(host);
}

function hydrateOrgAvatars(root){
  if (!root) return;
  root.querySelectorAll("[data-org-avatar]").forEach((img)=>{
    const fallback = img.nextElementSibling;
    const showFallback = ()=>{
      img.style.display = "none";
      if (fallback) fallback.style.display = "grid";
    };
    img.onload = ()=>{
      img.style.display = "block";
      if (fallback) fallback.style.display = "none";
    };
    img.onerror = showFallback;
    if (img.complete && img.naturalWidth === 0){
      showFallback();
    }
  });
}

function renderOrgChart(users){
  const host = document.getElementById("orgChartTree");
  if (!host) return;

  if (!Array.isArray(users) || users.length === 0){
    host.innerHTML = `<div class="org-mood-empty">No users found to build the org chart.</div>`;
    return;
  }

  const byId = new Map();
  users.forEach((user)=>{
    const uid = Number(user?.user_id);
    if (Number.isFinite(uid) && uid > 0) byId.set(uid, user);
  });

  const childrenByLeaderId = new Map();
  users.forEach((user)=>{
    const leaderId = toLeaderId(user?.lider);
    if (!leaderId) return;
    const list = childrenByLeaderId.get(leaderId) || [];
    list.push(user);
    childrenByLeaderId.set(leaderId, list);
  });

  let root = byId.get(ORG_ROOT_USER_ID) || null;
  if (!root){
    root = users.find((user)=> !toLeaderId(user?.lider)) || users[0] || null;
  }
  if (!root){
    host.innerHTML = `<div class="org-mood-empty">Could not resolve an org chart root.</div>`;
    return;
  }

  renderOrgChartLayout(root, childrenByLeaderId);
}

function renderOrgChartFromTree(root, childrenByLeaderId){
  renderOrgChartLayout(root, childrenByLeaderId);
}

async function fetchOrgTreeFromReports(rootId, seedUsers=[]){
  const childrenByLeaderId = new Map();
  const visited = new Set();
  const byId = new Map();
  const seededById = new Map();

  (Array.isArray(seedUsers) ? seedUsers : []).forEach((user)=>{
    const uid = Number(user?.user_id);
    if (!Number.isFinite(uid) || uid <= 0) return;
    const clean = user && typeof user === "object" ? user : {};
    seededById.set(uid, clean);
    byId.set(uid, clean);
  });

  let root = null;
  try{
    const rootRes = await api(`/users/${encodeURIComponent(rootId)}`, { method: "GET", cache: "no-store" });
    if (rootRes.ok){
      const rootData = await rootRes.json();
      const rid = Number(rootData?.user_id || rootId);
      const seeded = seededById.get(rid) || byId.get(rid) || null;
      root = mergeOrgUser(seeded, rootData);
      if (root?.user_id) byId.set(Number(root.user_id), root);
    }
  }catch(err){
    console.warn("org root fetch warning:", err);
  }

  async function walk(leaderId){
    const lid = Number(leaderId);
    if (!Number.isFinite(lid) || lid <= 0 || visited.has(lid)) return;
    visited.add(lid);

    const res = await api(`/users/reports?leader_id=${encodeURIComponent(lid)}`, { method: "GET", cache: "no-store" });
    if (!res.ok){
      if (res.status === 403 || res.status === 404) {
        childrenByLeaderId.set(lid, []);
        return;
      }
      throw new Error(await res.text());
    }
    const reports = await res.json();
    const cleanReports = (Array.isArray(reports) ? reports : []).filter((report)=>{
      const rid = Number(report?.user_id);
      return Number.isFinite(rid) && rid > 0 && rid !== lid; // guard self-reference
    });
    const normalizedReports = await Promise.all(cleanReports.map(async (report)=>{
      const uid = Number(report?.user_id);
      if (!Number.isFinite(uid) || uid <= 0) return report;
      let merged = mergeOrgUser(seededById.get(uid), report);
      if (!hasOrgRole(merged)){
        const detail = await fetchOrgUserDetails(uid);
        if (detail) merged = mergeOrgUser(merged, detail);
      }
      byId.set(uid, merged);
      return merged;
    }));
    childrenByLeaderId.set(lid, normalizedReports);
    await Promise.all(normalizedReports.map((report)=> walk(report?.user_id)));
  }

  await walk(rootId);

  if (!root){
    root = byId.get(Number(rootId)) || null;
  }

  return { root, childrenByLeaderId };
}

async function loadOrgChart(){
  const host = document.getElementById("orgChartTree");
  if (!host) return;
  host.innerHTML = `<div class="org-mood-empty">Loading team chart...</div>`;
  try{
    const res = await api(`/users`, { method: "GET", cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    // Ocultar empleados desactivados (soft delete) del org chart.
    const rows = (Array.isArray(data) ? data : []).filter(u => u?.is_active !== false);
    const hasLeaderData = rows.some((row)=> Object.prototype.hasOwnProperty.call(row || {}, "lider"));
    if (hasLeaderData){
      renderOrgChart(rows);
      return;
    }

    const tree = await fetchOrgTreeFromReports(ORG_ROOT_USER_ID, rows);
    renderOrgChartFromTree(tree?.root, tree?.childrenByLeaderId || new Map());
  }catch(err){
    console.error("loadOrgChart error:", err);
    host.innerHTML = `<div class="org-mood-empty">Could not load org chart.</div>`;
  }
}
// ===== Team PTO (helpers) =====
const LEADER_ACCESS_EMAILS = new Set([
  "agustin@vintti.com",
  "lara@vintti.com",
  "jazmin@vintti.com",
  "agostina@vintti.com",
  "bahia@vintti.com",
  "justo@vintti.com",
  "ana@vintti.com",
  "lucia@vintti.com",
  "camila@vintti.com",
  "mia@vintti.com",
]);
const TEAM_GLOBAL_EMAILS = new Set([
  "jazmin@vintti.com",
  "lara@vintti.com",
  "agustin@vintti.com",
]);
const ADMIN_ALLOWED_EMAILS = LEADER_ACCESS_EMAILS;
// Quien puede abrir la pestaña Admin puede asignar el color de equipo.
// Esto vale porque ADMIN_ALLOWED_EMAILS de backend/admin_access.py contiene a
// LEADER_ACCESS_EMAILS; si se rompe ese invariante, el selector aparece y el
// PATCH devuelve 403.
function canAssignTeamColor(){
  return ADMIN_ALLOWED_EMAILS.has(currentProfileEmail());
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i;
let ADMIN_STATUS_TIMER = null;
const ADMIN_GLOBAL_EMAILS = new Set([
  "jazmin@vintti.com",
  "agustin@vintti.com",
]);
const ADMIN_MANAGER_INCLUDE_EMAILS = new Set([
  "jazmin@vintti.com",
  "mia@vintti.com",
]);
const ADMIN_MANAGER_EXCLUDE_EMAILS = new Set([
  "camila@vintti.com",
]);
const ADMIN_MANAGER_LOOKUP = new Map();
const ADMIN_MANAGER_BY_ID = new Map();
const ADMIN_LEADER_LOOKUP = new Map();
const ADMIN_LEADER_BY_ID = new Map();
const ADMIN_LEADER_OF_SELECTED = new Map();
let ADMIN_LEADER_OPTIONS = [];
let ADMIN_LEADER_LOADED = false;
let ADMIN_USERS_CACHE = [];
let ADMIN_DELETE_TARGET = null;
let ADMIN_DELETE_STATUS_TIMER = null;
// user_id -> { invite_valid, invite_expires_at } de quienes nunca setearon password.
let ADMIN_INVITE_STATUS = new Map();
let ADMIN_USERS_STATUS_TIMER = null;
const _nz = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
const normalizeEmail = (value) => String(value || "").trim().toLowerCase();

function currentProfileEmail(){
  return normalizeEmail(PROFILE_CACHE?.email_vintti || document.getElementById("email_vintti")?.value || "");
}

function canViewWholeCompanyPto(){
  return TEAM_GLOBAL_EMAILS.has(currentProfileEmail());
}

function hasLeaderOnlyAccess(){
  return LEADER_ACCESS_EMAILS.has(currentProfileEmail());
}

function collectDirectReportIds(users, leaderId){
  const rootId = Number(leaderId);
  if (!Number.isFinite(rootId) || rootId <= 0) return new Set();

  const directReports = new Set();
  (Array.isArray(users) ? users : []).forEach((user)=>{
    const childId = Number(user?.user_id);
    const parentId = toLeaderId(user?.lider);
    if (!Number.isFinite(childId) || childId <= 0) return;
    if (parentId === rootId) directReports.add(childId);
  });
  return directReports;
}

function collectLeaderIds(users){
  const leaderIds = new Set();
  (Array.isArray(users) ? users : []).forEach((user)=>{
    const email = normalizeEmail(user?.email_vintti);
    const userId = Number(user?.user_id);
    if (userId > 0 && ADMIN_MANAGER_INCLUDE_EMAILS.has(email)) {
      leaderIds.add(userId);
    }
    const leaderId = toLeaderId(user?.lider);
    if (Number.isFinite(leaderId) && leaderId > 0) leaderIds.add(leaderId);
  });
  return leaderIds;
}

function filterTeamPtoUsers(allUsers){
  const rows = Array.isArray(allUsers) ? allUsers : [];
  if (canViewWholeCompanyPto()) return rows;

  const visibleIds = collectDirectReportIds(rows, CURRENT_USER_ID);
  if (!visibleIds.size) return [];

  return rows.filter((user)=> visibleIds.has(Number(user?.user_id)));
}

function filterAdminUsers(allUsers){
  const rows = Array.isArray(allUsers) ? allUsers : [];
  if (ADMIN_GLOBAL_EMAILS.has(currentProfileEmail())) return rows;

  const visibleIds = collectDirectReportIds(rows, CURRENT_USER_ID);
  if (!visibleIds.size) return [];

  return rows.filter((user)=> visibleIds.has(Number(user?.user_id)));
}

// Vacaciones ya aprobadas que caen el año que viene (no salen del saldo de este año).
function nextYearVacationNote(user){
  const days = _nz(user?.vacaciones_proximo_anio);
  if (!(days > 0)) return "";
  const year = user?.vacaciones_proximo_anio_year || (new Date().getFullYear() + 1);
  return `Already booked for ${year}: ${formatDayNumber(days)} day${days === 1 ? "" : "s"}`;
}

function calcVacation(user){
  const acc  = _nz(user.vacaciones_acumuladas);
  const work = proratedVacationDaysForYear(user.ingreso_vintti_date, user.vacaciones_habiles);
  const used = _nz(user.vacaciones_consumidas);
  const total = Math.max(0, acc + work);
  const avail = total - used;
  return { acc, work, total, used, avail };
}
function calcVintti(user){
  const used  = _nz(user.vintti_days_consumidos);
  const total = 2;                          
  const avail = Math.max(0, total - used);  
  return { total, used, avail };
}

function calcHoliday(user){
  const used  = _nz(user.feriados_consumidos);
  const total = proratedHolidayDaysForYear(user.ingreso_vintti_date);
  const avail = Math.max(0, total - used);  
  return { total, used, avail };
}

function renderTeamPtoTable(users){
  const host = document.getElementById("teamPtoTable");
  if (!host) return;

  // helper for zero-dimming
  const valEl = (n) => {
    const v = Number(n) || 0;
    const cls = v === 0 ? "mono zero" : "mono";
    return `<span class="${cls}">${v}</span>`;
  };

  // Header (with group markers + rounded corners handled by CSS)
  const header = `
    <div class="th th--name">Name</div>

    <div class="th th--vac group-vac" data-col="vac-acc"  title="Vacation Accrued">VAC ACC</div>
    <div class="th th--vac group-vac" data-col="vac-work" title="Vacation Current">VAC</div>
    <div class="th th--vac group-vac" data-col="vac-tot"  title="Vacation Total">VAC TOTAL</div>
    <div class="th th--vac group-vac" data-col="vac-used" title="Vacation Used">VAC USED</div>
    <div class="th th--vac group-vac" data-col="vac-left" title="Vacation Left">VAC LEFT</div>

    <div class="th th--vd  group-vd"  data-col="vd-tot"  title="Vintti Days Total">VD TOTAL</div>
    <div class="th th--vd  group-vd"  data-col="vd-used" title="Vintti Days Used">VD USED</div>
    <div class="th th--vd  group-vd"  data-col="vd-left" title="Vintti Days Left">VD LEFT</div>

    <div class="th th--hol group-hol" data-col="hol-tot"  title="Holiday Total">HOL TOTAL</div>
    <div class="th th--hol group-hol" data-col="hol-used" title="Holiday Used">HOL USED</div>
    <div class="th th--hol group-hol" data-col="hol-left" title="Holiday Left">HOL LEFT</div>
  `;

  if (!users?.length){
    host.innerHTML = `
      <div class="teampto-grid">
        ${header}
        <div class="cell plain" style="grid-column:1/-1;justify-content:center;">No data.</div>
      </div>
    `;
    return;
  }

  // sort A→Z
  users.sort((a,b)=> String(a.user_name||"").localeCompare(String(b.user_name||"")));

  // compute row data + collect totals for summary
  let totals = {
    vac_acc:0, vac_work:0, vac_total:0, vac_used:0, vac_left:0,
    vd_total:0, vd_used:0,  vd_left:0,
    hol_total:0, hol_used:0, hol_left:0
  };

  const rows = users.map(u=>{
    const name = u.user_name || "—";

    const vac = calcVacation(u); // {acc, work, total, used, avail}
    const vd  = calcVintti(u);   // {total, used, avail}
    const hol = calcHoliday(u);  // {total, used, avail}

    // accumulate totals
    totals.vac_acc   += vac.acc;
    totals.vac_work  += vac.work;
    totals.vac_total += vac.total;
    totals.vac_used  += vac.used;
    totals.vac_left  += vac.avail;

    totals.vd_total  += vd.total;
    totals.vd_used   += vd.used;
    totals.vd_left   += vd.avail;

    totals.hol_total += hol.total;
    totals.hol_used  += hol.used;
    totals.hol_left  += hol.avail;

    // one row (display: contents so hover/background applies to all cells)
    return `
      <div class="row" data-uid="${u.user_id || ''}">
        <div class="cell cell--name">
          ${teamColorDot(u.color)}
          <button class="name-link" data-uid="${u.user_id || ''}" type="button" title="View profile">${escapeHtml(name)}</button>
        </div>

        <div class="cell t-center group-vac border-l">${valEl(vac.acc)}</div>
        <div class="cell t-center group-vac">${valEl(vac.work)}</div>
        <div class="cell t-center group-vac">${valEl(vac.total)}</div>
        <div class="cell t-center group-vac">${valEl(vac.used)}</div>
        <div class="cell t-center group-vac"${nextYearVacationNote(u) ? ` title="${escapeHtml(nextYearVacationNote(u))}"` : ""}>${valEl(vac.avail)}${nextYearVacationNote(u) ? `<span class="pto-next-pill pto-next-pill--sm">+${formatDayNumber(_nz(u.vacaciones_proximo_anio))} in ${u.vacaciones_proximo_anio_year || ""}</span>` : ""}</div>

        <div class="cell t-center group-vd  border-l">${valEl(vd.total)}</div>
        <div class="cell t-center group-vd">${valEl(vd.used)}</div>
        <div class="cell t-center group-vd">${valEl(vd.avail)}</div>

        <div class="cell t-center group-hol border-l">${valEl(hol.total)}</div>
        <div class="cell t-center group-hol">${valEl(hol.used)}</div>
        <div class="cell t-center group-hol">${valEl(hol.avail)}</div>
      </div>
    `;
  }).join("");

  // summary row (highlighted)
  const summary = `
    <div class="row summary">
      <div class="cell cell--name summary__label">Team Total</div>

      <div class="cell t-center group-vac border-l">${valEl(totals.vac_acc)}</div>
      <div class="cell t-center group-vac">${valEl(totals.vac_work)}</div>
      <div class="cell t-center group-vac">${valEl(totals.vac_total)}</div>
      <div class="cell t-center group-vac">${valEl(totals.vac_used)}</div>
      <div class="cell t-center group-vac">${valEl(totals.vac_left)}</div>

      <div class="cell t-center group-vd  border-l">${valEl(totals.vd_total)}</div>
      <div class="cell t-center group-vd">${valEl(totals.vd_used)}</div>
      <div class="cell t-center group-vd">${valEl(totals.vd_left)}</div>

      <div class="cell t-center group-hol border-l">${valEl(totals.hol_total)}</div>
      <div class="cell t-center group-hol">${valEl(totals.hol_used)}</div>
      <div class="cell t-center group-hol">${valEl(totals.hol_left)}</div>
    </div>
  `;

  host.innerHTML = `
    <div class="teampto-grid">
      ${header}
      ${rows}
      ${summary}
    </div>
  `;
}
// ===== PTO Calendar (Approvals) =====

// stable color per person (by user_id or name)
function personColor(seedStr){
  const s = String(seedStr || "");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h*31 + s.charCodeAt(i)) >>> 0;

  let hue = h % 360;
  if (hue >= 70 && hue <= 120) hue = (hue + 100) % 360;

  return `oklch(0.6 0.10 ${hue}deg)`;
}

const PTO_KIND_LABEL = { vacation: "VAC", holiday: "HOL", vintti_day: "VD" };

function firstOfMonth(d){ return new Date(d.getFullYear(), d.getMonth(), 1); }
function lastOfMonth(d){ return new Date(d.getFullYear(), d.getMonth()+1, 0); }

function fmtMonthLabel(d){
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function expandEventsToDays(events, viewDate){
  // returns Map(key=YYYY-MM-DD, value=[items])
  const map = new Map();
  const start = firstOfMonth(viewDate);
  const end   = lastOfMonth(viewDate);
  const startTs = new Date(start.getFullYear(), start.getMonth(), 1).setHours(0,0,0,0);
  const endTs   = new Date(end.getFullYear(),   end.getMonth(),   end.getDate()).setHours(23,59,59,999);

  for (const ev of events){
    const a = parseISODateLocal(ev.start_date);
    const b = parseISODateLocal(ev.end_date);
    if (isNaN(a) || isNaN(b)) continue;

    // clip to visible month window
    let cur = new Date(Math.max(a, startTs));
    const to  = new Date(Math.min(b,   endTs));
    const isBusinessDayLocal = (d) => {
  const w = d.getDay();               // 0=Sun..6=Sat (local)
  if (w === 0 || w === 6) return false;
  const hols = computeUSHolidaysObserved(d.getFullYear());
  return !hols.has(toLocalISO(d));
};
while (cur <= to){
  const iso = toLocalISO(cur);

  // solo vacaciones: filtrar a días hábiles US; otros tipos, todos los días
  const ok = (String(ev.kind || '').toLowerCase() === 'vacation')
    ? isBusinessDayLocal(cur)
    : true;

  if (ok){
    if (!map.has(iso)) map.set(iso, []);
    map.get(iso).push(ev);
  }

  cur.setDate(cur.getDate()+1);
}
  }
  return map;
}

function renderApprovalsCalendarFromRows(rows){
  // filter only approved
  const approved = (rows || []).filter(r => String(r.status).toLowerCase() === 'approved');

  // build person palette & legend data
  const people = [];
  const byPerson = new Map();
  for (const r of approved){
    const key = String(r.user_id);
    if (!byPerson.has(key)){
      // El chip del calendario sigue usando personColor(): son 3 colores de
      // equipo contra N personas, así que el equipo entra sólo como puntito
      // en la leyenda y el calendario mantiene un color por persona.
      const color = personColor(key || r.user_name || r.user_email);
      const teamColor = normalizeTeamColor(r.color);
      byPerson.set(key, { name: r.user_name || "—", color, teamColor });
      people.push({ id: key, name: r.user_name || "—", color, teamColor });
    }
  }
  // legend
  const leg = document.getElementById("calLegend");
  if (leg){
    leg.innerHTML = people
      .sort((a,b)=> a.name.localeCompare(b.name))
      .map(p=> `<span class="leg"${teamColorAttr(p.teamColor)}><span class="dot" style="background:${p.color}"></span>${p.name}${teamColorDot(p.teamColor, "team-dot--sm")}</span>`)
      .join("") || `<span class="leg">No approved PTO yet.</span>`;
  }

  const host = document.getElementById("approvalsCalendar");
  const label = document.getElementById("calMonthLabel");
  const tip = document.getElementById("calTooltip");
  if (!host || !label || !tip) return;

  // view state
  let view = new Date(); // today
  view.setDate(1);

  function draw(){
    label.textContent = fmtMonthLabel(view);

    // build grid dates (start on Sunday)
    const first = firstOfMonth(view);
    const last  = lastOfMonth(view);
    const padStart = first.getDay(); // 0=Sun
    const padEnd   = 6 - last.getDay();

    const cells = [];
    // prev month tail
    for (let i=padStart; i>0; i--){
      const d = new Date(first); d.setDate(first.getDate() - i);
      cells.push({ date: d, out: true });
    }
    // month days
    for (let d=1; d<=last.getDate(); d++){
      cells.push({ date: new Date(view.getFullYear(), view.getMonth(), d), out:false });
    }
    // next month head
    for (let i=1; i<=padEnd; i++){
      const d = new Date(last); d.setDate(last.getDate() + i);
      cells.push({ date: d, out: true });
    }

    // date -> events today
    const map = expandEventsToDays(
      approved.map(r => ({
        ...r,
        _person: byPerson.get(String(r.user_id)) || { color: personColor(r.user_id), name: r.user_name || "—" }
      })),
      view
    );

    host.innerHTML = cells.map(({date, out})=>{
      const iso = toLocalISO(date);
      const todays = map.get(iso) || [];
      const evs = todays.slice(0,3).map(ev=>{
        const color = ev._person.color;
        const kind  = PTO_KIND_LABEL[ev.kind] || ev.kind;
        const title = `${ev.user_name || "—"} • ${kind}`;
        return `<div class="cal-badge" data-iso="${iso}" data-name="${ev.user_name||"-"}" data-kind="${kind}" style="--clr:${color}" title="${title}">
                  <span class="kind">${kind}</span><span class="who" style="overflow:hidden;text-overflow:ellipsis;">${ev.user_name||"—"}</span>
                </div>`;
      }).join("");

      // if more than 3, show a tiny counter
      const extra = todays.length > 3 ? `<div class="cal-badge" style="--clr:#cbd5e1">+${todays.length-3} more</div>` : "";

      return `
        <div class="cal-cell ${out ? 'cal-out':''}" data-date="${iso}">
          <div class="cal-daynum">${date.getDate()}</div>
          <div class="cal-events">${evs}${extra}</div>
        </div>`;
    }).join("");

    // hover tooltip
    host.querySelectorAll(".cal-badge").forEach(b=>{
      b.addEventListener("mouseenter", (e)=>{
        const name = b.dataset.name || "—";
        const kind = b.dataset.kind || "";
        const iso  = b.dataset.iso || "";
        tip.innerHTML = `<b>${name}</b><br><span style="opacity:.85">${kind} • ${iso}</span>`;
        tip.style.display = "block";
        const rect = b.getBoundingClientRect();
        tip.style.left = `${rect.left + rect.width/2 + window.scrollX}px`;
        tip.style.top  = `${rect.top + window.scrollY - 10}px`;
        tip.setAttribute("aria-hidden","false");
      });
      b.addEventListener("mouseleave", ()=>{
        tip.style.display = "none";
        tip.setAttribute("aria-hidden","true");
      });
    });
  }

  // nav
  const prev = document.getElementById("calPrev");
  const next = document.getElementById("calNext");
  prev?.addEventListener("click", ()=>{ view.setMonth(view.getMonth()-1); draw(); });
  next?.addEventListener("click", ()=>{ view.setMonth(view.getMonth()+1); draw(); });

  draw();
}

/* ===========================================================
   Team color (Azul / Rojo / Amarillo)
   Fuente de verdad: users.color. Sólo el admin lo asigna
   (PATCH /admin/users/<id>/color).
   =========================================================== */
const TEAM_COLORS = {
  azul:     { key: "azul",     label: "Team Azul" },
  rojo:     { key: "rojo",     label: "Team Rojo" },
  amarillo: { key: "amarillo", label: "Team Amarillo" },
};
const TEAM_COLOR_KEYS = ["azul", "rojo", "amarillo"];

function normalizeTeamColor(value){
  if (!value) return "";
  let v = String(value).trim().toLowerCase();
  v = v.normalize ? v.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : v;
  if (v.startsWith("team ")) v = v.slice(5).trim();
  return TEAM_COLORS[v] ? v : "";
}

function teamColorLabel(value){
  const key = normalizeTeamColor(value);
  return key ? TEAM_COLORS[key].label : "";
}

/** Atributo listo para interpolar dentro de plantillas de innerHTML. */
function teamColorAttr(value){
  const key = normalizeTeamColor(value);
  return key ? ` data-team-color="${key}"` : "";
}

/** Puntito de color. Devuelve "" si la persona todavía no tiene equipo. */
function teamColorDot(value, extraClass){
  const key = normalizeTeamColor(value);
  if (!key) return "";
  const cls = ["team-dot", extraClass].filter(Boolean).join(" ");
  return `<span class="${cls}" data-team-color="${key}" title="${TEAM_COLORS[key].label}" aria-label="${TEAM_COLORS[key].label}"></span>`;
}

/** Chip "Team Azul". Devuelve "" si no tiene equipo. */
function teamColorChip(value){
  const key = normalizeTeamColor(value);
  if (!key) return "";
  return `<span class="team-chip" data-team-color="${key}">${teamColorDot(key)}${TEAM_COLORS[key].label}</span>`;
}

/** Aplica / limpia data-team-color sobre un nodo ya renderizado. */
function applyTeamColor(el, value){
  if (!el) return "";
  const key = normalizeTeamColor(value);
  if (key) el.setAttribute("data-team-color", key);
  else el.removeAttribute("data-team-color");
  return key;
}

function resolveProfileAvatarSource({ avatar_url, email_vintti, user_id }){
  const direct = typeof avatar_url === "string" ? avatar_url.trim() : "";
  if (direct) return direct;

  const emailKey = String(email_vintti || "").trim().toLowerCase();
  if (emailKey){
    if (PROFILE_AVATAR_BY_EMAIL[emailKey]){
      return PROFILE_AVATAR_BASE + PROFILE_AVATAR_BY_EMAIL[emailKey];
    }
    if (typeof resolveAvatar === "function"){
      const resolved = resolveAvatar(emailKey);
      if (resolved) return resolved;
    } else if (typeof AVATAR_BY_EMAIL !== "undefined" && AVATAR_BY_EMAIL[emailKey]){
      return PROFILE_AVATAR_BASE + AVATAR_BY_EMAIL[emailKey];
    }
  }

  if (user_id !== undefined && user_id !== null){
    const idKey = String(user_id);
    const filename = PROFILE_AVATAR_BY_USER_ID[idKey] || PROFILE_AVATAR_BY_USER_ID[user_id];
    if (filename) return PROFILE_AVATAR_BASE + filename;
  }

  return "";
}

// —— Quick Profile helpers —— //
function openUserQuick(){ closeUserPtoQuick(); const m = $("#userQuickModal"); m?.classList.add("active"); m?.setAttribute("open",""); syncModalBodyLock(); }
function closeUserQuick(){ const m = $("#userQuickModal"); m?.classList.remove("active"); m?.removeAttribute("open"); syncModalBodyLock(); }
function openUserPtoQuick(){ closeUserQuick(); const m = $("#userPtoModal"); m?.classList.add("active"); m?.setAttribute("open",""); syncModalBodyLock(); }
function closeUserPtoQuick(){ const m = $("#userPtoModal"); m?.classList.remove("active"); m?.removeAttribute("open"); syncModalBodyLock(); }

// Avatar for quick card
function setQuickAvatar({ user_name, avatar_url, initials, email_vintti, user_id }){
  const img = $("#uqAvatarImg");
  const ini = $("#uqAvatarInitials");
  if (!img || !ini) return;

  const resolved = resolveInitials(user_name, initials);
  const showInitials = ()=>{
    img.style.display = "none";
    img.removeAttribute("src");
    ini.style.display = "grid";
    ini.textContent = resolved;
  };

  ini.textContent = resolved;

  const finalSrc = resolveProfileAvatarSource({ avatar_url, email_vintti, user_id });
  const trimmed = typeof finalSrc === "string" ? finalSrc.trim() : "";
  if (trimmed){
    img.alt = user_name || "User avatar";
    img.loading = "lazy";
    img.decoding = "async";
    img.style.display = "block";
    ini.style.display = "none";
    img.onload = ()=>{
      img.style.display = "block";
      ini.style.display = "none";
    };
    img.onerror = showInitials;
    if (img.src !== trimmed){
      img.src = trimmed;
    } else if (img.complete && img.naturalWidth === 0){
      showInitials();
    }
  }else{
    showInitials();
  }
}

function setPtoQuickAvatar({ user_name, avatar_url, initials, email_vintti, user_id }){
  const img = $("#upqAvatarImg");
  const ini = $("#upqAvatarInitials");
  if (!img || !ini) return;

  const resolved = resolveInitials(user_name, initials);
  const showInitials = ()=>{
    img.style.display = "none";
    img.removeAttribute("src");
    ini.style.display = "grid";
    ini.textContent = resolved;
  };

  ini.textContent = resolved;
  const finalSrc = resolveProfileAvatarSource({ avatar_url, email_vintti, user_id });
  const trimmed = typeof finalSrc === "string" ? finalSrc.trim() : "";
  if (trimmed){
    img.alt = user_name || "User avatar";
    img.loading = "lazy";
    img.decoding = "async";
    img.style.display = "block";
    ini.style.display = "none";
    img.onload = ()=>{
      img.style.display = "block";
      ini.style.display = "none";
    };
    img.onerror = showInitials;
    if (img.src !== trimmed) img.src = trimmed;
  } else {
    showInitials();
  }
}

function fmtLongDate(v){
  if (!v) return "—";
  const d = _ISO_ONLY.test(v) ? parseISODateLocal(v) : new Date(v);
  if (!d || isNaN(d)) return String(v);
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "2-digit" });
}

function fmtText(v){
  const text = String(v ?? "").trim();
  return text || "—";
}

function buildLocation(city, country){
  const parts = [String(city || "").trim(), String(country || "").trim()].filter(Boolean);
  return parts.join(", ");
}

function renderHobbyChips(raw){
  const host = $("#uqHobbies");
  if (!host) return;
  const items = String(raw || "")
    .split(",")
    .map((part)=> part.trim())
    .filter(Boolean)
    .slice(0, 12);

  if (!items.length){
    host.innerHTML = `<span class="quick-chip">No hobbies added yet</span>`;
    return;
  }

  host.innerHTML = items.map((item)=> `<span class="quick-chip">${escapeHtml(item)}</span>`).join("");
}

// Fill modal content
function renderUserQuick(u){
  $("#userQuickTitle").textContent = u.user_name || "Team Member";
  $("#uqName").textContent = u.user_name || "—";
  $("#uqEmail").textContent = fmtText(u.email_vintti);
  $("#uqRole").textContent = fmtText(u.role);
  $("#uqTeam").textContent = fmtText(u.team);
  $("#uqBirth").textContent = fmtLongDate(u.fecha_nacimiento);
  $("#uqStart").textContent = fmtLongDate(u.ingreso_vintti_date);
  $("#uqCountry").textContent = fmtText(u.country);
  $("#uqCity").textContent = fmtText(u.city);
  $("#uqFavoriteFood").textContent = fmtText(u.favorite_food);
  $("#uqAbout").textContent = fmtText(u.about_me);
  $("#uqFunFact").textContent = fmtText(u.fun_fact);

  const location = buildLocation(u.city, u.country);
  const locationWrap = $("#uqLocationWrap");
  if (locationWrap){
    if (location){
      locationWrap.hidden = false;
      $("#uqLocation").textContent = location;
    } else {
      locationWrap.hidden = true;
      $("#uqLocation").textContent = "—";
    }
  }
  renderHobbyChips(u.hobbies);

  // Color de equipo: tiñe la tarjeta entera (collage + avatar) y agrega el chip.
  const quickColor = normalizeTeamColor(u.color);
  applyTeamColor(document.querySelector("#userQuickModal .quick-card--collage"), quickColor);
  applyTeamColor(document.querySelector("#userQuickModal .quick-avatar"), quickColor);
  const quickChip = $("#uqTeamChip");
  if (quickChip){
    quickChip.innerHTML = teamColorChip(quickColor);
    quickChip.hidden = !quickColor;
  }

  setQuickAvatar({ user_name: u.user_name, avatar_url: u.avatar_url, initials: u.initials, email_vintti: u.email_vintti, user_id: u.user_id });
}

function renderUserPtoQuick(u){
  $("#userPtoTitle").textContent = u.user_name || "Team Member";
  $("#upqName").textContent = u.user_name || "—";
  $("#upqEmail").textContent = fmtText(u.email_vintti);
  $("#upqRole").textContent = fmtText(u.role);
  $("#upqTeam").textContent = fmtText(u.team);
  $("#upqEmergency").textContent = fmtText(u.emergency_contact);
  $("#upqAddress").textContent = fmtText(u.address);
  $("#upqBirth").textContent = fmtLongDate(u.fecha_nacimiento);
  $("#upqStart").textContent = fmtLongDate(u.ingreso_vintti_date);

  const vac = calcVacation(u);
  const vd = calcVintti(u);
  const hol = calcHoliday(u);
  $("#upqVacTotal").textContent = String(vac.avail);
  $("#upqVdTotal").textContent = String(vd.avail);
  $("#upqHolTotal").textContent = String(hol.avail);

  const ptoColor = normalizeTeamColor(u.color);
  applyTeamColor(document.querySelector("#userPtoModal .pto-quick-card"), ptoColor);
  applyTeamColor(document.querySelector("#userPtoModal .pto-quick-avatar"), ptoColor);
  const ptoChip = $("#upqTeamChip");
  if (ptoChip){
    ptoChip.innerHTML = teamColorChip(ptoColor);
    ptoChip.hidden = !ptoColor;
  }

  setPtoQuickAvatar({ user_name: u.user_name, avatar_url: u.avatar_url, initials: u.initials, email_vintti: u.email_vintti, user_id: u.user_id });
}

async function openUserQuickById(uid){
  const numericUid = Number(uid);
  if (!numericUid) return;

  renderUserQuick({
    user_name: "Loading…",
    email_vintti: "—",
    role: "—",
    team: "—",
    emergency_contact: "—",
    country: "",
    city: "",
    about_me: "",
    hobbies: "",
    favorite_food: "",
    fun_fact: "",
    fecha_nacimiento: null,
    ingreso_vintti_date: null,
    avatar_url: null
  });
  openUserQuick();

  try{
    const r = await api(`/users/${encodeURIComponent(numericUid)}`, { method:'GET' });
    if (!r.ok) throw new Error(await r.text());
    const u = await r.json();
    renderUserQuick(u);
  }catch(err){
    console.error("quick profile load error:", err);
    $("#userQuickTitle").textContent = "Could not load profile";
  }
}

async function openUserPtoQuickById(uid){
  const numericUid = Number(uid);
  if (!numericUid) return;

  renderUserPtoQuick({
    user_name: "Loading…",
    email_vintti: "—",
    role: "—",
    team: "—",
    emergency_contact: "—",
    address: "",
    fecha_nacimiento: null,
    ingreso_vintti_date: null,
    vacaciones_acumuladas: 0,
    vacaciones_habiles: 0,
    avatar_url: null
  });
  openUserPtoQuick();

  try{
    const r = await api(`/users/${encodeURIComponent(numericUid)}`, { method:'GET' });
    if (!r.ok) throw new Error(await r.text());
    const u = await r.json();
    renderUserPtoQuick(u);
  }catch(err){
    console.error("pto quick profile load error:", err);
    $("#userPtoTitle").textContent = "Could not load profile";
  }
}

// Click on a name → fetch + open
document.addEventListener("click", async (e)=>{
  const t = e.target;
  if (t.matches(".name-link")){
    e.preventDefault();
    await openUserPtoQuickById(t.dataset.uid);
  }

  const orgCard = t.closest(".org-person[data-uid]");
  if (orgCard){
    e.preventDefault();
    await openUserQuickById(orgCard.dataset.uid);
  }

  // close handlers reuse your generic [data-close-modal]
  if (t.matches("#userQuickModal [data-close-modal]")) { closeUserQuick(); }
  if (t.matches("#userPtoModal [data-close-modal-pto]")) { closeUserPtoQuick(); }
});

document.addEventListener("keydown", async (e)=>{
  if (e.key !== "Enter" && e.key !== " ") return;
  const orgCard = e.target.closest(".org-person[data-uid]");
  if (!orgCard) return;
  e.preventDefault();
  await openUserQuickById(orgCard.dataset.uid);
});

// ✅ Keep ONE copy only
async function loadTeamPto(){
  const host = document.getElementById("teamPtoTable");
  if (host){
    host.innerHTML = `<div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div>`;
  }
  try{
    const r = await api(`/users`, { method: 'GET' });
    if (!r.ok) throw new Error(await r.text());
    const arr = await r.json();
    // Ocultar empleados desactivados (soft delete) de la tabla de balances.
    const activeOnly = (Array.isArray(arr) ? arr : []).filter(u => u?.is_active !== false);
    const filtered = filterTeamPtoUsers(activeOnly);
    // include vacation, vintti days AND holidays
    const slim = filtered.map(u => ({
      user_id: u.user_id,
      user_name: u.user_name,
      email_vintti: u.email_vintti,
      role: u.role,
      emergency_contact: u.emergency_contact,
      address: u.address,
      team: u.team,
      fecha_nacimiento: u.fecha_nacimiento,
      ingreso_vintti_date: u.ingreso_vintti_date,
      avatar_url: u.avatar_url,
      initials: u.initials,
      color: u.color,

      // Vacation
      vacaciones_acumuladas: u.vacaciones_acumuladas,
      vacaciones_habiles: u.vacaciones_habiles,
      vacaciones_consumidas: u.vacaciones_consumidas,
      vacaciones_proximo_anio: u.vacaciones_proximo_anio,
      vacaciones_proximo_anio_year: u.vacaciones_proximo_anio_year,
      // Vintti Days (solo consumidos)
      vintti_days_consumidos: u.vintti_days_consumidos,
      // Holidays (solo consumidos)
      feriados_consumidos: u.feriados_consumidos,
    }));

    renderTeamPtoTable(slim);
  }catch(err){
    console.error('loadTeamPto error:', err);
    if (host){
      host.innerHTML = `
        <div class="th">Name</div><div class="th">Address</div><div class="th t-right">Vac Acc</div><div class="th t-right">Vac</div>
        <div class="th t-right">Vac Total</div><div class="th t-right">Vac Used</div><div class="th t-right">Vac Left</div>
        <div class="th t-right">VD Total</div><div class="th t-right">VD Used</div><div class="th t-right">VD Left</div>
        <div class="th t-right">Hol Total</div><div class="th t-right">Hol Used</div><div class="th t-right">Hol Left</div>
        <div class="cell plain" style="grid-column:1/-1;justify-content:center;">Could not load team PTO.</div>
      `;
    }
  }
}
// ===== Leaders' Approvals Tab =====

function enableApprovalsTab(){
  const tabsBar = document.getElementById('tabsBar');
  const panel = document.getElementById('panel-approvals');
  if (!tabsBar || !panel) return;
  if (tabsBar.querySelector('[data-tab="approvals"]')) return; // already added

  const btn = document.createElement('button');
  btn.className = 'tab';
  btn.dataset.tab = 'approvals';
  btn.id = 'tab-approvals';
  btn.type = 'button';
  btn.setAttribute('aria-selected', 'false');
  btn.textContent = 'Approvals';
  tabsBar.appendChild(btn);

  wireTabs(); // rebind to include this tab
}

function fmtDateShort(s){
  if (!s) return "";
  const d = parseISODateLocal(s);
  if (!d) return s;
  return d.toLocaleDateString(undefined, { weekday:"short", month:"short", day:"2-digit", year:"numeric" });
}
function daysInclusive(a, b){
  const da = parseISODateLocal(a), db = parseISODateLocal(b);
  if (!da || !db) return 0;
  return Math.max(0, Math.round((db - da)/86400000)) + 1;
}
const kindBadgeClass = (k) => ({ vacation:"badge--vac", holiday:"badge--hol", vintti_day:"badge--vd" }[k] || "");
const kindLabel = (k) => String(k||"").replace("_"," ").replace(/\b\w/g, m=>m.toUpperCase());

function showApprovalsToast(text, ok=true){
  const t = document.getElementById("approvalsToast");
  if (!t) return;
  t.textContent = text;
  t.style.color = ok ? "#0f766e" : "#b91c1c";
  setTimeout(()=> t.textContent = "", 3500);
}

function hydrateAvatarImages(root){
  if (!root) return;
  root.querySelectorAll("[data-avatar-img]").forEach(img => {
    const fallback = img.nextElementSibling;
    const showFallback = ()=>{
      img.style.display = "none";
      if (fallback) fallback.style.display = "grid";
    };
    img.onload = ()=>{
      img.style.display = "block";
      if (fallback) fallback.style.display = "none";
    };
    img.onerror = showFallback;
    if (img.complete && img.naturalWidth === 0){
      showFallback();
    }
  });
}

function renderApprovalsTable(items){
  const hostPending = document.getElementById("approvalsTable");
  if (!hostPending) return;
  const hostHistory = document.getElementById("approvalsHistoryTable");
  const pendingWrap = hostPending.closest(".approvals-table-wrap");
  const historyWrap = hostHistory?.closest(".approvals-table-wrap");

  hostPending.classList.add("approvals-grid");
  if (hostHistory) hostHistory.classList.add("approvals-grid");

  // Header para la tabla de pendientes (con acciones)
const headerPending = `
  <div class="hdr hdr--employee">Employee</div>
  <div class="hdr hdr--request">Request Date</div>
  <div class="hdr hdr--return">Return Date</div>
  <div class="hdr hdr--days">Days</div>
  <div class="hdr hdr--type">Type</div>
  <div class="hdr hdr--status">Status</div>
  <div class="hdr hdr--action">Action</div>
`;

// Histórico: 6 columnas (sin Action)
const headerHistory = `
  <div class="hdr hdr--employee">Employee</div>
  <div class="hdr hdr--request">Request Date</div>
  <div class="hdr hdr--return">Return Date</div>
  <div class="hdr hdr--days">Days</div>
  <div class="hdr hdr--type">Type</div>
  <div class="hdr hdr--status">Status</div>
`;


  const pending = (items || []).filter(r => String(r.status || "").toLowerCase() === "pending");
  const processed = (items || []).filter(r => {
    const s = String(r.status || "").toLowerCase();
    return s === "approved" || s === "rejected";
  });

  function esc(s){
    return String(s).replace(/[&<>"']/g, function(m){
      return ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      })[m];
    });
  }

  function avatarMarkup(name, avatarUrl, initials, email, userId, color){
    const fallback = resolveInitials(name || "", initials);
    const tc = teamColorAttr(color);
    const resolvedUrl = resolveProfileAvatarSource({ avatar_url: avatarUrl, email_vintti: email, user_id: userId });
    if (!resolvedUrl){
      return `<div class="avatar-min"${tc}>${esc(fallback)}</div>`;
    }
    const safeUrl = esc(resolvedUrl);
    const safeName = esc(name || "User avatar");
    const safeInitials = esc(fallback);
    return `
      <div class="avatar-min"${tc}>
        <img data-avatar-img class="avatar-img" src="${safeUrl}" alt="${safeName}" loading="lazy" />
        <span class="avatar-fallback" aria-hidden="true" style="display:none;">${safeInitials}</span>
      </div>
    `;
  }

function buildRow(r, withActions){
  const avatar = avatarMarkup(r.user_name, r.avatar_url, r.initials, r.email_vintti, r.user_id, r.color);

  const startLbl = fmtDateShort(r.start_date);
  const endLbl   = fmtDateShort(r.end_date);
  const days = requestDaysValue(r);

  const kClass = ({ vacation:"badge--vac", holiday:"badge--hol", vintti_day:"badge--vd" }[r.kind] || "");
  const kLabel = String(r.kind || "").replace("_"," ").replace(/\b\w/g, m=>m.toUpperCase());
  const statusLower = String(r.status || "").toLowerCase();

  const noteBtn = r.reason
    ? '<button class="note-dot" type="button" aria-label="View note" title="' +
        esc(r.reason) + '" data-note="' + esc(r.reason) + '">💬</button>'
    : '';

  // 👉 sólo agregamos columna de acciones si withActions === true
  const actionsCell = withActions
    ? `
      <div class="cell col-actions">
        <div class="actions t-right">
          <button class="btn tiny approve" data-action="approve">✔️</button>
          <button class="btn tiny reject"  data-action="reject">❌</button>
        </div>
      </div>
    `
    : "";   // histórico: nada

  return `
    <div class="row ${statusLower}" data-id="${r.id}">
      <div class="cell col-employee">
        ${avatar}
        <div class="uinfo">
          <div class="uname">
            ${teamColorDot(r.color, "team-dot--sm")}
            ${r.user_name || "—"}
            ${noteBtn}
          </div>
          <div class="uteam">${r.team ? "Team: " + r.team : ""}</div>
        </div>
      </div>
      <div class="cell col-request"><time>${startLbl}</time></div>
      <div class="cell col-return"><time>${endLbl}</time></div>
      <div class="cell col-days">${formatDaysLabel(days)}</div>
      <div class="cell col-type"><span class="badge-soft ${kClass}">${kLabel}</span></div>
      <div class="cell col-status"><span class="status ${statusLower}">${r.status}</span></div>
      ${actionsCell}
    </div>
  `;
}

  // === Tabla de pendientes ===
  if (!pending.length){
    hostPending.innerHTML = headerPending + `
      <div class="cell plain" style="grid-column:1/-1;justify-content:center;">
        No requests from your team.
      </div>
    `;
  } else {
    hostPending.innerHTML = headerPending + pending.map(r => buildRow(r, true)).join("");
  }
  hydrateAvatarImages(hostPending);
  if (pendingWrap) pendingWrap.scrollLeft = 0;

  // === Tabla de histórico ===
  if (hostHistory){
    if (!processed.length){
      hostHistory.innerHTML = headerHistory + `
        <div class="cell plain" style="grid-column:1/-1;justify-content:center;">
          No approved or rejected requests yet.
        </div>
      `;
    } else {
      hostHistory.innerHTML = headerHistory + processed.map(r => buildRow(r, false)).join("");
    }
    hydrateAvatarImages(hostHistory);
    if (historyWrap) historyWrap.scrollLeft = 0;
  }

  // Wire de botones solo en la tabla de pendientes
  hostPending.querySelectorAll("[data-action]").forEach(btn=>{
    btn.onclick = async ()=>{
      const row = btn.closest(".row");
      const id = row?.dataset?.id;
      const action = btn.dataset.action; // approve | reject
      if (!id) return;

      row.classList.remove("row--approved","row--rejected");
      if (action === "approve") row.classList.add("row--approved");
      if (action === "reject")  row.classList.add("row--rejected");

      try{
        const r = await api(`/leader/time_off_requests/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type":"application/json" },
          body: JSON.stringify({ status: action === "approve" ? "approved" : "rejected" })
        });
        if (!r.ok) throw new Error(await r.text());
        const j = await r.json();

        const chip = row.querySelector(".status");
        chip.classList.remove("pending","approved","rejected");
        chip.classList.add(j.status);
        chip.textContent = j.status;

        try {
          loadTeamPto();
          // 🔄 recarga ambas tablas, así el item pasa de "pending" → histórico
          loadLeaderApprovals();
        } catch {}
      }catch(err){
        row.classList.remove("row--approved","row--rejected");
        showApprovalsToast("Could not update: " + (err?.message || "error"), false);
      }
    };
  });
}
async function loadLeaderApprovals(){
  const host = document.getElementById("approvalsTable");
  if (host){
    host.innerHTML = `<div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div>`;
  }
  try{
    const r = await api(`/leader/time_off_requests`, { method:'GET' });
    if (r.status === 403) return false;
    if (!r.ok) throw new Error(await r.text());
    const rows = await r.json();

    // team pill (unchanged) ...
    try{
      const meRes = await api(`/profile/me`, { method:'GET' });
      if (meRes.ok){
        const me = await meRes.json();
        if (me?.team){
          document.getElementById("approvalsTeamName").textContent = me.team;
          document.getElementById("approvalsTeamPill").hidden = false;
        }
      }
    }catch{}

    if (!document.getElementById("approvalsTeamPill").hidden && !document.getElementById("approvalsTeamName").textContent){
      const firstTeam = rows?.[0]?.team;
      if (firstTeam){
        document.getElementById("approvalsTeamName").textContent = firstTeam;
        document.getElementById("approvalsTeamPill").hidden = false;
      }
    }

    renderApprovalsTable(rows);
    // NEW: calendar right below
    renderApprovalsCalendarFromRows(rows);

    return true;
  }catch(err){
    console.error('loadLeaderApprovals error:', err);
    if (host){
      host.innerHTML = `<div class="cell plain" style="grid-column:1/-1;justify-content:center;">Could not load approvals.</div>`;
    }
    return false;
  }
}

function enableTeamTab(){
  const tabsBar = document.getElementById('tabsBar');
  const panel = document.getElementById('panel-teampto');
  if (!tabsBar || !panel) return;

  // Avoid duplicating if already present
  if (tabsBar.querySelector('[data-tab="teampto"]')) return;

  const btn = document.createElement('button');
  btn.className = 'tab';
  btn.dataset.tab = 'teampto';
  btn.id = 'tab-teampto';
  btn.type = 'button';
  btn.setAttribute('aria-selected', 'false');
  btn.textContent = 'Team PTO'; // short & clear

  tabsBar.appendChild(btn);
  wireTabs(); // rebind events including this new tab
}

function enableAdminTab(){
  const tabsBar = document.getElementById('tabsBar');
  const panel = document.getElementById('panel-admin');
  if (!tabsBar || !panel) return;
  if (tabsBar.querySelector('[data-tab="admin"]')) return;

  const btn = document.createElement('button');
  btn.className = 'tab';
  btn.dataset.tab = 'admin';
  btn.id = 'tab-admin';
  btn.type = 'button';
  btn.setAttribute('aria-selected', 'false');
  btn.textContent = 'Admin';
  tabsBar.appendChild(btn);
  wireTabs();
}

function buildLeaderLabel(user){
  const name = (user?.user_name || "").trim() || "—";
  const email = (user?.email_vintti || "").trim().toLowerCase();
  return email ? `${name} · ${email}` : name;
}

function renderLeaderOfTags(){
  const host = document.getElementById("adminLeaderOfTags");
  const hidden = document.getElementById("adminLeaderOfUserIds");
  if (hidden){
    const ids = Array.from(ADMIN_LEADER_OF_SELECTED.keys());
    hidden.value = ids.length ? ids.join(",") : "";
  }
  if (!host) return;
  host.innerHTML = "";
  ADMIN_LEADER_OF_SELECTED.forEach((label, id)=>{
    const pill = document.createElement("span");
    pill.className = "leader-tag";
    const text = document.createElement("span");
    text.textContent = label;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("data-leaderof-remove", String(id));
    btn.setAttribute("aria-label", `Remove ${label}`);
    btn.textContent = "×";
    pill.append(text, btn);
    host.appendChild(pill);
  });
}

function clearLeaderOfSelection(){
  ADMIN_LEADER_OF_SELECTED.clear();
  renderLeaderOfTags();
  const input = document.getElementById("adminLeaderOfInput");
  if (input) input.value = "";
}

function addLeaderOfById(candidateId){
  const idNum = Number(candidateId);
  if (!idNum || ADMIN_LEADER_OF_SELECTED.has(idNum)) return false;
  const label = ADMIN_LEADER_BY_ID.get(idNum) || `ID ${idNum}`;
  ADMIN_LEADER_OF_SELECTED.set(idNum, label);
  renderLeaderOfTags();
  return true;
}

function commitLeaderOfSelection(){
  const input = document.getElementById("adminLeaderOfInput");
  if (!input) return;
  const raw = (input.value || "").trim();
  if (!raw) return;
  const id = ADMIN_LEADER_LOOKUP.get(raw.toLowerCase());
  if (!id) return;
  if (addLeaderOfById(id)){
    input.value = "";
  }
}

function syncAdminLeaderSelection(){
  const input = document.getElementById("adminLeaderInput");
  const hidden = document.getElementById("adminLeaderUserId");
  if (!input || !hidden) return;
  const key = (input.value || "").trim().toLowerCase();
  const leaderId = ADMIN_MANAGER_LOOKUP.get(key);
  hidden.value = leaderId ? String(leaderId) : "";
}

function wireAdminLeaderInput(){
  const input = document.getElementById("adminLeaderInput");
  if (input && !input.dataset.bound){
    input.addEventListener("input", syncAdminLeaderSelection);
    input.addEventListener("change", syncAdminLeaderSelection);
    input.dataset.bound = "1";
  }
  const multi = document.getElementById("adminLeaderOfInput");
  if (multi && !multi.dataset.bound){
    const commit = () => commitLeaderOfSelection();
    multi.addEventListener("change", commit);
    multi.addEventListener("blur", commit);
    multi.addEventListener("keydown", (ev)=>{
      if (ev.key === "Enter" || ev.key === ","){
        ev.preventDefault();
        commit();
      }
    });
    multi.dataset.bound = "1";
  }
}

async function ensureAdminLeaderOptions(force=false){
  if (ADMIN_LEADER_LOADED && !force) return;
  const managerListEl = document.getElementById("adminManagerOptions");
  const listEl = document.getElementById("adminLeaderOptions");
  const input = document.getElementById("adminLeaderInput");
  if (!managerListEl || !listEl || !input) return;
  try{
    const res = await api(`/users`, { method: "GET" });
    if (!res.ok) throw new Error("Could not load leaders");
    const rows = await res.json();
    ADMIN_LEADER_OPTIONS = Array.isArray(rows) ? rows : [];
    const leaderIds = collectLeaderIds(ADMIN_LEADER_OPTIONS);
    ADMIN_MANAGER_LOOKUP.clear();
    ADMIN_MANAGER_BY_ID.clear();
    ADMIN_LEADER_LOOKUP.clear();
    ADMIN_LEADER_BY_ID.clear();
    managerListEl.replaceChildren();
    listEl.replaceChildren();
    const managerFrag = document.createDocumentFragment();
    const frag = document.createDocumentFragment();
    ADMIN_LEADER_OPTIONS.forEach((user)=>{
      if (!user?.user_id) return;
      const label = buildLeaderLabel(user);
      const idNum = Number(user.user_id);
      const email = normalizeEmail(user?.email_vintti);
      if (leaderIds.has(idNum) && !ADMIN_MANAGER_EXCLUDE_EMAILS.has(email)){
        ADMIN_MANAGER_LOOKUP.set(label.toLowerCase(), idNum);
        ADMIN_MANAGER_BY_ID.set(idNum, label);
        const managerOpt = document.createElement("option");
        managerOpt.value = label;
        managerFrag.appendChild(managerOpt);
      }
      ADMIN_LEADER_LOOKUP.set(label.toLowerCase(), idNum);
      ADMIN_LEADER_BY_ID.set(idNum, label);
      const opt = document.createElement("option");
      opt.value = label;
      frag.appendChild(opt);
    });
    managerListEl.appendChild(managerFrag);
    listEl.appendChild(frag);
    ADMIN_LEADER_LOADED = true;
    syncAdminLeaderSelection();
    const current = Array.from(ADMIN_LEADER_OF_SELECTED.entries());
    let changed = false;
    current.forEach(([id, label])=>{
      if (!ADMIN_LEADER_BY_ID.has(id)){
        ADMIN_LEADER_OF_SELECTED.delete(id);
        changed = true;
      }else{
        const canonical = ADMIN_LEADER_BY_ID.get(id);
        if (canonical && canonical !== label){
          ADMIN_LEADER_OF_SELECTED.set(id, canonical);
          changed = true;
        }
      }
    });
    if (changed) renderLeaderOfTags();
  }catch(err){
    console.error("admin leader options error:", err);
    ADMIN_LEADER_LOADED = false;
  }
}

function setupAdminForm(){
  const form = document.getElementById("adminCreateForm");
  if (!form || form.dataset.bound) return;
  form.addEventListener("submit", onAdminCreateSubmit);
  form.dataset.bound = "1";
  wireAdminLeaderInput();
  renderLeaderOfTags();
  ensureAdminLeaderOptions();
}

function setAdminStatus(text, ok=true){
  const toast = document.getElementById("adminStatus");
  if (!toast) return;
  toast.textContent = text;
  toast.style.color = ok ? "#0f766e" : "#b91c1c";
  if (ADMIN_STATUS_TIMER){
    clearTimeout(ADMIN_STATUS_TIMER);
  }
  if (text){
    ADMIN_STATUS_TIMER = setTimeout(()=> {
      toast.textContent = "";
    }, 4500);
  }
}

async function onAdminCreateSubmit(ev){
  ev.preventDefault();
  const form = ev.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  const fullName = (document.getElementById("adminFullName")?.value || "").trim();
  const email = (document.getElementById("adminEmail")?.value || "").trim().toLowerCase();
  const role = (document.getElementById("adminRole")?.value || "").trim();
  const active = document.getElementById("adminActive")?.checked ?? true;
  const isRecruiter = document.getElementById("adminIsRecruiter")?.checked ?? false;
  const isSalesLead = document.getElementById("adminIsSalesLead")?.checked ?? false;
  const sendInviteInput = document.getElementById("adminSendInvite");
  const shouldInvite = active ? (sendInviteInput?.checked ?? true) : false;
  const leaderInput = document.getElementById("adminLeaderInput");
  const leaderIdInput = document.getElementById("adminLeaderUserId");
  const typedLeader = (leaderInput?.value || "").trim();
  const leaderId = Number(leaderIdInput?.value) || null;
  const leaderOfIds = Array.from(ADMIN_LEADER_OF_SELECTED.keys());
  const newColor = normalizeTeamColor(document.getElementById("adminColor")?.value);

  if (!fullName){
    setAdminStatus("Enter the person's full name.", false);
    return;
  }
  if (!email || !EMAIL_RE.test(email)){
    setAdminStatus("Enter a valid email address.", false);
    return;
  }
  if (typedLeader && !leaderId){
    setAdminStatus("Please pick a leader from the suggestions.", false);
    leaderInput?.focus();
    return;
  }

  const roleTags = [];
  if (isRecruiter) roleTags.push("recruiter");
  if (isSalesLead) roleTags.push("sales_lead");

  const payload = {
    full_name: fullName,
    email,
    role: role || undefined,
    is_active: Boolean(active),
    send_invite: Boolean(shouldInvite),
    leader_user_id: leaderId || undefined,
    leader_of_user_ids: leaderOfIds.length ? leaderOfIds : undefined,
    roles: roleTags.length ? roleTags : undefined,
    is_recruiter: isRecruiter,
    is_sales_lead: isSalesLead,
    color: newColor || undefined
  };

  if (submitBtn) submitBtn.disabled = true;
  setAdminStatus("Creating user…", true);

  try{
    const res = await api(`/admin/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(()=>null);
    if (!res.ok || !data?.ok){
      const msg = data?.error || data?.message || "Could not create user.";
      throw new Error(msg);
    }
    form.reset();
    document.getElementById("adminActive").checked = true;
    document.getElementById("adminSendInvite").checked = true;
    document.getElementById("adminIsRecruiter").checked = false;
    document.getElementById("adminIsSalesLead").checked = false;
    setAdminCreateColor("");
    if (leaderIdInput) leaderIdInput.value = "";
    if (leaderInput) leaderInput.value = "";
    syncAdminLeaderSelection();
    clearLeaderOfSelection();
    setAdminStatus(data.message || "User created.", true);
    await ensureAdminLeaderOptions(true);
    await loadAdminUsersList();
  }catch(err){
    console.error("admin create error:", err);
    setAdminStatus(err?.message || "Could not create user.", false);
  }finally{
    if (submitBtn) submitBtn.disabled = false;
  }
}

function setAdminDeleteStatus(text, ok=true){
  const toast = document.getElementById("adminDeleteStatus");
  if (!toast) return;
  toast.textContent = text;
  toast.style.color = ok ? "#0f766e" : "#b91c1c";
  if (ADMIN_DELETE_STATUS_TIMER){
    clearTimeout(ADMIN_DELETE_STATUS_TIMER);
  }
  if (text){
    ADMIN_DELETE_STATUS_TIMER = setTimeout(()=> {
      toast.textContent = "";
    }, 4500);
  }
}

function openAdminDeleteModal(user){
  const modal = document.getElementById("adminDeleteModal");
  if (!modal) return;
  ADMIN_DELETE_TARGET = user;
  const name = (user?.user_name || "this user").trim() || "this user";
  const email = (user?.email_vintti || "").trim();
  const nameEl = document.getElementById("adminDeleteName");
  const emailEl = document.getElementById("adminDeleteEmail");
  if (nameEl) nameEl.textContent = name;
  if (emailEl) emailEl.textContent = email ? email : "";
  setAdminDeleteStatus("");
  modal.classList.add("active");
  modal.setAttribute("open", "");
}

function renderAdminUsers(users){
  const host = document.getElementById("adminUsersList");
  if (!host) return;
  host.innerHTML = "";
  if (!Array.isArray(users) || users.length === 0){
    host.innerHTML = `<div class="admin-users-empty">No users found.</div>`;
    return;
  }
  const sorted = [...users].sort((a, b)=>{
    const aKey = (a?.user_name || a?.email_vintti || "").toLowerCase();
    const bKey = (b?.user_name || b?.email_vintti || "").toLowerCase();
    if (aKey < bKey) return -1;
    if (aKey > bKey) return 1;
    return (Number(a?.user_id) || 0) - (Number(b?.user_id) || 0);
  });
  const frag = document.createDocumentFragment();
  sorted.forEach((user)=>{
    const row = document.createElement("div");
    row.className = "admin-user-row";

    const rowColor = normalizeTeamColor(user?.color);
    applyTeamColor(row, rowColor);

    const meta = document.createElement("div");
    meta.className = "admin-user-meta";
    const name = document.createElement("div");
    name.className = "admin-user-name";
    name.textContent = (user?.user_name || "Unnamed user").trim() || "Unnamed user";
    if (rowColor){
      const dot = document.createElement("span");
      dot.className = "team-dot";
      dot.setAttribute("data-team-color", rowColor);
      dot.title = teamColorLabel(rowColor);
      name.prepend(dot);
    }
    const details = document.createElement("div");
    details.className = "admin-user-details";
    const email = (user?.email_vintti || "").trim();
    const detailsText = document.createElement("span");
    detailsText.textContent = email ? `${email} · ID ${user?.user_id || "—"}` : `ID ${user?.user_id || "—"}`;
    details.appendChild(detailsText);
    if (user?.role){
      const role = document.createElement("span");
      role.className = "admin-user-role";
      role.textContent = String(user.role);
      details.appendChild(role);
    }
    meta.append(name, details);

    const isInactive = user?.is_active === false;
    if (isInactive){
      const badge = document.createElement("span");
      badge.className = "admin-user-inactive-badge";
      badge.textContent = "Inactive";
      details.appendChild(badge);
    }

    const actions = document.createElement("div");
    actions.className = "admin-user-actions";

    // Color de equipo: se puede asignar al crear al usuario o —lo habitual—
    // días después, cuando el equipo ya está definido.
    if (canAssignTeamColor()) actions.appendChild(buildAdminColorPicker(user, rowColor));

    // Invitación pendiente: nunca seteó password. El link dura 48h y no hay forma
    // de reenviarlo creando el usuario de nuevo (da 409 por email duplicado).
    const invite = ADMIN_INVITE_STATUS.get(Number(user?.user_id));
    if (invite && !isInactive){
      const badge = document.createElement("span");
      badge.className = "admin-user-pending-badge";
      badge.textContent = invite.invite_valid ? "Invite pending" : "Invite expired";
      if (!invite.invite_valid) badge.classList.add("is-expired");
      details.appendChild(badge);

      const resend = document.createElement("button");
      resend.type = "button";
      resend.className = "btn ghost";
      resend.textContent = "Resend invite";
      resend.title = invite.invite_valid
        ? "Send a new password setup link (invalidates the current one)."
        : "Their link expired. Send a new password setup link.";
      resend.setAttribute("data-admin-resend", String(user?.user_id || ""));
      resend.setAttribute("data-user-name", String(user?.user_name || ""));
      actions.appendChild(resend);
    }

    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn danger";
    del.textContent = "Deactivate";
    del.setAttribute("data-admin-delete", String(user?.user_id || ""));
    del.setAttribute("data-user-name", String(user?.user_name || ""));
    del.setAttribute("data-user-email", String(user?.email_vintti || ""));
    if (CURRENT_USER_ID && Number(user?.user_id) === Number(CURRENT_USER_ID)){
      del.disabled = true;
      del.title = "You cannot deactivate your own account.";
    } else if (isInactive){
      del.disabled = true;
      del.textContent = "Deactivated";
      del.title = "This user is already inactive.";
    }
    actions.appendChild(del);

    row.append(meta, actions);
    frag.appendChild(row);
  });
  host.appendChild(frag);
}

/** Deja el selector de color del formulario de alta en un valor dado. */
function setAdminCreateColor(value){
  const key = normalizeTeamColor(value);
  const hidden = document.getElementById("adminColor");
  if (hidden) hidden.value = key;
  document.querySelectorAll("#adminColorChoice .admin-color-option").forEach((btn)=>{
    const isActive = normalizeTeamColor(btn.getAttribute("data-color-value")) === key;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  });
}

/** Selector de color de equipo para una fila de "Manage teammates". */
function buildAdminColorPicker(user, activeColor){
  const uid = String(user?.user_id || "");
  const box = document.createElement("div");
  box.className = "admin-user-color";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "Team color");

  TEAM_COLOR_KEYS.forEach((key)=>{
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "admin-color-swatch";
    btn.setAttribute("data-team-color", key);
    btn.setAttribute("data-admin-color", uid);
    btn.setAttribute("data-color-value", key);
    btn.title = TEAM_COLORS[key].label;
    btn.setAttribute("aria-label", TEAM_COLORS[key].label);
    btn.setAttribute("aria-pressed", String(activeColor === key));
    if (activeColor === key) btn.classList.add("is-active");
    box.appendChild(btn);
  });

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "admin-color-swatch is-clear";
  clear.setAttribute("data-admin-color", uid);
  clear.setAttribute("data-color-value", "");
  clear.textContent = "×";
  clear.title = "No color yet";
  clear.setAttribute("aria-label", "No color yet");
  clear.setAttribute("aria-pressed", String(!activeColor));
  if (!activeColor) clear.classList.add("is-active");
  box.appendChild(clear);

  return box;
}

async function onAdminSetColor(btn){
  const userId = Number(btn.getAttribute("data-admin-color"));
  if (!userId || btn.disabled) return;
  const color = normalizeTeamColor(btn.getAttribute("data-color-value"));
  const cached = ADMIN_USERS_CACHE.find((u)=> Number(u?.user_id) === userId);
  if (normalizeTeamColor(cached?.color) === color) return;

  const box = btn.closest(".admin-user-color");
  const swatches = box ? [...box.querySelectorAll(".admin-color-swatch")] : [];
  swatches.forEach((el)=> { el.disabled = true; });

  try{
    const res = await api(`/admin/users/${encodeURIComponent(userId)}/color`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ color: color || null })
    });
    const data = await res.json().catch(()=> null);
    if (!res.ok || !data?.ok){
      throw new Error(data?.error || data?.message || "Could not save that color.");
    }

    const saved = normalizeTeamColor(data.color);
    if (cached) cached.color = saved || null;

    // Repintamos la fila en el lugar, sin recargar toda la lista.
    const row = btn.closest(".admin-user-row");
    applyTeamColor(row, saved);
    const nameEl = row?.querySelector(".admin-user-name");
    if (nameEl){
      nameEl.querySelector(".team-dot")?.remove();
      if (saved){
        const dot = document.createElement("span");
        dot.className = "team-dot";
        dot.setAttribute("data-team-color", saved);
        dot.title = teamColorLabel(saved);
        nameEl.prepend(dot);
      }
    }
    swatches.forEach((el)=>{
      const isActive = normalizeTeamColor(el.getAttribute("data-color-value")) === saved;
      el.classList.toggle("is-active", isActive);
      el.setAttribute("aria-pressed", String(isActive));
    });

    const who = (cached?.user_name || "").trim();
    setAdminUsersStatus(
      saved
        ? `${who || "User"} is now ${TEAM_COLORS[saved].label}.`
        : `${who || "User"} has no team color.`,
      true
    );
  }catch(err){
    console.error("admin set color error:", err);
    setAdminUsersStatus(err?.message || "Could not save that color.", false);
  }finally{
    swatches.forEach((el)=> { el.disabled = false; });
  }
}

async function loadAdminUsersList(){
  const host = document.getElementById("adminUsersList");
  if (host){
    host.innerHTML = `<div class="admin-users-empty">Loading users...</div>`;
  }
  try{
    const [res] = await Promise.all([
      api(`/users`, { method: "GET" }),
      loadAdminInviteStatus()
    ]);
    if (!res.ok) throw new Error("Could not load users.");
    const rows = await res.json();
    ADMIN_USERS_CACHE = Array.isArray(rows) ? rows : [];
    renderAdminUsers(filterAdminUsers(ADMIN_USERS_CACHE));
  }catch(err){
    console.error("admin user list error:", err);
    if (host){
      host.innerHTML = `<div class="admin-users-empty">Could not load users.</div>`;
    }
  }
}

function setAdminUsersStatus(text, ok = true){
  const toast = document.getElementById("adminUsersStatus");
  if (!toast) return;
  toast.textContent = text;
  toast.style.color = ok ? "#0f766e" : "#b91c1c";
  if (ADMIN_USERS_STATUS_TIMER) clearTimeout(ADMIN_USERS_STATUS_TIMER);
  if (text){
    ADMIN_USERS_STATUS_TIMER = setTimeout(()=> { toast.textContent = ""; }, 6000);
  }
}

// Sólo responde a admins; para el resto se ignora y no se muestran botones de invite.
async function loadAdminInviteStatus(){
  try{
    const res = await api(`/admin/users/invite-status`, { method: "GET" });
    if (!res.ok){ ADMIN_INVITE_STATUS = new Map(); return; }
    const data = await res.json().catch(()=> null);
    const rows = Array.isArray(data?.users) ? data.users : [];
    ADMIN_INVITE_STATUS = new Map(rows.map((row)=> [Number(row?.user_id), row]));
  }catch(err){
    console.error("admin invite status error:", err);
    ADMIN_INVITE_STATUS = new Map();
  }
}

async function onAdminResendInvite(btn){
  const userId = Number(btn.getAttribute("data-admin-resend"));
  if (!userId || btn.disabled) return;
  const name = (btn.getAttribute("data-user-name") || "").trim();
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Sending…";
  setAdminUsersStatus("Sending invite…", true);
  try{
    const res = await api(`/admin/users/${encodeURIComponent(userId)}/resend-invite`, { method: "POST" });
    const data = await res.json().catch(()=> null);
    if (!res.ok || !data?.ok){
      throw new Error(data?.error || data?.message || "Could not resend the invite.");
    }
    setAdminUsersStatus(`Invite sent${name ? ` to ${name}` : ""}. The link is valid for 48 hours.`, true);
    await loadAdminUsersList();
  }catch(err){
    console.error("admin resend invite error:", err);
    setAdminUsersStatus(err?.message || "Could not resend the invite.", false);
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function onAdminDeleteConfirm(){
  if (!ADMIN_DELETE_TARGET?.user_id) return;
  const confirmBtn = document.getElementById("adminDeleteConfirm");
  const userId = Number(ADMIN_DELETE_TARGET.user_id);
  if (!userId) return;
  if (confirmBtn) confirmBtn.disabled = true;
  setAdminDeleteStatus("Deactivating user…", true);
  try{
    const res = await api(`/admin/users/${encodeURIComponent(userId)}/deactivate`, { method: "POST" });
    const data = await res.json().catch(()=>null);
    if (!res.ok || !data?.ok){
      const msg = data?.error || data?.message || "Could not deactivate user.";
      throw new Error(msg);
    }
    setAdminDeleteStatus("User deactivated.", true);
    closeModal(document.getElementById("adminDeleteModal"));
    await loadAdminUsersList();
    await ensureAdminLeaderOptions(true);
    if (typeof loadInactiveEmployees === "function") { try { await loadInactiveEmployees(); } catch(_e){} }
    // Desactivar deja un offboarding pendiente, pero initOffboarding() sólo
    // corre al cargar la página: sin esto la tarjeta y el botón de Offboarding
    // siguen ocultos y el formulario ni siquiera existe en el DOM, así que
    // quien desactiva no ve nada hasta recargar. Además, si es el hiring
    // manager (el único que puede enviarlo), le abrimos el formulario ya.
    try { await initOffboarding(); } catch(_e){ console.error("initOffboarding", _e); }
    try {
      const rec = await offbFetch(`/offboarding/${encodeURIComponent(userId)}`);
      if (offbCanSubmit(rec)) await openOffboardingForm(userId);
    } catch(_e){ /* sin permiso o sin registro: la tarjeta ya quedó visible */ }
  }catch(err){
    console.error("admin deactivate error:", err);
    setAdminDeleteStatus(err?.message || "Could not deactivate user.", false);
  }finally{
    if (confirmBtn) confirmBtn.disabled = false;
  }
}

function setupAdminDeleteControls(){
  const confirmBtn = document.getElementById("adminDeleteConfirm");
  if (confirmBtn && !confirmBtn.dataset.bound){
    confirmBtn.addEventListener("click", onAdminDeleteConfirm);
    confirmBtn.dataset.bound = "1";
  }
}

// --- API helper (SIN headers custom; añade ?user_id= si existe) ---
async function api(path, opts={}){
  const url = new URL(API_BASE + path);
  const uid = Number(localStorage.getItem('user_id')) || getUidFromQuery();

  if (uid && !url.searchParams.has('user_id')) {
    url.searchParams.set('user_id', String(uid));
  }

  return fetch(url.toString(), {
    credentials: 'include',
    ...opts,
    headers: {
      ...(opts.headers || {}) // NO agregamos X-User-Id
    }
  });
}

function setAvatar({ user_name, avatar_url, initials, email_vintti, user_id }){
  const img = $("#avatarImg");
  const ini = $("#avatarInitials");
  const avatarWrap = $("#avatar");
  if (!img || !ini) return;

  avatarWrap?.classList.toggle("has-birthday-hat", isBirthdayToday(PROFILE_CACHE?.fecha_nacimiento));

  const resolved = resolveInitials(user_name, initials);
  const showInitials = ()=>{
    img.style.display = "none";
    img.removeAttribute("src");
    ini.style.display = "grid";
    ini.textContent = resolved;
  };

  ini.textContent = resolved;

  const finalSrc = resolveProfileAvatarSource({ avatar_url, email_vintti, user_id });
  const trimmed = typeof finalSrc === "string" ? finalSrc.trim() : "";
  if (trimmed){
    img.alt = user_name || "User avatar";
    img.loading = "lazy";
    img.decoding = "async";
    img.style.display = "block";
    ini.style.display = "none";
    img.onload = ()=>{
      img.style.display = "block";
      ini.style.display = "none";
    };
    img.onerror = showInitials;
    if (img.src !== trimmed){
      img.src = trimmed;
    } else if (img.complete && img.naturalWidth === 0){
      showInitials();
    }
  }else{
    showInitials();
  }
}

function ensureAvatarField(){
  let input = document.getElementById("avatar_url");
  if (input) return input;
  const form = document.getElementById("profileForm");
  const grid = form?.querySelector(".grid");
  if (!grid) return null;
  const wrapper = document.createElement("label");
  wrapper.className = "field field--full avatar-field";
  wrapper.innerHTML = `
    <span class="label">Profile Photo</span>
    <div class="avatar-editor">
      <div class="avatar-editor__preview" id="avatarEditorPreview" aria-hidden="true">
        <img id="avatarEditorPreviewImg" alt="Profile photo preview" />
        <span id="avatarEditorPreviewInitials"></span>
      </div>
      <div class="avatar-editor__controls">
        <input name="avatar_url" id="avatar_url" type="hidden" />
        <input id="avatar_file" type="file" accept="image/png,image/jpeg,image/webp" hidden />
        <div class="avatar-editor__actions">
          <button type="button" class="btn" id="avatarUploadBtn">Upload photo</button>
          <button type="button" class="btn" id="avatarRemoveBtn">Remove</button>
        </div>
        <p class="avatar-editor__hint">Upload PNG, JPG or WEBP. You can crop it before saving.</p>
        <p class="avatar-editor__status" id="avatarEditorStatus">No custom photo selected.</p>
      </div>
    </div>
  `;
  grid.appendChild(wrapper);
  input = wrapper.querySelector("#avatar_url");
  bindAvatarFieldControls();
  syncAvatarEditorPreview(input.value || "");
  return input;
}

const AVATAR_EDITOR_ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const AVATAR_EDITOR_MAX_BYTES = 5 * 1024 * 1024;
const AVATAR_CROP_OUTPUT_SIZE = 512;
const AVATAR_CROP_VIEWPORT_SIZE = 320;

const AVATAR_CROP_STATE = {
  image: null,
  sourceUrl: "",
  scale: 1,
  minScale: 1,
  maxScale: 3,
  offsetX: 0,
  offsetY: 0,
  dragging: false,
  dragStartX: 0,
  dragStartY: 0,
  dragOriginX: 0,
  dragOriginY: 0,
  uploadPending: false,
};

function avatarEditorInitials(){
  const currentName = document.getElementById("user_name")?.value?.trim();
  return resolveInitials(currentName || PROFILE_CACHE?.user_name || "");
}

function avatarEditorPreviewNodes(){
  return {
    img: document.getElementById("avatarEditorPreviewImg"),
    initials: document.getElementById("avatarEditorPreviewInitials"),
    status: document.getElementById("avatarEditorStatus"),
    hiddenInput: document.getElementById("avatar_url"),
    removeBtn: document.getElementById("avatarRemoveBtn"),
  };
}

function syncAvatarEditorPreview(url, statusText){
  const { img, initials, status, removeBtn } = avatarEditorPreviewNodes();
  if (!img || !initials || !status) return;

  const trimmed = typeof url === "string" ? url.trim() : "";
  const nextInitials = avatarEditorInitials() || "VH";
  initials.textContent = nextInitials;

  const showFallback = ()=>{
    img.removeAttribute("src");
    img.style.display = "none";
    initials.style.display = "grid";
  };

  if (trimmed){
    img.onload = ()=>{
      img.style.display = "block";
      initials.style.display = "none";
    };
    img.onerror = showFallback;
    if (img.src !== trimmed){
      img.src = trimmed;
    } else if (img.complete && img.naturalWidth > 0){
      img.style.display = "block";
      initials.style.display = "none";
    }
    status.textContent = statusText || "Custom photo ready to save.";
    removeBtn?.removeAttribute("disabled");
  } else {
    showFallback();
    status.textContent = statusText || "No custom photo selected.";
    removeBtn?.setAttribute("disabled", "disabled");
  }
}

function setAvatarFieldValue(url, statusText){
  const hiddenInput = ensureAvatarField();
  if (!hiddenInput) return;
  hiddenInput.value = typeof url === "string" ? url.trim() : "";
  syncAvatarEditorPreview(hiddenInput.value, statusText);
}

function clearAvatarFileInput(){
  const fileInput = document.getElementById("avatar_file");
  if (fileInput) fileInput.value = "";
}

function ensureAvatarCropModal(){
  let modal = document.getElementById("avatarCropModal");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "avatarCropModal";
  modal.className = "modal";
  modal.setAttribute("aria-hidden", "true");
  modal.innerHTML = `
    <div class="modal__backdrop" data-avatar-crop-close></div>
    <div class="modal__dialog avatar-crop-modal" role="dialog" aria-modal="true" aria-labelledby="avatarCropTitle">
      <header class="modal__head">
        <h3 id="avatarCropTitle">Crop profile photo</h3>
        <button class="modal__close" type="button" title="Close" data-avatar-crop-close>×</button>
      </header>
      <div class="avatar-cropper">
        <p class="avatar-cropper__copy">Center your photo inside the circle. Drag to reposition and use zoom if needed.</p>
        <div class="avatar-cropper__stage" id="avatarCropStage">
          <div class="avatar-cropper__viewport" id="avatarCropViewport">
            <img id="avatarCropImage" class="avatar-cropper__image" alt="Avatar crop preview" />
          </div>
        </div>
        <label class="avatar-cropper__zoom" for="avatarCropZoom">
          <span>Zoom</span>
          <input id="avatarCropZoom" type="range" min="1" max="3" step="0.01" value="1" />
        </label>
      </div>
      <div class="avatar-cropper__actions">
        <button type="button" class="btn" data-avatar-crop-close>Cancel</button>
        <button type="button" class="btn primary" id="avatarCropApplyBtn">Use this photo</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  modal.querySelectorAll("[data-avatar-crop-close]").forEach((node)=>{
    node.addEventListener("click", closeAvatarCropModal);
  });
  document.getElementById("avatarCropZoom")?.addEventListener("input", onAvatarCropZoomChange);
  document.getElementById("avatarCropApplyBtn")?.addEventListener("click", onAvatarCropApply);

  const viewport = document.getElementById("avatarCropViewport");
  viewport?.addEventListener("pointerdown", onAvatarCropPointerDown);
  window.addEventListener("pointermove", onAvatarCropPointerMove);
  window.addEventListener("pointerup", onAvatarCropPointerUp);

  return modal;
}

function openAvatarCropModal(){
  const modal = ensureAvatarCropModal();
  modal?.classList.add("active");
  modal?.setAttribute("open", "");
  syncModalBodyLock();
}

function closeAvatarCropModal(){
  const modal = document.getElementById("avatarCropModal");
  modal?.classList.remove("active");
  modal?.removeAttribute("open");
  syncModalBodyLock();
  AVATAR_CROP_STATE.dragging = false;
  clearAvatarFileInput();
}

function avatarCropImageNode(){
  return document.getElementById("avatarCropImage");
}

function avatarCropZoomNode(){
  return document.getElementById("avatarCropZoom");
}

function clampAvatarCropOffsets(){
  const img = AVATAR_CROP_STATE.image;
  if (!img) return;
  const halfW = (img.naturalWidth * AVATAR_CROP_STATE.scale) / 2;
  const halfH = (img.naturalHeight * AVATAR_CROP_STATE.scale) / 2;
  const limitX = Math.max(0, halfW - (AVATAR_CROP_VIEWPORT_SIZE / 2));
  const limitY = Math.max(0, halfH - (AVATAR_CROP_VIEWPORT_SIZE / 2));
  AVATAR_CROP_STATE.offsetX = Math.min(limitX, Math.max(-limitX, AVATAR_CROP_STATE.offsetX));
  AVATAR_CROP_STATE.offsetY = Math.min(limitY, Math.max(-limitY, AVATAR_CROP_STATE.offsetY));
}

function syncAvatarCropImage(){
  const imgNode = avatarCropImageNode();
  if (!imgNode || !AVATAR_CROP_STATE.image) return;
  clampAvatarCropOffsets();
  imgNode.style.transform = `translate(-50%, -50%) translate(${AVATAR_CROP_STATE.offsetX}px, ${AVATAR_CROP_STATE.offsetY}px) scale(${AVATAR_CROP_STATE.scale})`;
}

function resetAvatarCropState(img){
  const coverScale = Math.max(
    AVATAR_CROP_VIEWPORT_SIZE / img.naturalWidth,
    AVATAR_CROP_VIEWPORT_SIZE / img.naturalHeight
  );
  AVATAR_CROP_STATE.image = img;
  AVATAR_CROP_STATE.scale = coverScale;
  AVATAR_CROP_STATE.minScale = coverScale;
  AVATAR_CROP_STATE.maxScale = Math.max(coverScale * 4, coverScale + 1);
  AVATAR_CROP_STATE.offsetX = 0;
  AVATAR_CROP_STATE.offsetY = 0;

  const zoom = avatarCropZoomNode();
  if (zoom){
    zoom.min = String(AVATAR_CROP_STATE.minScale);
    zoom.max = String(AVATAR_CROP_STATE.maxScale);
    zoom.value = String(coverScale);
  }

  syncAvatarCropImage();
}

function loadAvatarCropSource(sourceUrl){
  ensureAvatarCropModal();
  const imgNode = avatarCropImageNode();
  if (!imgNode) return;
  AVATAR_CROP_STATE.sourceUrl = sourceUrl;
  imgNode.onload = ()=>{
    resetAvatarCropState(imgNode);
    openAvatarCropModal();
  };
  imgNode.src = sourceUrl;
}

function onAvatarCropZoomChange(event){
  const nextScale = Number(event.target.value);
  if (!Number.isFinite(nextScale)) return;
  AVATAR_CROP_STATE.scale = Math.max(
    AVATAR_CROP_STATE.minScale,
    Math.min(AVATAR_CROP_STATE.maxScale, nextScale)
  );
  syncAvatarCropImage();
}

function onAvatarCropPointerDown(event){
  if (!AVATAR_CROP_STATE.image) return;
  event.preventDefault();
  AVATAR_CROP_STATE.dragging = true;
  AVATAR_CROP_STATE.dragStartX = event.clientX;
  AVATAR_CROP_STATE.dragStartY = event.clientY;
  AVATAR_CROP_STATE.dragOriginX = AVATAR_CROP_STATE.offsetX;
  AVATAR_CROP_STATE.dragOriginY = AVATAR_CROP_STATE.offsetY;
}

function onAvatarCropPointerMove(event){
  if (!AVATAR_CROP_STATE.dragging) return;
  event.preventDefault();
  AVATAR_CROP_STATE.offsetX = AVATAR_CROP_STATE.dragOriginX + (event.clientX - AVATAR_CROP_STATE.dragStartX);
  AVATAR_CROP_STATE.offsetY = AVATAR_CROP_STATE.dragOriginY + (event.clientY - AVATAR_CROP_STATE.dragStartY);
  syncAvatarCropImage();
}

function onAvatarCropPointerUp(){
  AVATAR_CROP_STATE.dragging = false;
}

function renderCroppedAvatarBlob(){
  if (!AVATAR_CROP_STATE.image) return Promise.reject(new Error("No image to crop"));

  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_CROP_OUTPUT_SIZE;
  canvas.height = AVATAR_CROP_OUTPUT_SIZE;

  const ctx = canvas.getContext("2d");
  const ratio = AVATAR_CROP_OUTPUT_SIZE / AVATAR_CROP_VIEWPORT_SIZE;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2 + AVATAR_CROP_STATE.offsetX * ratio, canvas.height / 2 + AVATAR_CROP_STATE.offsetY * ratio);
  ctx.scale(AVATAR_CROP_STATE.scale * ratio, AVATAR_CROP_STATE.scale * ratio);
  ctx.drawImage(
    AVATAR_CROP_STATE.image,
    -AVATAR_CROP_STATE.image.naturalWidth / 2,
    -AVATAR_CROP_STATE.image.naturalHeight / 2
  );

  return new Promise((resolve, reject)=>{
    canvas.toBlob((blob)=>{
      if (blob) resolve(blob);
      else reject(new Error("Could not prepare image"));
    }, "image/png", 0.95);
  });
}

async function uploadCroppedAvatar(blob){
  const formData = new FormData();
  formData.append("file", new File([blob], `avatar-${CURRENT_USER_ID || "user"}.png`, { type: "image/png" }));

  const uploadUrl = CURRENT_USER_ID
    ? `${API_BASE}/profile/avatar_upload?user_id=${encodeURIComponent(CURRENT_USER_ID)}`
    : `${API_BASE}/profile/avatar_upload`;
  const response = await fetch(uploadUrl, {
    method: "POST",
    credentials: "include",
    body: formData,
  });
  if (!response.ok){
    const raw = await response.text();
    let message = raw || "Could not upload image";
    try { message = JSON.parse(raw)?.error || message; } catch {}
    throw new Error(message);
  }
  const data = await response.json();
  return data.url || "";
}

async function onAvatarCropApply(){
  if (AVATAR_CROP_STATE.uploadPending) return;
  const applyBtn = document.getElementById("avatarCropApplyBtn");
  try{
    AVATAR_CROP_STATE.uploadPending = true;
    if (applyBtn) applyBtn.disabled = true;
    const blob = await renderCroppedAvatarBlob();
    const uploadedUrl = await uploadCroppedAvatar(blob);
    setAvatarFieldValue(uploadedUrl, "Photo uploaded. Save changes to apply it to your profile.");
    closeAvatarCropModal();
  }catch(err){
    console.error(err);
    const toast = document.getElementById("profileToast");
    if (toast) showToast(toast, err.message || "Could not upload photo.", false);
  }finally{
    AVATAR_CROP_STATE.uploadPending = false;
    if (applyBtn) applyBtn.disabled = false;
  }
}

function onAvatarFileSelected(event){
  const file = event.target.files?.[0];
  if (!file) return;

  if (!AVATAR_EDITOR_ALLOWED_TYPES.has(file.type)){
    const toast = document.getElementById("profileToast");
    if (toast) showToast(toast, "Please choose a PNG, JPG or WEBP image.", false);
    clearAvatarFileInput();
    return;
  }
  if (file.size > AVATAR_EDITOR_MAX_BYTES){
    const toast = document.getElementById("profileToast");
    if (toast) showToast(toast, "The image is too large. Max size is 5 MB.", false);
    clearAvatarFileInput();
    return;
  }

  const reader = new FileReader();
  reader.onload = ()=>{
    if (typeof reader.result === "string") loadAvatarCropSource(reader.result);
  };
  reader.readAsDataURL(file);
}

function bindAvatarFieldControls(){
  const uploadBtn = document.getElementById("avatarUploadBtn");
  const removeBtn = document.getElementById("avatarRemoveBtn");
  const fileInput = document.getElementById("avatar_file");
  const nameInput = document.getElementById("user_name");

  if (uploadBtn && uploadBtn.dataset.bound !== "1"){
    uploadBtn.addEventListener("click", ()=> fileInput?.click());
    uploadBtn.dataset.bound = "1";
  }
  if (removeBtn && removeBtn.dataset.bound !== "1"){
    removeBtn.addEventListener("click", ()=>{
      setAvatarFieldValue("", "Photo removed. Save changes if you want to keep this.");
      clearAvatarFileInput();
    });
    removeBtn.dataset.bound = "1";
  }
  if (fileInput && fileInput.dataset.bound !== "1"){
    fileInput.addEventListener("change", onAvatarFileSelected);
    fileInput.dataset.bound = "1";
  }
  if (nameInput && nameInput.dataset.avatarBound !== "1"){
    nameInput.addEventListener("input", ()=>{
      const avatarUrl = document.getElementById("avatar_url")?.value || "";
      syncAvatarEditorPreview(avatarUrl);
    });
    nameInput.dataset.avatarBound = "1";
  }
}

// Format helpers for date inputs (YYYY-MM-DD)
function toInputDate(v){
  if (!v) return "";
  if (_ISO_ONLY.test(v)) return v; // ya está bien
  const d = parseISODateLocal(v);
  if (!d) return "";
  return toLocalISO(d);
}

// ===== Tabs (re-usable) =====
function wireTabs(){
  const syncMobileTimeoffButton = ensureMobileTimeoffButton();
  $all(".tab").forEach(btn=>{
    btn.onclick = () => {
      $all(".tab").forEach(b=> b.classList.remove("active"));
      btn.classList.add("active");
      const tab = btn.dataset.tab;
      $all(".panel").forEach(p=>{
        const isActive = p.id === `panel-${tab}`;
        p.toggleAttribute("hidden", !isActive);
        p.classList.toggle("active", isActive);
      });
      syncMobileTimeoffButton?.();
    };
  });
  syncMobileTimeoffButton?.();
}
wireTabs();

// ===== user_id helpers =====
function getUidFromQuery() {
  try {
    const q = new URLSearchParams(location.search).get('user_id');
    return q && /^\d+$/.test(q) ? Number(q) : null;
  } catch { return null; }
}

async function ensureUserIdInURL() {
  let uid = getUidFromQuery();
  if (!uid) uid = Number(localStorage.getItem('user_id')) || null;
  if (!uid && typeof window.getCurrentUserId === 'function') {
    try { uid = await window.getCurrentUserId(); } catch { uid = null; }
  }
  if (!uid) {
    console.warn("No user_id available (no URL, no cache, no resolver)");
    console.info("Hint: inicia sesión para poblar user_email y poder resolver user_id.");
    return null;
  }
  localStorage.setItem('user_id', String(uid));

  const url = new URL(location.href);
  if (url.searchParams.get('user_id') !== String(uid)) {
    url.searchParams.set('user_id', String(uid));
    history.replaceState(null, '', url.toString());
  }
  console.debug('[profile] using user_id =', uid);
  return uid;
}

// ===== Profile Load/Save =====
let CURRENT_USER_ID = null;

async function loadMe(uid){
  if (!uid) throw new Error("Missing uid for /profile/me");

  // GET sin header custom; api() añade ?user_id=
  const r = await api(`/profile/me`, { method: 'GET' });
  if (!r.ok) throw new Error("Failed to load profile");

  const me = await r.json();
  CURRENT_USER_ID = me.user_id ?? uid;

  $("#user_name").value = me.user_name || "";
  $("#email_vintti").value = me.email_vintti || "";
  $("#role").value = me.role || "";
  $("#emergency_contact").value = me.emergency_contact || "";
  $("#ingreso_vintti_date").value = toInputDate(me.ingreso_vintti_date);
  $("#fecha_nacimiento").value = toInputDate(me.fecha_nacimiento);

  setAvatar({
    user_name: me.user_name,
    avatar_url: me.avatar_url,
    initials: me.initials,
    email_vintti: me.email_vintti,
    user_id: me.user_id
  });
}

// ——— Time Off: listar ———
function fmtDateNice(s){
  if (!s) return "";
  const d = parseISODateLocal(s);
  if (!d) return String(s);
  return d.toLocaleDateString(undefined, { weekday:"short", month:"short", day:"2-digit", year:"numeric" });
}
function diffDaysInclusive(a, b){
  const da = parseISODateLocal(a), db = parseISODateLocal(b);
  if (!da || !db) return 0;
  return Math.max(0, Math.round((db - da)/86400000)) + 1;
}

function requestDaysValue(req){
  const kind = String(req?.kind || "").toLowerCase();
  const base = (kind === "vacation")
    ? businessDaysBetweenISO(req?.start_date, req?.end_date)
    : diffDaysInclusive(req?.start_date, req?.end_date);
  if (kind === "vacation" && req?.is_half_day && base >= 1) return 0.5;
  return base;
}

function formatDayNumber(n){
  const v = Number(n);
  if (!Number.isFinite(v)) return "0";
  return Number.isInteger(v) ? String(v) : String(v);
}

function formatDaysLabel(n){
  const v = Number(n);
  const safe = Number.isFinite(v) ? v : 0;
  return `${formatDayNumber(safe)} day${safe === 1 ? "" : "s"}`;
}

function availableDaysForRequestKind(kind){
  const key = String(kind || "").toLowerCase();
  if (key === "vintti_day") return LAST_BALANCES?.vd_available;
  if (key === "holiday") return LAST_BALANCES?.hol_available;
  if (key === "vacation") return LAST_BALANCES?.vac_available;
  return null;
}

function syncTimeoffLimitState(){
  const form = document.getElementById("timeoffForm");
  const kindEl = document.getElementById("kind");
  const startEl = document.getElementById("start_date");
  const endEl = document.getElementById("end_date");
  const durEl = document.getElementById("vacation_duration");
  const banner = document.getElementById("timeoffLimitBanner");
  const submitBtn = document.getElementById("timeoffSubmitBtn") || form?.querySelector('button[type="submit"]');
  if (!form || !kindEl || !startEl || !endEl || !banner || !submitBtn) return;

  const kind = kindEl.value;
  const shouldLimit = kind === "vintti_day" || kind === "holiday";
  const start = startEl.value;
  const isHalfDay = kind === "vacation" && durEl?.value === "half_day";
  const end = isHalfDay ? start : endEl.value;
  const available = Number(availableDaysForRequestKind(kind));
  const requested = requestDaysValue({ kind, start_date: start, end_date: end, is_half_day: isHalfDay });
  const isBlocked = shouldLimit && Number.isFinite(available) && (available <= 0 || requested > available);

  submitBtn.disabled = isBlocked;
  submitBtn.hidden = isBlocked;
  submitBtn.setAttribute("aria-disabled", isBlocked ? "true" : "false");
  banner.hidden = !isBlocked;
  form.classList.toggle("is-timeoff-blocked", isBlocked);
  if (isBlocked){
    const label = kind === "vintti_day" ? "Vintti Days" : "Public Holidays";
    banner.innerHTML = `<strong>No ${label} available.</strong> You have ${formatDaysLabel(Math.max(0, available))} left. Sending is blocked for this request.`;
  } else {
    submitBtn.removeAttribute("hidden");
    banner.textContent = "";
  }
}

function syncVacationDurationUI(){
  const kindEl = document.getElementById("kind");
  const durWrap = document.getElementById("vacationDurationField");
  const durEl = document.getElementById("vacation_duration");
  const startEl = document.getElementById("start_date");
  const endEl = document.getElementById("end_date");
  if (!kindEl || !durWrap || !durEl || !startEl || !endEl) return;

  const isVacation = kindEl.value === "vacation";
  durWrap.hidden = !isVacation;
  durWrap.style.display = isVacation ? "" : "none";

  const isHalf = isVacation && durEl.value === "half_day";
  endEl.disabled = isHalf;
  if (isHalf && startEl.value) endEl.value = startEl.value;
  syncTimeoffLimitState();
}

function setupTimeoffFormBehavior(){
  const kindEl = document.getElementById("kind");
  const durEl = document.getElementById("vacation_duration");
  const startEl = document.getElementById("start_date");
  const endEl = document.getElementById("end_date");
  if (!kindEl || !durEl || !startEl || !endEl) return;
  if (kindEl.dataset.timeoffBehaviorBound === "1") return;

  kindEl.addEventListener("change", ()=>{
    if (kindEl.value !== "vacation") durEl.value = "full_day";
    syncVacationDurationUI();
  });
  durEl.addEventListener("change", syncVacationDurationUI);
  startEl.addEventListener("change", syncVacationDurationUI);
  endEl.addEventListener("change", syncTimeoffLimitState);

  kindEl.dataset.timeoffBehaviorBound = "1";
  syncVacationDurationUI();
}

async function loadMyRequests(uid){
  const host = document.getElementById("requestsTable");
  if (!host) return;

  // skeleton while loading
  host.innerHTML = `
    <div class="skeleton-row"></div>
    <div class="skeleton-row"></div>
    <div class="skeleton-row"></div>
  `;

  const kindClass = (k) => ({ vacation:"badge--vac", holiday:"badge--hol", vintti_day:"badge--vd" }[k] || "");
  const kindLabel = (k) => String(k || "").replace("_"," ");

  try{
    const r = await api(`/time_off_requests`, { method: 'GET' });
    if (!r.ok) throw new Error(await r.text());
    const arr = await r.json();
    MY_REQUESTS = arr || [];
    // 🔸 5 columnas: Type | Request Date | Return Date | Days | Status
const header = `
  <div class="th icon icon--type">Type</div>
  <div class="th icon icon--request">Request Date</div>
  <div class="th icon icon--return">Return Date</div>
  <div class="th icon icon--days">Days</div>
  <div class="th icon icon--status">Status</div>
  <div class="th icon icon--action">Action</div>
`;


    if (!arr.length){
      host.innerHTML = header + `
        <div class="cell plain" style="grid-column:1/-1; justify-content:center">No requests yet.</div>
      `;
      return;
    }

host.innerHTML = header + arr.map(x=>{
  const start = fmtDateNice(x.start_date);
  const end   = fmtDateNice(x.end_date);

  const days = requestDaysValue(x);

  const statusCls = String(x.status || '').toLowerCase(); // approved | rejected | pending
  const rowCls = statusCls ? `row--${statusCls}` : '';

  const canDelete = statusCls === "pending"; // 👈 solo pending
  const actionCell = canDelete
    ? `<button class="btn-delete" type="button" data-delete-req="${x.id}" aria-label="Delete request" title="Delete">🗑️</button>`
    : `<span class="muted">—</span>`;

  return `
    <div class="row ${rowCls}" data-req-id="${x.id}">
      <div class="cell">
        <span class="badge-soft ${kindClass(x.kind)}">${kindLabel(x.kind)}</span>
      </div>
      <div class="cell"><time datetime="${x.start_date}">${start}</time></div>
      <div class="cell"><time datetime="${x.end_date}">${end}</time></div>
      <div class="cell t-right"><b class="days">${formatDaysLabel(days)}</b></div>
      <div class="cell t-center"><span class="status ${statusCls}">${x.status}</span></div>
      <div class="cell t-center">${actionCell}</div>
    </div>
  `;
}).join("");

  }catch(err){
    console.error(err);
    host.innerHTML = `
      <div class="th">Type</div>
      <div class="th">Request Date</div>
      <div class="th">Return Date</div>
      <div class="th t-right">Days</div>
      <div class="th t-right">Status</div>
      <div class="cell plain" style="grid-column:1/-1; justify-content:center">Could not load requests.</div>
    `;
  }
}

// ——— Time Off Balances (read-only) ———
function _toNum(v){ const n = Number(v); return Number.isFinite(n) ? n : 0; }
function _fmtDays(n){ const v = Math.max(0, n); return `${v} day${v===1?'':'s'}`; }

 // ——— Time Off Balances (read-only) ———
function _toNum(v){ const n = Number(v); return Number.isFinite(n) ? n : 0; }
function _fmtDays(n){ const v = Math.max(0, n); return `${v} day${v===1?'':'s'}`; }

// ——— Time Off Balances (read-only) ———
function _toNum(v){ const n = Number(v); return Number.isFinite(n) ? n : 0; }

function renderBalances({
  ingreso_vintti_date = PROFILE_CACHE?.ingreso_vintti_date,
  // VACATION
  vacaciones_acumuladas = 0,
  vacaciones_habiles = 0,
  vacaciones_consumidas = 0,
  vacaciones_proximo_anio = 0,
  vacaciones_proximo_anio_year = null,
  // VINTTI DAYS
  vintti_days_consumidos = 0,
  // HOLIDAYS
  feriados_consumidos = 0,
} = {}){
  const host = document.getElementById('balancesTable');
  if (!host) return;

  // 🔹 Vacations
  const acc       = _toNum(vacaciones_acumuladas);
  const work      = proratedVacationDaysForYear(ingreso_vintti_date, vacaciones_habiles);
  const usedVac   = _toNum(vacaciones_consumidas);
  const totalVac  = Math.max(0, acc + work);
  const availVac  = totalVac - usedVac;

  // 🔹 Vintti Days (total fijo = 2)
  const totalVD   = 2;
  const usedVD    = _toNum(vintti_days_consumidos);
  const availVD   = Math.max(0, totalVD - usedVD);

  // 🔹 Holidays (prorrateados por trimestre de ingreso)
  const totalHol  = proratedHolidayDaysForYear(ingreso_vintti_date);
  const usedHol   = _toNum(feriados_consumidos);
  const availHol  = Math.max(0, totalHol - usedHol);

  // 👉 guardamos todo para usarlo al hacer click en las tarjetas
  LAST_BALANCES = {
    vac_acc: acc,
    vac_work: work,
    vac_used: usedVac,         
    vac_available: availVac,

    vd_total: totalVD,
    vd_used: usedVD,
    vd_available: availVD,

    hol_total: totalHol,
    hol_used: usedHol,
    hol_available: availHol,
  };

  // 👇 estructura igual que antes (solo añadimos data-kind en cada .row)
  host.innerHTML = `
    <div class="th">Metric</div>
    <div class="th t-right">Days</div>

    <!-- 🔹 1. Vacations Available -->
    <div class="row" data-kind="vacation">
      <div class="cell">
        <div class="metric">
          <span class="badge-soft badge--vac">Vacation</span>
          <span class="name">Vacations Available</span>
        </div>
      </div>
      <div class="cell t-right">
        <span class="kpi chip">${formatDayNumber(availVac)} Days</span>
        ${nextYearVacationNote({ vacaciones_proximo_anio, vacaciones_proximo_anio_year })
          ? `<span class="pto-next-pill" title="Approved for next year. These days come out of next year's balance, not this one.">+${formatDayNumber(_nz(vacaciones_proximo_anio))} already booked for ${vacaciones_proximo_anio_year || (new Date().getFullYear() + 1)}</span>`
          : ""}
      </div>
    </div>

    <!-- 🔹 2. Vintti Days Available -->
    <div class="row" data-kind="vintti_day">
      <div class="cell">
        <div class="metric">
          <span class="badge-soft badge--vd">Vintti Days</span>
          <span class="name">Vintti Days Available</span>
        </div>
      </div>
      <div class="cell t-right">
        <span class="kpi chip">${formatDayNumber(availVD)} Days</span>
      </div>
    </div>

    <!-- 🔹 3. Holiday Available -->
    <div class="row" data-kind="holiday">
      <div class="cell">
        <div class="metric">
          <span class="badge-soft badge--hol">Public Holidays</span>
          <span class="name">Public Holidays Available</span>
        </div>
      </div>
      <div class="cell t-right">
        <span class="kpi chip">${formatDayNumber(availHol)} Days</span>
      </div>
    </div>
  `;
  syncTimeoffLimitState();
}

async function loadBalances(uid){
  try{
    const r = await api(`/users/${encodeURIComponent(uid)}`, { method: 'GET' });
    if (!r.ok) throw new Error(await r.text());
    const u = await r.json();
    renderBalances({
      ingreso_vintti_date: u.ingreso_vintti_date,
      vacaciones_acumuladas: u.vacaciones_acumuladas,
      vacaciones_habiles: u.vacaciones_habiles,
      vacaciones_consumidas: u.vacaciones_consumidas,
      vacaciones_proximo_anio: u.vacaciones_proximo_anio,
      vacaciones_proximo_anio_year: u.vacaciones_proximo_anio_year,
      vintti_days_consumidos: u.vintti_days_consumidos,
      feriados_consumidos: u.feriados_consumidos
    });
  }catch(err){
    console.error('loadBalances error:', err);
  }
}

// ——— Time Off: Submit ———
async function onTimeoffSubmit(e){
  e.preventDefault();
  const toast = $("#timeoffToast");
  const start = $("#start_date").value;
  const kind  = $("#kind").value;
  const isHalfDay = kind === "vacation" && $("#vacation_duration")?.value === "half_day";
  const end   = isHalfDay ? start : $("#end_date").value;
  if (!start || !end){
    showToast(toast, "Please pick start & end dates.", false);
    return;
  }
  if (end < start){
    showToast(toast, "End date must be after start date.", false);
    return;
  }
  if (isHalfDay && start !== end){
    showToast(toast, "Half day vacation must be a single date.", false);
    return;
  }

  const payload = {
    user_id: CURRENT_USER_ID,
    kind,               // "vacation" | "holiday" | "vintti_day"
    start_date: start,
    end_date: end,
    reason: ($("#reason").value || "").trim() || null,
    is_half_day: isHalfDay
  };

  try{
    const requestedDays = requestDaysValue(payload);
    const availableByKind = {
      vacation: LAST_BALANCES?.vac_available,
      vintti_day: LAST_BALANCES?.vd_available,
      holiday: LAST_BALANCES?.hol_available,
    };
    const availableDays = availableByKind[kind];
    if (kind !== "vacation" && Number.isFinite(Number(availableDays)) && requestedDays > Number(availableDays)){
      showToast(
        toast,
        `You only have ${formatDaysLabel(Math.max(0, Number(availableDays)))} available for this request.`,
        false
      );
      return;
    }

    const r = await fetch(`${API_BASE}/time_off_requests`, {
      method: "POST",
      headers: { "Content-Type":"application/json" },
      credentials: "include",
      body: JSON.stringify(payload)
    });
    if (!r.ok){
      const raw = await r.text();
      let msg = raw;
      try{
        const parsed = JSON.parse(raw);
        if (parsed?.error === "not enough time off available"){
          msg = `You only have ${formatDaysLabel(Number(parsed.available_days || 0))} available for this request.`;
        } else {
          msg = parsed?.error || raw;
        }
      }catch{}
      throw new Error(msg || "Failed");
    }

    showToast(toast, "Request sent. You got it! ✅");
    $("#timeoffForm").reset();
    syncVacationDurationUI();
    closeTimeoffModal();
    showSuccessSplash();

    await loadMyRequests(CURRENT_USER_ID);
  }catch(err){
    console.error(err);
    showToast(toast, "Could not submit request.", false);
  }
}

// ============================= PROFILEEEE =============================
// Obligatorios para guardar: los mismos 4 que pide el mail diario
// (backend/utils/profile_completion_reminder.py::REQUIRED_FIELDS) y que
// valida update_user en profile_routes.py. El `required` del HTML deja pasar
// sólo espacios, por eso se chequea acá con trim().
const PROFILE_REQUIRED_FIELDS = [
  ["emergency_contact", "Emergency Contact"],
  ["ingreso_vintti_date", "Vintti Start Date"],
  ["fecha_nacimiento", "Date of Birth"],
  ["address", "Address"],
];

// Pinta el mensaje debajo de cada campo y el aviso arriba del form. Quedan
// fijos hasta que se completa el campo (el toast de al lado del botón se
// borraba a los 3,5 s y no se veía).
function setProfileFieldMissing(id, isMissing){
  const field = document.getElementById(id)?.closest(".field");
  if (!field) return;
  field.classList.toggle("is-missing", isMissing);
  let msg = field.querySelector(".field-error");
  if (isMissing && !msg){
    msg = document.createElement("span");
    msg.className = "field-error";
    msg.textContent = "This field is required";
    field.appendChild(msg);
  }
  if (!isMissing) msg?.remove();
}

function updateProfileRequiredBanner(){
  const banner = document.getElementById("profileRequiredBanner");
  if (!banner) return;
  const labels = PROFILE_REQUIRED_FIELDS
    .filter(([id])=> document.getElementById(id)?.closest(".field")?.classList.contains("is-missing"))
    .map(([, label])=> label);
  banner.textContent = labels.length
    ? `Please complete the required fields before saving: ${labels.join(", ")}.`
    : "";
  banner.hidden = !labels.length;
}

function markMissingProfileFields(ids){
  const missing = new Set(ids);
  PROFILE_REQUIRED_FIELDS.forEach(([id])=> setProfileFieldMissing(id, missing.has(id)));
  updateProfileRequiredBanner();
  const labels = PROFILE_REQUIRED_FIELDS.filter(([id])=> missing.has(id)).map(([, label])=> label);
  if (labels.length){
    document.getElementById("profileRequiredBanner")?.scrollIntoView({ behavior: "smooth", block: "center" });
    document.getElementById(ids[0])?.focus({ preventScroll: true });
  }
  return labels;
}

PROFILE_REQUIRED_FIELDS.forEach(([id])=>{
  const onChange = (ev)=>{
    if (!ev.target.value.trim()) return;
    setProfileFieldMissing(id, false);
    updateProfileRequiredBanner();
  };
  document.getElementById(id)?.addEventListener("input", onChange);
  document.getElementById(id)?.addEventListener("change", onChange);
});

$("#profileForm").addEventListener("submit", async (e)=>{
  e.preventDefault();
  if (AVATAR_CROP_STATE.uploadPending){
    const toast = $("#profileToast");
    showToast(toast, "Your photo is still uploading. Please wait a moment.", false);
    return;
  }
  const missingIds = PROFILE_REQUIRED_FIELDS
    .map(([id])=> id)
    .filter((id)=> !(document.getElementById(id)?.value || "").trim());
  if (missingIds.length){
    const labels = markMissingProfileFields(missingIds);
    showToast($("#profileToast"), `Please complete: ${labels.join(", ")}.`, false);
    return;
  }
  const avatarInput = ensureAvatarField();
  const avatarUrlValue = avatarInput ? avatarInput.value.trim() : "";
  const payload = {
    user_id: CURRENT_USER_ID, // opcional, el backend ya lo acepta por body
    user_name: $("#user_name").value.trim(),
    email_vintti: $("#email_vintti").value.trim(),
    role: $("#role").value.trim(),
    emergency_contact: $("#emergency_contact").value.trim(),
    ingreso_vintti_date: $("#ingreso_vintti_date").value || null,
    fecha_nacimiento: $("#fecha_nacimiento").value || null,
    country: $("#country").value.trim() || null,
    city: $("#city").value.trim() || null,
    address: $("#address").value.trim() || null,
    about_me: $("#about_me").value.trim() || null,
    hobbies: $("#hobbies").value.trim() || null,
    favorite_food: $("#favorite_food").value.trim() || null,
    fun_fact: $("#fun_fact").value.trim() || null,
    avatar_url: avatarUrlValue || null,
  };
  const toast = $("#profileToast");
  try{
    const r = await fetch(
      `${API_BASE}/users/${encodeURIComponent(CURRENT_USER_ID)}?user_id=${encodeURIComponent(CURRENT_USER_ID)}`,
      {
        method: "PATCH",                      
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload)
      }
    );
    if (r.status === 400){
      const err = await r.clone().json().catch(()=> null);
      if (err?.error === "missing_required" && Array.isArray(err.fields) && err.fields.length){
        const labels = markMissingProfileFields(err.fields);
        showToast(toast, `Please complete: ${labels.join(", ")}.`, false);
        return;
      }
    }
    if (!r.ok) throw new Error(await r.text());
    showToast(toast, "Saved. Done & dusted 💫");
    if (typeof window.rememberUserAvatar === "function") {
      window.rememberUserAvatar({
        avatar_url: payload.avatar_url || "",
        email_vintti: payload.email_vintti,
        user_id: CURRENT_USER_ID
      });
    }
    if (payload.avatar_url) localStorage.setItem("user_avatar", payload.avatar_url);
    else localStorage.removeItem("user_avatar");
    PROFILE_CACHE = {
      ...(PROFILE_CACHE || {}),
      user_id: CURRENT_USER_ID,
      user_name: payload.user_name,
      email_vintti: payload.email_vintti,
      role: payload.role,
      emergency_contact: payload.emergency_contact,
      ingreso_vintti_date: payload.ingreso_vintti_date,
      fecha_nacimiento: payload.fecha_nacimiento,
      country: payload.country,
      city: payload.city,
      address: payload.address,
      about_me: payload.about_me,
      hobbies: payload.hobbies,
      favorite_food: payload.favorite_food,
      fun_fact: payload.fun_fact,
      avatar_url: payload.avatar_url,
      color: PROFILE_CACHE?.color || null,
      initials: resolveInitials(payload.user_name)
    };
    setAvatarFieldValue(payload.avatar_url || "", payload.avatar_url ? "Profile photo saved." : "No custom photo selected.");
    renderProfileView(PROFILE_CACHE);
    showProfileView();
  }catch(err){
    console.error(err);
    showToast(toast, "Could not save changes.", false);
  }
});

// ===== Init (solo UNA vez) =====
(async function init(){
  try{
    const uid = await ensureUserIdInURL();
    if (!uid) return;
    CURRENT_USER_ID = uid;

    await loadMe(uid);
    await loadMyRequests(uid);
    await loadBalances(uid);
    wireMonthlyMoodRecapButton();
    setupBalanceCardTables();
    loadOrgChart();
    loadTeamMoods();

    const hasLeaderAccess = hasLeaderOnlyAccess();

    // Try to enable Approvals tab only for the approved leader list.
    const isLeader = hasLeaderAccess ? await loadLeaderApprovals() : false; // preloads too

    if (hasLeaderAccess) {
      enableTeamTab();
      loadTeamPto();
    }

    if (hasLeaderAccess && isLeader) {
      enableApprovalsTab();
      // re-load once tab exists (optional; we already preloaded)
      // await loadLeaderApprovals();
    }

    try { await initOffboarding(); } catch(e){ console.error("initOffboarding", e); }

    const form = document.getElementById("timeoffForm");
    if (form && !form.dataset.bound){
      form.addEventListener("submit", onTimeoffSubmit);
      form.dataset.bound = "1";
    }
    setupTimeoffFormBehavior();
  }catch(err){
    console.error(err);
    alert("Could not load your profile. Please refresh.");
  }
})();


// cache global de perfil (raw del backend)
let PROFILE_CACHE = null;

function fmtLongDateSafe(v){
  if (!v) return "—";

  // si viene como "YYYY-MM-DD" la parseamos en local
  const d = _ISO_ONLY.test(v) ? parseISODateLocal(v) : new Date(v);

  if (!d || isNaN(d)) return "—";
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
  });
}

function renderProfileView(me){
  if (!me) return;
  // Header
  $("#v_user_name")?.replaceChildren(document.createTextNode(me.user_name || "—"));
  $("#v_role")?.replaceChildren(document.createTextNode(me.role || "—"));

  // Card fields
  $("#v_full_name")?.replaceChildren(document.createTextNode(me.user_name || "—"));
  $("#v_email")?.replaceChildren(document.createTextNode(me.email_vintti || "—"));
  $("#v_role_2")?.replaceChildren(document.createTextNode(me.role || "—"));
  $("#v_emergency")?.replaceChildren(document.createTextNode(me.emergency_contact || "—"));
  $("#v_start")?.replaceChildren(document.createTextNode(fmtLongDateSafe(me.ingreso_vintti_date)));
  $("#v_birth")?.replaceChildren(document.createTextNode(fmtLongDateSafe(me.fecha_nacimiento)));
  $("#v_country")?.replaceChildren(document.createTextNode(fmtText(me.country)));
  $("#v_city")?.replaceChildren(document.createTextNode(fmtText(me.city)));
  $("#v_address")?.replaceChildren(document.createTextNode(fmtText(me.address)));
  $("#v_about")?.replaceChildren(document.createTextNode(fmtText(me.about_me)));
  $("#v_hobbies")?.replaceChildren(document.createTextNode(fmtText(me.hobbies)));
  $("#v_favorite_food")?.replaceChildren(document.createTextNode(fmtText(me.favorite_food)));
  $("#v_fun_fact")?.replaceChildren(document.createTextNode(fmtText(me.fun_fact)));

  const locationEl = $("#v_location");
  const location = buildLocation(me.city, me.country);
  if (locationEl){
    if (location){
      locationEl.textContent = location;
      locationEl.hidden = false;
    } else {
      locationEl.textContent = "—";
      locationEl.hidden = true;
    }
  }

  // Color de equipo: fondo pastel en la header card + anillo del avatar + chip.
  const myColor = normalizeTeamColor(me.color);
  applyTeamColor(document.querySelector("#profileView .header-card"), myColor);
  applyTeamColor($("#avatar"), myColor);
  const myChip = $("#v_team_color");
  if (myChip){
    myChip.innerHTML = teamColorChip(myColor);
    myChip.hidden = !myColor;
  }
  // Las dos pestañas que hablan sólo de mí heredan el color desde el panel:
  // así se tiñen las tarjetas y los títulos sin tocar los badges de tipo
  // (Vacation / Vintti Day / Public Holidays), que son colores de otra cosa.
  applyTeamColor($("#panel-profile"), myColor);
  applyTeamColor($("#panel-timeoff"), myColor);
  // El CTA flotante de mobile vive fuera del panel, hay que marcarlo aparte.
  applyTeamColor($("#btnOpenTimeoffMobile"), myColor);
  const timeoffChip = $("#timeoffTeamChip");
  if (timeoffChip){
    timeoffChip.innerHTML = teamColorChip(myColor);
    timeoffChip.hidden = !myColor;
  }

  // Avatar
  setAvatar({
    user_name: me.user_name,
    avatar_url: me.avatar_url,
    initials: me.initials,
    email_vintti: me.email_vintti,
    user_id: me.user_id
  });
}

function showProfileView(){
  $("#profileView")?.removeAttribute("hidden");
  $("#profileEdit")?.setAttribute("hidden", "");
}
function showProfileEdit(){
  $("#profileView")?.setAttribute("hidden", "");
  $("#profileEdit")?.removeAttribute("hidden");
  $("#user_name")?.focus();
}

async function loadMe(uid){
  if (!uid) throw new Error("Missing uid for /profile/me");

  const r = await api(`/profile/me`, { method: 'GET' });
  if (!r.ok) throw new Error("Failed to load profile");
  const me = await r.json();
  CURRENT_USER_ID = me.user_id ?? uid;

  // Guarda RAW en cache para vista/cancel
  PROFILE_CACHE = {
    user_id: CURRENT_USER_ID,
    user_name: me.user_name || "",
    email_vintti: me.email_vintti || "",
    role: me.role || "",
    emergency_contact: me.emergency_contact || "",
    ingreso_vintti_date: me.ingreso_vintti_date || null, // RAW
    fecha_nacimiento: me.fecha_nacimiento || null,       // RAW
    country: me.country || "",
    city: me.city || "",
    address: me.address || "",
    about_me: me.about_me || "",
    hobbies: me.hobbies || "",
    favorite_food: me.favorite_food || "",
    fun_fact: me.fun_fact || "",
    avatar_url: me.avatar_url || null,
    color: me.color || null,
    initials: resolveInitials(me.user_name, me.initials)
  };

  // Inputs con formato input-date
  $("#user_name").value = PROFILE_CACHE.user_name;
  $("#email_vintti").value = PROFILE_CACHE.email_vintti;
  $("#role").value = PROFILE_CACHE.role;
  $("#emergency_contact").value = PROFILE_CACHE.emergency_contact;
  $("#ingreso_vintti_date").value = toInputDate(PROFILE_CACHE.ingreso_vintti_date);
  $("#fecha_nacimiento").value  = toInputDate(PROFILE_CACHE.fecha_nacimiento);
  $("#country").value = PROFILE_CACHE.country || "";
  $("#city").value = PROFILE_CACHE.city || "";
  $("#address").value = PROFILE_CACHE.address || "";
  $("#about_me").value = PROFILE_CACHE.about_me || "";
  $("#hobbies").value = PROFILE_CACHE.hobbies || "";
  $("#favorite_food").value = PROFILE_CACHE.favorite_food || "";
  $("#fun_fact").value = PROFILE_CACHE.fun_fact || "";
  ensureAvatarField();
  setAvatarFieldValue(PROFILE_CACHE.avatar_url || "");
  if (typeof window.rememberUserAvatar === "function") {
    window.rememberUserAvatar({
      avatar_url: PROFILE_CACHE.avatar_url || "",
      email_vintti: PROFILE_CACHE.email_vintti,
      user_id: PROFILE_CACHE.user_id
    });
  }

  const normalizedEmail = (PROFILE_CACHE.email_vintti || "").toLowerCase();
  if (ADMIN_ALLOWED_EMAILS.has(normalizedEmail)){
    enableAdminTab();
    setupAdminForm();
    setupAdminDeleteControls();
    loadAdminUsersList();
  }
  if (BIRTHDAY_PANEL_EMAILS.has(normalizedEmail)){
    enableBirthdaysTab();
  }

  // Vista
  renderProfileView(PROFILE_CACHE);
  showProfileView();
}

document.addEventListener("click", (e)=>{
  if (e.target.matches("#btnEditHeader, #btnEditPersonal")){
    e.preventDefault();
    if (PROFILE_CACHE){
      $("#user_name").value = PROFILE_CACHE.user_name || "";
      $("#email_vintti").value = PROFILE_CACHE.email_vintti || "";
      $("#role").value = PROFILE_CACHE.role || "";
      $("#emergency_contact").value = PROFILE_CACHE.emergency_contact || "";
      $("#ingreso_vintti_date").value = toInputDate(PROFILE_CACHE.ingreso_vintti_date);
      $("#fecha_nacimiento").value  = toInputDate(PROFILE_CACHE.fecha_nacimiento);
      $("#country").value = PROFILE_CACHE.country || "";
      $("#city").value = PROFILE_CACHE.city || "";
      $("#address").value = PROFILE_CACHE.address || "";
      $("#about_me").value = PROFILE_CACHE.about_me || "";
      $("#hobbies").value = PROFILE_CACHE.hobbies || "";
      $("#favorite_food").value = PROFILE_CACHE.favorite_food || "";
      $("#fun_fact").value = PROFILE_CACHE.fun_fact || "";
      ensureAvatarField();
      setAvatarFieldValue(PROFILE_CACHE.avatar_url || "");
    }
    markMissingProfileFields([]);
    showProfileEdit();
  }

  if (e.target.matches("#btnCancelEdit")){
    e.preventDefault();
    renderProfileView(PROFILE_CACHE); // restaura vista
    showProfileView();
  }
});

// Actualiza cache desde los inputs (lo guardamos crudo y que la vista lo formatee)
const _avatarFieldInit = ensureAvatarField();
PROFILE_CACHE = {
  user_id: CURRENT_USER_ID,
  user_name: $("#user_name").value.trim(),
  email_vintti: $("#email_vintti").value.trim(),
  role: $("#role").value.trim(),
  emergency_contact: $("#emergency_contact").value.trim(),
  // guardamos las fechas como las entrega el <input type="date"> (YYYY-MM-DD)
  ingreso_vintti_date: $("#ingreso_vintti_date").value || null,
  fecha_nacimiento: $("#fecha_nacimiento").value || null,
  address: $("#address").value.trim() || null,
  avatar_url: (_avatarFieldInit ? _avatarFieldInit.value.trim() : "") || null,
  initials: resolveInitials($("#user_name").value.trim())
};

setAvatarFieldValue(PROFILE_CACHE.avatar_url || "");

// Repinta tarjeta y vuelve a modo vista
renderProfileView(PROFILE_CACHE);
showProfileView();
// —— Tabla genérica al hacer click en las tarjetas de Time Off Balances —— //
function setupBalanceCardTables(){
  const container = document.getElementById("balancesTable");
  const details   = document.getElementById("balancesDetails");
  if (!container || !details) return;

  const theadRow = details.querySelector("thead tr");
  const tbody    = details.querySelector("tbody");
  if (!theadRow || !tbody) return;

  // 👉 nueva tabla de historial
  const histTable = details.querySelector("#balancesHistoryTable");
  const histBody  = histTable ? histTable.querySelector("tbody") : null;

  // usamos data-current-kind para saber qué tarjeta está abierta
  details.dataset.currentKind = details.dataset.currentKind || "";

  const syncTableLabels = (table) => {
    if (!table) return;
    const headers = Array.from(table.querySelectorAll("thead th")).map((th) =>
      (th.textContent || "").trim()
    );
    table.querySelectorAll("tbody tr").forEach((tr) => {
      const cells = Array.from(tr.children).filter((node) => node.tagName === "TD");
      cells.forEach((td, index) => {
        const label = headers[index] || "";
        if (label) td.setAttribute("data-label", label);
        else td.removeAttribute("data-label");
      });
    });
  };

  container.addEventListener("click", (ev) => {
    const row = ev.target.closest(".row");
    if (!row || !container.contains(row)) return;
    if (!LAST_BALANCES) return;

    const kind = row.dataset.kind; // vacation | vintti_day | holiday
    if (!kind) return;

    const current = details.dataset.currentKind || "";

    // 👉 si ya está visible y se vuelve a hacer click en la misma tarjeta, ocultamos
    if (!details.hidden && current === kind){
      details.hidden = true;
      details.dataset.currentKind = "";
      return;
    }

    let headers = [];
    let values  = [];

    if (kind === "vacation"){
      headers = [
        "Vacaciones acumuladas",
        "Vacaciones hábiles",
        "Vacaciones consumidas",     // 👈 NUEVA COLUMNA
        "Vacaciones disponibles"
      ];
      values = [
        formatDayNumber(LAST_BALANCES.vac_acc),
        formatDayNumber(LAST_BALANCES.vac_work),
        formatDayNumber(LAST_BALANCES.vac_used),      // 👈 usa vacaciones_consumidas
        formatDayNumber(LAST_BALANCES.vac_available)
      ];
    } else if (kind === "vintti_day"){
      headers = [
        "Vintti Days totales",
        "Vintti Days consumidas",
        "Vintti Days disponibles"
      ];
      values = [
        formatDayNumber(LAST_BALANCES.vd_total),
        formatDayNumber(LAST_BALANCES.vd_used),
        formatDayNumber(LAST_BALANCES.vd_available)
      ];
    } else if (kind === "holiday"){
      headers = [
        "Holidays totales",
        "Holidays consumidos",
        "Holidays disponibles"
      ];
      values = [
        formatDayNumber(LAST_BALANCES.hol_total),
        formatDayNumber(LAST_BALANCES.hol_used),
        formatDayNumber(LAST_BALANCES.hol_available)
      ];
    }

    // rellenar head y body (3 columnas siempre)
    theadRow.innerHTML = headers.map(h => `<th>${h}</th>`).join("");
    tbody.innerHTML = `
      <tr>
        ${values.map(v => `<td>${v}</td>`).join("")}
      </tr>
    `;
    syncTableLabels(details.querySelector(".balances-details-table"));

    // 🔹 rellenar historial con días aprobados de ese tipo
    if (histBody){
      const kindLower = String(kind).toLowerCase();
      const approvedOfKind = (MY_REQUESTS || []).filter(r =>
        String(r.kind || "").toLowerCase() === kindLower &&
        String(r.status || "").toLowerCase() === "approved"
      );

      if (!approvedOfKind.length){
        histBody.innerHTML = `
          <tr>
            <td colspan="3">No approved ${kindLower.replace("_"," ")} days yet.</td>
          </tr>
        `;
      } else {
        const rowsHtml = approvedOfKind.map(r => {
          const startLabel = fmtDateNice(r.start_date);
          const endLabel   = fmtDateNice(r.end_date);
          const days = requestDaysValue(r);

          return `
            <tr>
              <td>${startLabel}</td>
              <td>${endLabel}</td>
              <td class="t-right">${formatDayNumber(days)}</td>
            </tr>
          `;
        }).join("");
        histBody.innerHTML = rowsHtml;
      }
      syncTableLabels(histTable);
    }

    details.hidden = false;
    details.dataset.currentKind = kind;
  });
}
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-delete-req]");
  if (!btn) return;

  const reqId = btn.getAttribute("data-delete-req");
  if (!reqId) return;

  if (!confirm("Delete this request?")) return;

  btn.disabled = true;

  try{
    const r = await api(`/time_off_requests/${encodeURIComponent(reqId)}`, {
      method: "DELETE"
    });

    if (r.status === 409) {
      alert("This request can’t be deleted anymore.");
      return;
    }
    if (!r.ok) throw new Error(await r.text());

    // Refresh table
    await loadMyRequests(CURRENT_USER_ID);
  }catch(err){
    console.error("delete request error:", err);
    alert("Could not delete request.");
  }finally{
    btn.disabled = false;
  }
});

/* ============================================================
   OFFBOARDING (soft-delete) — visible solo para Jazmín y el
   Hiring Manager (users.lider) del empleado. El server (offboarding_routes)
   es la autoridad de permisos; el cliente solo refleja lo que devuelve.
   ============================================================ */
const OFFBOARDING_JAZ = "jazmin@vintti.com";
const OFFBOARDING_AGUS = "agustin@vintti.com";
const OFFBOARDING_INACTIVE_VIEWERS = new Set([OFFBOARDING_JAZ, OFFBOARDING_AGUS]);
const OFFBOARDING_REASONS = [
  "Received a better offer",
  "Poor performance",
  "Employee decided to leave",
  "Layoff",
];
let OFFBOARDING_INACTIVE = [];
const _offEsc = (s)=>String(s==null?"":s).replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]));

// La autoridad real viene del backend (`can_act`). Dejamos un fallback solo
// para no romper la UI si llega un registro viejo sin esa propiedad.
function offbCanAct(rec){
  if (typeof rec?.can_act === "boolean") return rec.can_act;
  return currentProfileEmail() === OFFBOARDING_JAZ || Number(rec?.hiring_manager_id) === Number(CURRENT_USER_ID);
}

// Cerrar el offboarding es sólo de Jazmín: el manager lo marcaba Complete
// justo después de enviar el form y salía de Pending antes de que ella lo viera.
function offbCanComplete(rec){
  if (typeof rec?.can_complete === "boolean") return rec.can_complete;
  return currentProfileEmail() === OFFBOARDING_JAZ;
}

function offbCanSubmit(rec){
  if (typeof rec?.can_submit === "boolean") return rec.can_submit;
  return Number(rec?.hiring_manager_id) === Number(CURRENT_USER_ID);
}

async function offbFetch(path, opts){
  const res = await api(path, opts || { method: "GET" });
  const data = await res.json().catch(()=>null);
  if (!res.ok) throw new Error((data && (data.error || data.message)) || "Request failed");
  return data;
}

async function initOffboarding(){
  let pendingRows = [];
  let inactiveRows = [];
  const isJaz = currentProfileEmail() === OFFBOARDING_JAZ;
  const card = document.getElementById("adminOffboardingCard");
  const btn = document.getElementById("adminOffboardingBtn");
  try{
    pendingRows = await offbFetch("/offboarding/pending");
  }catch(e){ pendingRows = []; }
  const isInactiveViewer = OFFBOARDING_INACTIVE_VIEWERS.has(currentProfileEmail());
  if (isInactiveViewer){
    try{
      inactiveRows = await offbFetch("/offboarding/inactive");
    }catch(e){ inactiveRows = []; }
  }
  OFFBOARDING_INACTIVE = inactiveRows;
  const canSeePending = isJaz || (Array.isArray(pendingRows) && pendingRows.length > 0);
  if (card) card.hidden = !canSeePending;
  if (btn) btn.hidden = !canSeePending;
  const isViewer = isInactiveViewer || canSeePending;
  if (!isViewer) return;
  ensureOffboardingModals();
  if (isInactiveViewer){
    enableInactiveTab();
    renderInactiveTable(OFFBOARDING_INACTIVE);
  }
  if (btn && !btn.dataset.bound){
    btn.addEventListener("click", openOffboardingList);
    btn.dataset.bound = "1";
  }
}

function enableInactiveTab(){
  const tabsBar = document.getElementById("tabsBar");
  const panel = document.getElementById("panel-inactive");
  if (!tabsBar || !panel) return;
  if (tabsBar.querySelector('[data-tab="inactive"]')) return;
  const btn = document.createElement("button");
  btn.className = "tab";
  btn.dataset.tab = "inactive";
  btn.id = "tab-inactive";
  btn.type = "button";
  btn.setAttribute("aria-selected", "false");
  btn.textContent = "Inactive Employees";
  tabsBar.appendChild(btn);
  wireTabs();
}

async function loadInactiveEmployees(){
  try{
    OFFBOARDING_INACTIVE = await offbFetch("/offboarding/inactive");
    renderInactiveTable(OFFBOARDING_INACTIVE);
  }catch(e){
    console.error("loadInactiveEmployees", e);
    const host = document.getElementById("inactiveEmployeesTable");
    if (host) host.innerHTML = `<div class="offb-empty">Could not load inactive employees.</div>`;
  }
}

function renderInactiveTable(rows){
  const host = document.getElementById("inactiveEmployeesTable");
  if (!host) return;
  rows = Array.isArray(rows) ? rows : [];
  if (!rows.length){
    host.innerHTML = `<div class="offb-empty">No inactive employees yet.</div>`;
    return;
  }
  const head = ["Name","Role","Hiring Manager","End date","Reason","Pick up","Address","Comments","Status",""];
  const th = head.map(h=>`<div class="offb-th">${_offEsc(h)}</div>`).join("");
  const body = rows.map(r=>{
    const canAct = offbCanAct(r);
    const canSubmit = offbCanSubmit(r);
    const statusBadge = r.status === "completed"
      ? `<span class="offb-badge offb-badge--done">Completed</span>`
      : `<span class="offb-badge offb-badge--pending">Pending</span>`;
    const pickup = r.computer_pickup ? (r.computer_pickup_done ? "Yes · done" : "Yes") : "No";
    let actions = "";
    if (canAct || canSubmit){
      if (canSubmit && !r.form_submitted){
        actions += `<button class="btn tiny" data-offb-fill="${r.user_id}">Fill</button>`;
      }
      if (offbCanComplete(r) && r.status !== "completed"){
        actions += `<button class="btn tiny" data-offb-complete="${r.user_id}">Complete</button>`;
      }
      if (r.computer_pickup && !r.computer_pickup_done){
        actions += `<button class="btn tiny ghost" data-offb-pickup="${r.user_id}">Pickup ✓</button>`;
      }
    }
    return `
      <div class="offb-cell">${_offEsc(r.user_name)}</div>
      <div class="offb-cell">${_offEsc(r.role||"—")}</div>
      <div class="offb-cell">${_offEsc(r.manager_name||"—")}</div>
      <div class="offb-cell">${_offEsc(r.end_date||"—")}</div>
      <div class="offb-cell">${_offEsc(r.reason||"—")}</div>
      <div class="offb-cell">${_offEsc(pickup)}</div>
      <div class="offb-cell">${_offEsc(r.address||"—")}</div>
      <div class="offb-cell">${_offEsc(r.comments||"—")}</div>
      <div class="offb-cell">${statusBadge}</div>
      <div class="offb-cell offb-actions">${actions}</div>`;
  }).join("");
  host.innerHTML = `<div class="offb-table">${th}${body}</div>`;
  host.querySelectorAll("[data-offb-complete]").forEach(b=> b.addEventListener("click", ()=> offbMark(b.getAttribute("data-offb-complete"), "complete")));
  host.querySelectorAll("[data-offb-pickup]").forEach(b=> b.addEventListener("click", ()=> offbMark(b.getAttribute("data-offb-pickup"), "pickup_done")));
  host.querySelectorAll("[data-offb-fill]").forEach(b=> b.addEventListener("click", ()=> openOffboardingForm(b.getAttribute("data-offb-fill"))));
}

async function offbMark(userId, action){
  // Completar es irreversible desde la UI: saca el registro de la lista de
  // pendientes y ya no hay forma de volver a abrirlo.
  if (action === "complete" && !confirm("Mark this offboarding as completed? It will leave the pending list and can't be reopened from here.")){
    return;
  }
  try{
    await offbFetch(`/offboarding/${encodeURIComponent(userId)}/${action}`, { method: "POST" });
    await loadInactiveEmployees();
    const listModal = document.getElementById("offbListModal");
    const listBody = document.getElementById("offbListBody");
    if (listModal && !listModal.hidden && listBody){
      await loadOffboardingListBody(listBody);
    }
  }catch(e){ alert(e.message || "Could not update offboarding."); }
}

/* ---- Modales (creados una vez, appended al body) ---- */
function ensureOffboardingModals(){
  if (document.getElementById("offbListModal")) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <div class="offb-modal" id="offbListModal" hidden>
      <div class="offb-modal__overlay" data-offb-close></div>
      <div class="offb-modal__panel" role="dialog" aria-modal="true">
        <button class="offb-modal__close" data-offb-close aria-label="Close">×</button>
        <h3 class="offb-modal__title">Offboarding · pending</h3>
        <p class="offb-modal__sub">Deactivated employees with a pending offboarding.</p>
        <div id="offbListBody" class="offb-list"></div>
      </div>
    </div>
    <div class="offb-modal" id="offbFormModal" hidden>
      <div class="offb-modal__overlay" data-offb-close></div>
      <div class="offb-modal__panel" role="dialog" aria-modal="true">
        <button class="offb-modal__close" data-offb-close aria-label="Close">×</button>
        <h3 class="offb-modal__title" id="offbFormTitle">Offboarding</h3>
        <form id="offbForm" class="offb-form">
          <input type="hidden" id="offbUserId">
          <label class="offb-field"><span>End Date</span>
            <input type="date" id="offbEndDate" required></label>
          <label class="offb-field"><span>Reason</span>
            <select id="offbReason" required>
              <option value="">Select…</option>
              ${OFFBOARDING_REASONS.map(r=>`<option value="${_offEsc(r)}">${_offEsc(r)}</option>`).join("")}
            </select></label>
          <label class="offb-field"><span>Computer Pick Up</span>
            <select id="offbPickup">
              <option value="no">No</option>
              <option value="yes">Yes</option>
            </select></label>
          <label class="offb-field" id="offbAddressField" hidden><span>Address</span>
            <input type="text" id="offbAddress" placeholder="Pick up address"></label>
          <label class="offb-field"><span>Comments</span>
            <textarea id="offbComments" rows="3"></textarea></label>
          <div class="offb-form__actions">
            <span class="offb-status" id="offbFormStatus"></span>
            <button type="submit" class="btn primary" id="offbSendBtn">Send</button>
          </div>
        </form>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  wrap.querySelectorAll("[data-offb-close]").forEach(el=> el.addEventListener("click", (e)=>{
    const m = e.target.closest(".offb-modal"); if (m) m.hidden = true;
  }));
  document.getElementById("offbPickup").addEventListener("change", (e)=>{
    const yes = e.target.value === "yes";
    const f = document.getElementById("offbAddressField");
    f.hidden = !yes;
    document.getElementById("offbAddress").required = yes;
  });
  document.getElementById("offbForm").addEventListener("submit", onOffboardingSubmit);
}

async function loadOffboardingListBody(body){
  if (!body) return;
  body.innerHTML = `<div class="offb-empty">Loading…</div>`;
  try{
    const rows = await offbFetch("/offboarding/pending");
    if (!rows.length){ body.innerHTML = `<div class="offb-empty">No pending offboardings.</div>`; return; }
    body.innerHTML = rows.map(r=>`
      <div class="offb-list__row">
        <div>
          <div class="offb-list__name">${_offEsc(r.user_name)}</div>
          <div class="offb-list__sub">${_offEsc(r.role||"")} · Manager: ${_offEsc(r.manager_name||"—")}${r.form_submitted?" · <b>submitted</b>":""}</div>
        </div>
        <div class="offb-list__actions">
          ${offbCanSubmit(r) ? `<button class="btn tiny" data-offb-open="${r.user_id}">${r.form_submitted?"Edit":"Fill"}</button>` : ""}
          ${offbCanComplete(r) && r.status !== "completed" ? `<button class="btn tiny" data-offb-complete="${r.user_id}">Complete</button>` : ""}
          ${offbCanAct(r) && r.computer_pickup && !r.computer_pickup_done ? `<button class="btn tiny ghost" data-offb-pickup="${r.user_id}">Pickup ✓</button>` : ""}
          ${!offbCanSubmit(r) && !offbCanAct(r) ? `<span class="offb-list__view">view only</span>` : ""}
        </div>
      </div>`).join("");
    body.querySelectorAll("[data-offb-open]").forEach(b=> b.addEventListener("click", ()=>{
      const modal = document.getElementById("offbListModal");
      if (modal) modal.hidden = true;
      openOffboardingForm(b.getAttribute("data-offb-open"));
    }));
    body.querySelectorAll("[data-offb-complete]").forEach(b=> b.addEventListener("click", ()=> offbMark(b.getAttribute("data-offb-complete"), "complete")));
    body.querySelectorAll("[data-offb-pickup]").forEach(b=> b.addEventListener("click", ()=> offbMark(b.getAttribute("data-offb-pickup"), "pickup_done")));
  }catch(e){ body.innerHTML = `<div class="offb-empty">${_offEsc(e.message||"Could not load.")}</div>`; }
}

async function openOffboardingList(){
  ensureOffboardingModals();
  const modal = document.getElementById("offbListModal");
  const body = document.getElementById("offbListBody");
  modal.hidden = false;
  await loadOffboardingListBody(body);
}

async function openOffboardingForm(userId){
  ensureOffboardingModals();
  let rec = {};
  try{ rec = await offbFetch(`/offboarding/${encodeURIComponent(userId)}`); }catch(e){ alert(e.message); return; }
  const canSubmit = offbCanSubmit(rec);
  document.getElementById("offbUserId").value = userId;
  document.getElementById("offbFormTitle").textContent = `Offboarding · ${rec.user_name || ""}`;
  document.getElementById("offbEndDate").value = rec.end_date || "";
  document.getElementById("offbReason").value = rec.reason || "";
  document.getElementById("offbPickup").value = rec.computer_pickup ? "yes" : "no";
  // Autollena con la address guardada del pickup; si no hay, con la del empleado (users.address). Editable.
  document.getElementById("offbAddress").value = rec.address || rec.employee_address || "";
  const addrField = document.getElementById("offbAddressField");
  addrField.hidden = !rec.computer_pickup;
  document.getElementById("offbAddress").required = !!rec.computer_pickup;
  document.getElementById("offbComments").value = rec.comments || "";
  document.getElementById("offbFormStatus").textContent = "";
  // Solo el hiring manager puede editar/enviar el formulario.
  const form = document.getElementById("offbForm");
  form.querySelectorAll("input,select,textarea").forEach(el=> el.disabled = !canSubmit);
  document.getElementById("offbSendBtn").style.display = canSubmit ? "" : "none";
  document.getElementById("offbFormModal").hidden = false;
}

async function onOffboardingSubmit(e){
  e.preventDefault();
  const userId = document.getElementById("offbUserId").value;
  const pickup = document.getElementById("offbPickup").value === "yes";
  const address = document.getElementById("offbAddress").value.trim();
  if (pickup && !address){
    document.getElementById("offbFormStatus").textContent = "Address is required when Pick Up is Yes.";
    return;
  }
  const payload = {
    end_date: document.getElementById("offbEndDate").value,
    reason: document.getElementById("offbReason").value,
    computer_pickup: pickup,
    address: address || null,
    comments: document.getElementById("offbComments").value.trim() || null,
  };
  const btn = document.getElementById("offbSendBtn");
  btn.disabled = true;
  document.getElementById("offbFormStatus").textContent = "Sending…";
  try{
    await offbFetch(`/offboarding/${encodeURIComponent(userId)}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    document.getElementById("offbFormModal").hidden = true;
    await loadInactiveEmployees();
  }catch(err){
    document.getElementById("offbFormStatus").textContent = err.message || "Could not send.";
  }finally{
    btn.disabled = false;
  }
}


// ===== Team birthdays (backend/utils/birthday_calendar.py) =====
// Tiene que quedar igual a PANEL_EMAILS del backend.
const BIRTHDAY_PANEL_EMAILS = new Set(["jazmin@vintti.com", "pgonzales@vintti.com"]);
const BIRTHDAY_CALENDAR_OWNER = "jazmin@vintti.com";
const BD_STATUS = {
  ok:           { label: "In calendar",          cls: "bd-ok" },
  manual_event: { label: "In calendar",          cls: "bd-ok" },
  no_event:     { label: "Missing",              cls: "bd-bad" },
  review:       { label: "Check",                cls: "bd-warn" },
  wrong_date:   { label: "Date changed",         cls: "bd-warn" },
  unknown:      { label: "Unknown",              cls: "bd-warn" },
};
const BD_ACTION = {
  create: "Missing", adopt: "In calendar", ok: "In calendar",
  move: "Date changed", review: "Check",
};
// Reviews que se destraban con "Create anyway": el evento parecido es de otra persona.
const BD_FORCEABLE = new Set(['same_day_event_other_name', 'named_event_other_day']);
let BD_LOADED = false;

function enableBirthdaysTab(){
  const tabsBar = document.getElementById('tabsBar');
  if (!tabsBar || tabsBar.querySelector('[data-tab="birthdays"]')) return;
  const btn = document.createElement('button');
  btn.className = 'tab';
  btn.dataset.tab = 'birthdays';
  btn.id = 'tab-birthdays';
  btn.type = 'button';
  btn.setAttribute('aria-selected', 'false');
  btn.textContent = 'Birthdays';
  tabsBar.appendChild(btn);
  wireTabs();
  btn.addEventListener('click', () => { if (!BD_LOADED) loadBirthdays(); });
  document.getElementById('bdBackfillPreview')?.addEventListener('click', () => runBirthdayBackfill(true));
  document.getElementById('bdBackfillRun')?.addEventListener('click', () => runBirthdayBackfill(false));
  if (new URLSearchParams(location.search).get('tab') === 'birthdays') btn.click();
}

function bdStatus(msg){
  const el = document.getElementById('bdStatus');
  if (el) el.textContent = msg || '';
}

// Una frase por caso, en criollo: qué ve el hub y qué hacer.
function bdDetail(detail){
  if (!detail) return '';
  if (detail.error) return detail.error;
  const list = (detail.summaries || []).join(', ');
  switch (detail.reason){
    case 'same_day_event_other_name':
      return `That day already has "${list}". If it's someone else's, use Create anyway.`;
    case 'named_event_other_day':
      return `Found a similar event on another day: ${list}. If it's someone else's, use Create anyway; if it's hers/his, one of the two dates is wrong.`;
    case 'adopted_event_other_date':
      return 'The profile date changed but the event was made by hand — move it in Google Calendar.';
  }
  if (detail.action === 'adopt') return `Made by hand: "${detail.summary}". Nothing to do.`;
  if (detail.action === 'create')
    return detail.title ? `No event yet — the Hub will create "${detail.title}".` : 'No event yet — the Hub will create it.';
  if (detail.action === 'move') return 'The profile date changed — the Hub will move the event.';
  return '';
}

function bdButton(userId, plan){
  if (plan?.action === 'create') return `<button type="button" class="btn pill ghost" data-bd-one="${userId}">Create</button>`;
  if (plan?.action === 'move') return `<button type="button" class="btn pill ghost" data-bd-one="${userId}">Move</button>`;
  if (plan?.action === 'review' && BD_FORCEABLE.has(plan.reason))
    return `<button type="button" class="btn pill ghost" data-bd-one="${userId}" data-bd-force="1">Create anyway</button>`;
  return '';
}

function bindBirthdayButtons(root){
  root.querySelectorAll('[data-bd-one]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('Create/update this birthday event? A new event sends an invite to team@vintti.com.')) return;
    b.disabled = true;
    bdStatus('Syncing…');
    try {
      const r = await api(`/birthdays/sync/${b.dataset.bdOne}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: b.dataset.bdForce === '1' }),
      });
      const res = (await r.json()).results?.[0];
      b.textContent = res?.done ? 'Done ✓' : 'Error';
      if (res?.done){
        // La fila de la simulación queda vieja: se marca a mano en vez de re-simular.
        const pill = b.closest('.bd-row')?.querySelector('.bd-pill');
        if (pill){ pill.textContent = 'In calendar'; pill.className = 'bd-pill bd-ok'; }
      }
      bdStatus(res?.error || (res?.done ? 'Done.' : bdDetail(res) || 'Nothing to do.'));
    } catch (err){
      console.error(err);
      bdStatus('Sync failed.');
    }
    loadBirthdays();
  }));
}

async function loadBirthdays(){
  BD_LOADED = true;
  const up = document.getElementById('bdUpcoming');
  const miss = document.getElementById('bdMissing');
  try {
    const r = await api('/birthdays/overview');
    if (!r.ok) throw new Error(await r.text());
    const ov = await r.json();
    renderBirthdayConnection(ov);
    up.innerHTML = ov.upcoming.length ? ov.upcoming.map(u => {
      const st = BD_STATUS[u.status] || BD_STATUS.unknown;
      const when = u.in_days === 0 ? 'Today' : `In ${u.in_days} day${u.in_days === 1 ? '' : 's'}`;
      return `<div class="bd-row">
        <div class="bd-main"><strong>${escapeHtml(u.name || '')}</strong>
          <span class="bd-muted">${escapeHtml(u.birthday.slice(5))} · ${when}</span>
          <span class="bd-muted bd-detail">${escapeHtml(bdDetail(u.detail))}</span></div>
        <span class="bd-pill ${st.cls}">${st.label}</span>
        ${ov.connected ? bdButton(u.user_id, u.detail) : ''}
      </div>`;
    }).join('') : '<div class="bd-empty">No birthdays in the next 30 days.</div>';
    miss.innerHTML = ov.missing_birthday.length ? ov.missing_birthday.map(u =>
      `<div class="bd-row"><div class="bd-main"><strong>${escapeHtml(u.name || '')}</strong>
        <span class="bd-muted">${escapeHtml(u.email || '')}</span></div></div>`
    ).join('') : '<div class="bd-empty">Everyone has their Date of Birth. 🎉</div>';
    bindBirthdayButtons(up);
    renderInactiveBirthdays(ov.inactive_in_calendar || []);
  } catch (err){
    console.error('loadBirthdays', err);
    up.innerHTML = '<div class="bd-empty">Could not load birthdays.</div>';
  }
}

function renderBirthdayConnection(ov){
  const chip = document.getElementById('bdConnChip');
  const box = document.getElementById('bdConnect');
  chip.textContent = ov.connected ? 'Google connected' : 'Google not connected';
  chip.classList.toggle('bd-chip-off', !ov.connected);
  document.getElementById('bdBackfillPreview').disabled = !ov.connected;
  if (ov.connected){ box.hidden = true; return; }
  box.hidden = false;
  const isOwner = currentProfileEmail() === BIRTHDAY_CALENDAR_OWNER;
  // Sólo tiene sentido (re)conectar si falta o venció el token. Si el problema es
  // del servidor o del nombre del calendario, el botón no arregla nada.
  const canReconnect = ov.error_kind === 'no_token' || ov.error_kind === 'token_invalid';
  chip.textContent = canReconnect ? 'Google not connected' : 'Calendar unavailable';
  if (!canReconnect){
    box.innerHTML = `<p>${escapeHtml(ov.error || '')}</p>`;
    return;
  }
  box.innerHTML = `<p>${escapeHtml(ov.error || '')}</p>` + (isOwner
    ? '<button type="button" class="btn primary" id="bdConnectBtn">Connect Google Calendar</button>'
    : `<p class="bd-muted">${escapeHtml(BIRTHDAY_CALENDAR_OWNER)} has to open this tab and connect her Google Calendar.</p>`);
  document.getElementById('bdConnectBtn')?.addEventListener('click', connectBirthdayCalendar);
}

async function connectBirthdayCalendar(){
  try {
    const back = new URL(location.href);
    back.searchParams.set('tab', 'birthdays');
    const r = await fetch(`${API_BASE}/google-calendar/auth-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: CURRENT_USER_ID, redirect_to: back.toString() }),
      credentials: 'include',
    });
    if (!r.ok) throw new Error(await r.text());
    const data = await r.json();
    if (data.auth_url) location.href = data.auth_url;
  } catch (err){
    console.error(err);
    bdStatus('Could not start the Google connection.');
  }
}

// Bajas anteriores a este panel: su cumple sigue en el calendario. Las bajas
// nuevas lo borran solas (admin_routes → remove_birthday_event_async).
function renderInactiveBirthdays(rows){
  const wrap = document.getElementById('bdInactiveWrap');
  const box = document.getElementById('bdInactive');
  if (!wrap || !box) return;
  wrap.hidden = !rows.length;
  box.innerHTML = rows.map(u => `<div class="bd-row">
      <div class="bd-main"><strong>${escapeHtml(u.name || '')}</strong>
        <span class="bd-muted bd-detail">${escapeHtml(u.summaries.join(', '))}</span></div>
      <button type="button" class="btn pill ghost" data-bd-remove="${u.user_id}">Remove</button>
    </div>`).join('');
  box.querySelectorAll('[data-bd-remove]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('Remove this birthday from the team calendar? It disappears for everyone (no email is sent).')) return;
    b.disabled = true;
    bdStatus('Removing…');
    try {
      const r = await api(`/birthdays/remove/${b.dataset.bdRemove}`, { method: 'POST' });
      const out = await r.json();
      bdStatus(out.error || (out.removed?.length ? 'Removed.' : 'Nothing to remove.'));
    } catch (err){
      console.error(err);
      bdStatus('Could not remove it.');
    }
    loadBirthdays();
  }));
}

async function runBirthdayBackfill(dry){
  const box = document.getElementById('bdBackfill');
  const runBtn = document.getElementById('bdBackfillRun');
  if (!dry && !confirm('Create the missing birthday events? Each one sends an invite to team@vintti.com.')) return;
  bdStatus(dry ? 'Checking the calendar…' : 'Creating events…');
  try {
    const r = await api('/birthdays/backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry_run: dry }),
    });
    const out = await r.json();
    if (!out.connected){ bdStatus(out.error || 'Google not connected.'); return; }
    const rows = out.results || [];
    // Los hechos a mano ("adopt") no cambian nada en el calendario: no se listan.
    const pending = rows.filter(x => x.action === 'create' || x.action === 'move');
    const reviews = rows.filter(x => x.action === 'review');
    box.hidden = false;
    box.innerHTML = rows.filter(x => x.action !== 'ok' && (!dry || x.action !== 'adopt')).map(x => `<div class="bd-row">
        <div class="bd-main"><strong>${escapeHtml(x.name || '')}</strong>
          <span class="bd-muted">${escapeHtml(x.birthday)}</span>
          <span class="bd-muted bd-detail">${escapeHtml(bdDetail(x))}</span></div>
        <span class="bd-pill ${x.action === 'review' || x.error ? 'bd-warn' : 'bd-ok'}">${
          dry ? (BD_ACTION[x.action] || x.action) : (x.done ? 'Done' : (x.error ? 'Error' : BD_ACTION[x.action] || x.action))}</span>
        ${dry ? bdButton(x.user_id, x) : ''}
      </div>`).join('') || '<div class="bd-empty">Everything is already in the calendar.</div>';
    bindBirthdayButtons(box);
    runBtn.hidden = !(dry && pending.length);
    bdStatus(dry
      ? `${pending.length} event(s) to create/move · ${reviews.length} to check. Birthdays made by hand are left as they are.`
      : 'Done.');
    if (!dry) loadBirthdays();
  } catch (err){
    console.error(err);
    bdStatus('Could not run the sync.');
  }
}
