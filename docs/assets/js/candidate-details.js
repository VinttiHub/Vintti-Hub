// —— Global DnD unlock (necesario para Safari) ——
(function enableGlobalDnD(){
  if (window.__DNDSAFARI_PATCH__) return;
  window.__DNDSAFARI_PATCH__ = true;

  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  ['dragenter','dragover','dragleave','drop'].forEach(ev => {
    window.addEventListener(ev, stop, false);
    document.addEventListener(ev, stop, false);
  });
})();
// === WhatsApp (handler único y “live”) ===
const waBtn   = document.getElementById('wa-btn-overview');
const phoneEl = document.getElementById('field-phone');

function currentDigits(){
  return (phoneEl?.innerText || '').replace(/\D/g, '');
}

// Handler único: lee el valor en el momento del click
if (waBtn) {
  waBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();

    const digits = currentDigits();
    if (!digits) {
      // feedback opcional si no hay número
      waBtn.classList.remove('is-visible'); // o muestra un tooltip si prefieres
      return;
    }
    window.open(`https://wa.me/${digits}`, '_blank');
  });
}

// Pinta estado visual (solo muestra/oculta)
function paintWaBtn(){
  if (!waBtn || !phoneEl) return;
  const hasDigits = !!currentDigits();
  waBtn.classList.toggle('is-visible', hasDigits);
}

// Llamadas que mantienen el estado correcto:
paintWaBtn();                       // al cargar
phoneEl?.addEventListener('blur', paintWaBtn);     // al editar y salir
phoneEl?.addEventListener('input', paintWaBtn);    // mientras escriben

window.__VINTTI_WIRED = window.__VINTTI_WIRED || {};

function showCuteToast(messageHtml, duration = 5000) {
  const toast = document.getElementById('cuteToast');
  if (!toast) return;
  toast.innerHTML = messageHtml;
  toast.classList.add('show');
  if (toast.__hideTimer) clearTimeout(toast.__hideTimer);
  toast.__hideTimer = setTimeout(() => {
    toast.classList.remove('show');
    toast.__hideTimer = null;
  }, duration);
}

function showCuteConfirmDialog({
  title = 'Are you sure?',
  message = '',
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  tone = 'default'
} = {}) {
  return new Promise((resolve) => {
    const body = document.body;
    if (!body) {
      resolve(window.confirm(`${title}\n\n${message}`.trim()));
      return;
    }

    const previous = document.querySelector('.cute-confirm-overlay');
    previous?.remove();

    const overlay = document.createElement('div');
    overlay.className = 'cute-confirm-overlay';
    const accent = tone === 'danger' ? '⚠️' : '🤔';
    overlay.innerHTML = `
      <div class="cute-confirm-card" role="dialog" aria-modal="true">
        <div class="cute-confirm-icon" aria-hidden="true">${accent}</div>
        <div class="cute-confirm-copy">
          <h3>${title}</h3>
          <p>${message}</p>
        </div>
        <div class="cute-confirm-actions">
          <button type="button" class="cute-confirm-cancel">${cancelText}</button>
          <button type="button" class="cute-confirm-confirm">${confirmText}</button>
        </div>
        <div class="cute-confirm-note">You can always undo this later.</div>
      </div>
    `;

    body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('is-visible'));

    const confirmBtn = overlay.querySelector('.cute-confirm-confirm');
    const cancelBtn = overlay.querySelector('.cute-confirm-cancel');

    const cleanup = (result) => {
      overlay.classList.remove('is-visible');
      overlay.addEventListener('transitionend', () => overlay.remove(), { once: true });
      document.removeEventListener('keydown', keyHandler);
      resolve(result);
    };

    const keyHandler = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        cleanup(false);
      } else if (ev.key === 'Enter' && document.activeElement === confirmBtn) {
        ev.preventDefault();
        cleanup(true);
      }
    };

    confirmBtn?.addEventListener('click', () => cleanup(true));
    cancelBtn?.addEventListener('click', () => cleanup(false));
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) cleanup(false);
    });
    document.addEventListener('keydown', keyHandler);
    confirmBtn?.focus();
  });
}

const EQUIPMENT_OPTIONS = [
  { value: "Laptop",     emoji: "💻" },
  { value: "Monitor",    emoji: "🖥️" },
  { value: "Mouse",      emoji: "🖱️" },
  { value: "Keyboard",   emoji: "⌨️" },
  { value: "Headphones", emoji: "🎧" },
  { value: "Dock",       emoji: "🧩" },
  { value: "Phone",      emoji: "📱" },
  { value: "Tablet",     emoji: "📱" },
  { value: "Router",     emoji: "📶" },
  { value: "Chair",      emoji: "💺" }
];
const EQUIP_EMOJI = Object.fromEntries(EQUIPMENT_OPTIONS.map(o => [o.value.toLowerCase(), o.emoji]));
function equipmentEmoji(name){
  if (!name) return '📦';
  return EQUIP_EMOJI[String(name).toLowerCase()] || '📦';
}
// === Helpers para crear salary_update desde inputs ==========================
async function fetchHire(candidateId, apiBase=candidatesApiBase(), opportunityId=null){
  const url = new URL(`${apiBase}/candidates/${candidateId}/hire`);
  if (opportunityId) url.searchParams.set('opportunity_id', opportunityId);
  const r = await fetch(url.toString());
  if (!r.ok) throw new Error(`GET hire failed ${r.status}`);
  return r.json();
}
// global cache
window.__currentOppId = null;

async function ensureCurrentOppId(candidateId, apiBase=candidatesApiBase()){
  if (window.__currentOppId) return window.__currentOppId;
  const r = await fetch(`${apiBase}/candidates/${candidateId}/hire_opportunity`);
  const data = await r.json();
  const oppId = Number(data?.opportunity_id) || null;
  if (!oppId) throw new Error('No opportunity_id for this candidate (hire_opportunity not set)');
  window.__currentOppId = oppId;
  return oppId;
}

// --- Opportunities del candidato: fetch compartido + dedupe + cache ---------
// Lo usan la tabla de la pestaña Opportunities y el selector del AI popup.
// Cacheamos la PROMESA (no el resultado) para que dos llamadas simultáneas
// compartan un solo request; si falla, se descarta para permitir reintento.
window.__candidateOppsCache = window.__candidateOppsCache || Object.create(null);

function candidatesApiBase(){
  // OJO: acá va la URL literal. Es LA definición del helper, así que un
  // candidatesApiBase() en la rama de producción se llama a sí mismo y tira
  // RangeError, matando el script entero (pasó el 2026-09-17).
  return (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    ? 'http://127.0.0.1:5000'
    : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';
}

// Una fila por vacante, en el orden del backend y con los datos de su batch más reciente.
// OJO: el endpoint también trae filas con el batch_status de un batch de OTRA vacante; se
// reconocen porque llegan con batch_id null, y ese estado se descarta.
function dedupeCandidateOpportunities(data){
  const byId = new Map();
  const isNewer = (a, b) => (Number(a.batch_number) - Number(b.batch_number)
    || Number(a.batch_id) - Number(b.batch_id)) > 0;
  (Array.isArray(data) ? data : []).forEach(opp => {
    const id = opp?.opportunity_id;
    if (!id) return;
    if (!byId.has(id)) byId.set(id, { ...opp, batch_id: null, batch_number: null, batch_status: null });
    const kept = byId.get(id);
    if (opp.batch_id != null && (kept.batch_id == null || isNewer(opp, kept))) {
      kept.batch_id = opp.batch_id;
      kept.batch_number = opp.batch_number;
      kept.batch_status = opp.batch_status;
    }
  });
  return [...byId.values()];
}

// Nada en esta página cambia la relación candidato↔oportunidad, así que cachear
// es seguro. Si algún día se agrega "asociar candidato a oportunidad" acá,
// llamar con { force: true }.
function fetchCandidateOpportunities(candidateId, { force = false } = {}){
  const key = String(candidateId || '');
  if (!key) return Promise.resolve([]);
  if (!force && window.__candidateOppsCache[key]) return window.__candidateOppsCache[key];

  const p = fetch(`${candidatesApiBase()}/candidates/${key}/opportunities`)
    .then(r => { if (!r.ok) throw new Error(`GET opportunities failed ${r.status}`); return r.json(); })
    .then(dedupeCandidateOpportunities)
    .catch(err => { delete window.__candidateOppsCache[key]; throw err; });

  window.__candidateOppsCache[key] = p;
  return p;
}
window.fetchCandidateOpportunities = fetchCandidateOpportunities;

function todayYmd(){
  const d = new Date();
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const dd = String(d.getDate()).padStart(2,'0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}
function coerceNum(x){
  if (x === undefined || x === null) return null;
  const s = String(x).trim();
  if (s === '') return null;
  let cleaned = s.replace(/[^\d.-]/g, '');

  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}


function isValidNum(n){ return typeof n === 'number' && Number.isFinite(n); }

// La API devuelve `date` en formato RFC ("Thu, 17 Sep 2026 00:00:00 GMT"), no
// "YYYY-MM-DD". Se normaliza en UTC porque la fecha viene a medianoche UTC y con
// getters locales un huso al oeste la corre un día para atrás.
function ymdOf(v){
  if (v == null) return '';
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
  const d = new Date(s);
  if (isNaN(d.getTime())) return '';
  const mm = String(d.getUTCMonth()+1).padStart(2,'0');
  const dd = String(d.getUTCDate()).padStart(2,'0');
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

// Los blur de Salary y Fee pueden dispararse casi juntos (tabulando rápido). Sin
// serializar, los dos leerían la lista ANTES de que el otro postee y ninguno
// borraría la fila del otro: volvían los duplicados que esto viene a evitar.
let _salaryUpdateChain = Promise.resolve();
async function createSalaryUpdateFromInputs(source, candidateId, apiBase=candidatesApiBase()){
  const run = _salaryUpdateChain.then(() => _createSalaryUpdateFromInputs(source, candidateId, apiBase));
  _salaryUpdateChain = run.catch(() => {});   // un fallo no puede cortar la cadena
  return run;
}

async function _createSalaryUpdateFromInputs(source, candidateId, apiBase=candidatesApiBase()){
  // Modelo confiable (API/caché), NO del pill crudo
  const modelLower = await ensureOppModelLower(candidateId, apiBase);
  const isRecruiting = (modelLower === 'recruiting');
  const isStaffing   = (modelLower === 'staffing');

  // leer inputs actuales
  const salIn = document.getElementById('hire-salary');
  const feeIn = document.getElementById('hire-fee');
  const revIn = document.getElementById('hire-revenue');

  const uiSalary  = coerceNum(salIn?.value);
  const uiFee     = coerceNum(feeIn?.value);
  const uiRevenue = coerceNum(revIn?.value);

  // obtener start_date del hire (fallback a hoy)
  let startYmd = null;
  try {
    const hire = await fetchHire(candidateId, apiBase);
    startYmd = (hire.start_date || '').slice(0,10) || null;
  } catch {}
  const dateYmd = startYmd || todayYmd();

const body = { date: dateYmd };

if (isStaffing){
  if (source === 'revenue'){
    if (isValidNum(uiSalary) && isValidNum(uiRevenue)){
      body.salary = uiSalary;
      body.fee    = uiRevenue - uiSalary;
    } else {
      if (isValidNum(uiSalary)) body.salary = uiSalary;
      if (isValidNum(uiFee))    body.fee    = uiFee;
    }
  } else {
    if (isValidNum(uiSalary)) body.salary = uiSalary;
    if (isValidNum(uiFee))    body.fee    = uiFee;
  }
} else if (isRecruiting){
  // Recruiting: no hay fee mensual, el 0 acá es el valor real.
  if (isValidNum(uiSalary)) body.salary = uiSalary;

  // 🔒 Anti-400: algunos backends esperan ver al menos UNO; manda fee=0 explícito
  if (!isValidNum(body.fee)) body.fee = 0;
} else {
  // Modelo desconocido: ensureOppModelLower() devuelve '' si falla el fetch del
  // hire_opportunity Y el pill no arranca con la palabra. Antes caía en la rama
  // Recruiting y grababa fee 0 — o sea, a un hire de Staffing le escribía una fila
  // basura. Sin saber el modelo no se graba nada.
  console.warn('salary_update omitido: no se pudo resolver el opp_model del candidato', candidateId);
  return;
}

// ⛔️ En Staffing el fee es parte del registro: mientras el campo esté VACÍO no hay
//    update real que guardar. Antes se grababa fee 0 igual, así que cargar un hire
//    nuevo dejaba DOS filas con la misma fecha (el blur de Salary con fee 0, y el de
//    Fee con el valor bueno). Un 0 tipeado a mano sí se guarda: acá sólo se corta el
//    campo vacío. Ver backend/sql/20260904_dedupe_salary_updates.sql.
if (isStaffing && (!isValidNum(body.salary) || !isValidNum(body.fee))) return;

// ⛔️ Si NO hay nada real que guardar (salary ni fee numéricos), no postees
if (!isValidNum(body.salary) && !isValidNum(body.fee)) return;

// 🔐 Backend-safe: siempre manda ambas claves numéricas (0 si faltan)
//    así evitamos 'null' por NaN y validaciones estrictas del server.
body.salary = isValidNum(body.salary) ? Number(body.salary) : 0;
body.fee    = isValidNum(body.fee)    ? Number(body.fee)    : 0;

// Asegura fecha simple (algunos servers esperan 'YYYY-MM-DD')
if (/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
  body.date = body.date; // ok
} else {
  body.date = todayYmd();
}

// Filas que YA existen para esta misma fecha: se reemplazan, no se apilan. Editar
// Salary y después Fee es UN update, no dos. Se listan ANTES de postear y se borran
// DESPUÉS, para no quedar nunca sin ninguna fila si el POST falla.
let sameDay = [];
try {
  const prev = await fetch(`${apiBase}/candidates/${candidateId}/salary_updates`)
    .then(r => r.ok ? r.json() : []);
  sameDay = (prev || []).filter(u => ymdOf(u.date) === body.date);
} catch { sameDay = []; }

console.debug('POST /salary_updates payload →', body, '| reemplaza:', sameDay.map(u => u.update_id));

const resp = await fetch(`${apiBase}/candidates/${candidateId}/salary_updates`, {
  method:'POST',
  headers:{'Content-Type':'application/json'},
  body: JSON.stringify(body)
});
if (!resp.ok){
  const t = await resp.text().catch(()=> '');
  throw new Error(`POST salary_update failed ${resp.status}: ${t}`);
}

for (const u of sameDay){
  try {
    await fetch(`${apiBase}/salary_updates/${u.update_id}`, { method:'DELETE' });
  } catch (e) {
    // Si el borrado falla queda una fila de más, pero los datasets ya desempatan
    // por update_id DESC y se quedan con la nueva: el número no se rompe.
    console.warn('no se pudo borrar el salary_update viejo', u.update_id, e);
  }
}


  // si no hay nada que guardar, salimos silenciosamente
  if (body.salary == null && body.fee == null) return;

  // refrescar la lista visual
  if (typeof window.loadSalaryUpdates === 'function'){
    await window.loadSalaryUpdates();
  }
  // sincronizar HIRE con el update de fecha más reciente
  await syncHireFromLatestSalaryUpdate(candidateId, apiBase);
}
// Modelo cacheado global para no depender del texto del pill
window.__oppModelLower = ''; // 'staffing' | 'recruiting' | ''

async function ensureOppModelLower(candidateId, apiBase=candidatesApiBase()){
  if (window.__oppModelLower) return window.__oppModelLower;
  try{
    const ho = await fetch(`${apiBase}/candidates/${candidateId}/hire_opportunity`).then(r=>r.json());
    const raw = String(ho?.opp_model||'').toLowerCase().trim();
    // normaliza valores comunes
    if (raw.startsWith('staff')) window.__oppModelLower = 'staffing';
    else if (raw.startsWith('recr')) window.__oppModelLower = 'recruiting';
    else window.__oppModelLower = '';
  }catch{ /* ignore */ }

  // Fallback muy estricto al pill: solo si empieza por la palabra
  if (!window.__oppModelLower){
    const txt = (document.getElementById('opp-model-pill')?.textContent || '').toLowerCase().trim();
    if (/^\s*staffing\b/.test(txt)) window.__oppModelLower = 'staffing';
    else if (/^\s*recruiting\b/.test(txt)) window.__oppModelLower = 'recruiting';
  }
  return window.__oppModelLower;
}

// Devuelve 'staffing' | 'recruiting' | '' leyendo el pill (o '' si no hay)
function getOppModelLower(){
  const txt = (document.getElementById('opp-model-pill')?.textContent || '').toLowerCase();
  if (txt.includes('staffing')) return 'staffing';
  if (txt.includes('recruiting')) return 'recruiting';
  return '';
}

// --- FECHAS ROBUSTAS PARA SALARY UPDATES ----------------------------------
// Convierte "YYYY-MM-DD", "YYYY/MM/DD", "YYYY-MM-DDTHH:mm..." a una clave numérica YYYYMMDD
function ymdKey(dateLike){
  const s = String(dateLike || '').trim();
  // Busca 3 grupos numéricos en formato Y-M-D con separador '-' o '/'
  const m = s.match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  if (!m) return -Infinity;
  const y = Number(m[1]), mm = Number(m[2]), dd = Number(m[3]);
  if (!y || !mm || !dd) return -Infinity;
  return y * 10000 + mm * 100 + dd; // p.ej. 2025-09-04 → 20250904
}

// Devuelve timestamp ms (o 0)
function ts(x){
  const t = Date.parse(x || '');
  return Number.isFinite(t) ? t : 0;
}

// ⬇️ Reemplaza compareYmd, _latestSortKey y pickLatestSalaryUpdate por esto:
function pickLatestSalaryUpdate(updates){
  const arr = Array.isArray(updates) ? updates.filter(u => u && u.date) : [];
  if (!arr.length) return null;

  // Ordena DESC por fecha efectiva; desempata por created_at DESC y update_id DESC
  arr.sort((a, b) => {
    const ka = ymdKey(a.date);
    const kb = ymdKey(b.date);
    if (ka !== kb) return kb - ka;
    const ca = ts(a.created_at);
    const cb = ts(b.created_at);
    if (ca !== cb) return cb - ca;
    const ua = Number(a.update_id) || 0;
    const ub = Number(b.update_id) || 0;
    return ub - ua;
  });

  return arr[0] || null;
}



// Calcula revenue sólo para Staffing (recruiting no se toca aquí)
function calcRevenueForStaffing(salary, fee){
  const s = Number(salary); const f = Number(fee);
  if (!Number.isFinite(s)) return null;
  if (!Number.isFinite(f)) return null;
  return s + f;
}

// Aplica un salary update al HIRE vía PATCH (respeta el modelo)
async function patchHireFromUpdate(candidateId, update, apiBase=candidatesApiBase()){
  if (!candidateId || !update) return;

  const oppId = await ensureCurrentOppId(candidateId, apiBase); // 🔑
  const model = getOppModelLower();

  const payload = { opportunity_id: oppId }; // 🔑 base
  if (update.salary != null && update.salary !== '') payload.employee_salary = Number(update.salary);

  if (model === 'staffing' && update.fee != null && update.fee !== '') {
    payload.employee_fee = Number(update.fee);
    const rev = calcRevenueForStaffing(update.salary, update.fee);
    if (rev != null) payload.employee_revenue = rev;
  }

  if (Object.keys(payload).length <= 1) return; // nothing but opp_id

  await fetch(`${apiBase}/candidates/${candidateId}/hire`, {
    method: 'PATCH',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify(payload)
  });
}

// Trae todos los salary_updates, elige el más reciente y lo aplica al Hire
// Trae todos los salary_updates, elige el más reciente y lo aplica al Hire
// ── Sugerencia de HubSpot para el Hire ──────────────────────────────────────
// El sync guarda en `opportunity` lo que se cargo en el deal al pasar a Closed Win
// (Final Fee, Set Up Fee, Candidate's Final Salary, Role Hired, MKT Collab), pero
// NUNCA escribe hire_opportunity: esos montos son por (candidate_id, opportunity_id)
// y HubSpot no tiene identidad de candidato. Aca se muestran y, si alguien aprieta
// Aplicar, se escriben en los inputs de siempre y se dispara el guardado normal.

function hsNum(v){
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function hsMoney(n){
  return n === null ? '' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

// Guarda lo ultimo que devolvio /hire_opportunity para que el boton no tenga que
// volver a pedirlo.
window.__hubspotHireSuggestion = null;

/* ——— Reenviar a HubSpot (sync inverso: hub -> HubSpot) ————————————————
   El push automático se dispara con el CAMBIO DE STAGE. Al pasar a Signed, el
   popup mueve el stage ANTES de que se carguen salary/fee/setup fee, así que esos
   valores no viajan solos: en producción los levanta la pasada del cron a los ~30
   min, y en local no corre nada. Este botón hace lo mismo, ahora.

   Sólo aparece cuando la opp está en Signed o Close Win, que son los dos únicos
   stages que el hub empuja. */
/* Nombre interno de HubSpot -> cómo se llama para una persona. Sin esto el aviso
   decía "candidates_final_salary, set_up_fee, dealstage", que no le dice nada a
   quien está cargando el hire. */
const HS_CAMPO_LEGIBLE = {
  candidates_final_salary: 'Salary',
  final_fee: 'Fee',
  set_up_fee: 'Set Up Fee',
  price_type: 'Price Type',
  computer: 'Computer',
  candidates_start_date: 'Start Date',
  candidates_end_date: 'End Date',
  candidates_address: 'Address',
  dni: 'DNI',
  candidates_location: 'Location',
  role_hired_deal: 'Role Hired',
  mkt_collab: 'MKT Collab',
  closedate: 'Close Date',
  dealstage: 'Stage'
};

function nombresLegibles(props){
  return Object.keys(props || {}).map(k => HS_CAMPO_LEGIBLE[k] || k);
}

/* El banner tiene DOS estados y se muestra siempre que haya vacante, sin mirar el
   stage. Antes miraba opp_stage y no se veía al llegar recién desde el popup de
   Signed. Si el stage no es de los que viajan, el backend lo explica al apretar.

   Con deal atado → el botón de enviar. Sin deal → el buscador para atarlo. Hasta
   el 2026-09-18 el estado "sin deal" no existía: el banner entero se escondía, y
   desde afuera parecía que el botón sólo aparecía en las opps que había creado el
   sync. La regla verdadera siempre fue "tiene hubspot_deal_id", que también se
   cumple en una opp cargada a mano que el sync adoptó después. */
function mostrarBotonPushHubspot(oppData){
  const box = document.getElementById('hubspot-push');
  if (!box) return;
  const oppId = Number(oppData?.opportunity_id) || null;
  // Sin vacante no hay nada que decir: ni enviar ni vincular.
  box.hidden = !oppId;
  const vinculada = !!oppData?.hubspot_deal_id;
  const linked   = document.getElementById('hubspot-push-linked');
  const unlinked = document.getElementById('hubspot-push-unlinked');
  if (linked)   linked.hidden   = !vinculada;
  if (unlinked) unlinked.hidden = vinculada;

  // A qué deal está atada. Se dice en pantalla porque es lo único que permite
  // notar que está atada al deal equivocado antes de apretar Enviar.
  const deal = document.getElementById('hubspot-push-deal');
  if (deal) {
    deal.textContent = vinculada ? `Deal ${oppData.hubspot_deal_id}` : '';
    deal.hidden = !vinculada;
  }

  const msg = document.getElementById('hubspot-push-msg');
  if (msg) { msg.hidden = true; msg.textContent = ''; }
  // El panel de búsqueda arranca cerrado cada vez que se repinta la solapa: si
  // quedara abierto con los resultados de otro candidato, el botón "Vincular"
  // estaría ofreciendo atar el deal a una vacante que ya no es la de la pantalla.
  cerrarPanelVinculacion();
}

/* ——— Vincular la vacante con su deal de HubSpot ————————————————————————
   El panel de deals frenados de Opportunities arranca del DEAL y sólo aparece
   mientras el sync lo frena. Acá el recorrido es el contrario: tengo la vacante
   y me falta el deal. Sugiere; vincula una persona con un click. */
function cerrarPanelVinculacion(){
  const panel = document.getElementById('hubspot-link-panel');
  if (panel) panel.hidden = true;
  const lista = document.getElementById('hubspot-link-list');
  if (lista) lista.innerHTML = '';
  pintarMsgLink('', null);
  const hint = document.getElementById('hubspot-link-hint');
  if (hint) { hint.hidden = true; hint.textContent = ''; }
}

function pintarMsgLink(texto, tipo){
  const msg = document.getElementById('hubspot-link-msg');
  if (!msg) return;
  msg.className = 'hs-sync-msg' + (tipo ? ' is-' + tipo : '');
  msg.textContent = texto;
  msg.hidden = !texto;
}

function escHsLink(valor){
  return String(valor ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function filaDealCandidato(deal, oppDeepDive){
  const atado = deal.ya_atado_a;
  // La fecha de Deep Dive es la señal que más pegó en la práctica: en las 9
  // duplicadas de septiembre coincidía día por día incluso donde el texto no se
  // parecía en nada. Se muestra, pero no decide: decide quien mira.
  const fecha = deal.deep_dive_date
    ? `Deep Dive ${escHsLink(deal.deep_dive_date)}${deal.mismo_deep_dive ? ' · misma fecha' : ''}`
    : 'sin fecha de Deep Dive';
  const accion = atado
    ? `<span class="hs-link-taken">ya atado a la vacante #${escHsLink(atado)}</span>`
    : `<button type="button" class="hs-sync-btn hs-link-pick"
               data-deal-id="${escHsLink(deal.deal_id)}">Vincular</button>`;
  return `
    <div class="hs-link-row${deal.mismo_deep_dive ? ' is-match' : ''}${atado ? ' is-taken' : ''}">
      <div class="hs-link-row-main">
        <strong class="hs-link-name">${escHsLink(deal.dealname || 'Deal sin nombre')}</strong>
        <span class="hs-link-meta">
          ${escHsLink(deal.role_to_hire || 'sin puesto cargado')} ·
          ${escHsLink(deal.stage || 'sin stage')} · ${fecha}
        </span>
      </div>
      ${accion}
    </div>`;
}

async function buscarDealsParaVincular(apiBase, texto){
  const oppId = window.__currentOppId;
  const lista = document.getElementById('hubspot-link-list');
  const input = document.getElementById('hubspot-link-q');
  const hint  = document.getElementById('hubspot-link-hint');
  if (!oppId) { pintarMsgLink('Esta contratación no está asociada a ninguna vacante.', 'err'); return; }
  if (!lista) return;

  pintarMsgLink('', null);
  lista.innerHTML = '<p class="hs-link-empty">Buscando en HubSpot…</p>';
  try {
    const url = new URL(`${apiBase}/hubspot/opportunities/${encodeURIComponent(oppId)}/deal-candidates`);
    if (texto) url.searchParams.set('q', texto);
    const res = await fetch(url.toString());
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      lista.innerHTML = '';
      pintarMsgLink(data?.error || `No se pudo buscar (error ${res.status}).`, 'err');
      return;
    }
    // El input se llena con lo que el backend terminó usando (por defecto el
    // nombre de la cuenta), para que quede claro qué se buscó y se pueda editar.
    if (input && !input.value) input.value = data.q || '';
    if (hint) {
      hint.textContent = data.encontrado_con && data.encontrado_con !== data.q
        ? `No hubo match exacto: se buscó por "${data.encontrado_con}".`
        : '';
      hint.hidden = !hint.textContent;
    }
    if (!data.deals || !data.deals.length) {
      lista.innerHTML = `<p class="hs-link-empty">No apareció ningún deal para
        "${escHsLink(data.q)}". Probá con el nombre que tiene en HubSpot.</p>`;
      return;
    }
    lista.innerHTML = data.deals
      .map(d => filaDealCandidato(d, data.opp_deep_dive_date)).join('');
  } catch (err) {
    console.error('Buscar deals falló:', err);
    lista.innerHTML = '';
    pintarMsgLink('No se pudo conectar con el servidor.', 'err');
  }
}

async function desvincularDeal(apiBase, candidateId){
  const oppId = window.__currentOppId;
  const btn = document.getElementById('hubspot-unlink-btn');
  if (!oppId) return;
  // Confirmación de verdad: desvincular deja a la vacante fuera del sync hasta que
  // alguien la vuelva a atar, y el cron puede crear una duplicada mientras tanto.
  if (!confirm('¿Desvincular esta vacante del deal de HubSpot?\n\n' +
               'Deja de enviarle datos. Si el deal sigue abierto en HubSpot, el sync ' +
               'puede volver a crear una vacante duplicada.')) return;
  const textoOriginal = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Desvinculando…'; }
  try {
    const res = await fetch(
      `${apiBase}/hubspot/opportunities/${encodeURIComponent(oppId)}/unlink-deal`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      pintarMsgPush(data?.error || `No se pudo desvincular (error ${res.status}).`, 'err');
      return;
    }
    const oppData = await fetch(
      `${apiBase}/candidates/${candidateId}/hire_opportunity`, { cache: 'no-store' }
    ).then(r => r.json()).catch(() => null);
    mostrarBotonPushHubspot(oppData);
    // El aviso vive DENTRO del panel de búsqueda, y mostrarBotonPushHubspot lo
    // deja cerrado. Se abre acá a propósito: si desvinculó fue porque estaba mal,
    // así que lo que sigue es buscar el deal correcto.
    const panel = document.getElementById('hubspot-link-panel');
    if (panel) panel.hidden = false;
    pintarMsgLink('Desvinculada. Buscá el deal correcto y volvé a vincularla.', 'warn');
  } catch (err) {
    console.error('Desvincular deal falló:', err);
    pintarMsgPush('No se pudo conectar con el servidor.', 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = textoOriginal; }
  }
}

async function vincularDeal(apiBase, dealId, candidateId){
  const oppId = window.__currentOppId;
  if (!oppId || !dealId) return;
  pintarMsgLink('Vinculando…', null);
  try {
    const res = await fetch(
      `${apiBase}/hubspot/opportunities/${encodeURIComponent(oppId)}/link-deal`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deal_id: String(dealId) }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      pintarMsgLink(data?.error || `No se pudo vincular (error ${res.status}).`, 'err');
      return;
    }
    // Repintar desde el servidor y no a mano: así el estado de la pantalla sale
    // de la misma fuente que lo decide, y aparece el botón de enviar sin recargar.
    const oppData = await fetch(
      `${apiBase}/candidates/${candidateId}/hire_opportunity`, { cache: 'no-store' }
    ).then(r => r.json()).catch(() => null);
    mostrarBotonPushHubspot(oppData);
    pintarMsgPush(
      data.opp_cerrada
        ? 'Vinculada. La vacante está cerrada, así que el sync no le va a mover el stage.'
        : 'Vinculada. Ya podés enviar los datos a HubSpot.',
      'ok');
  } catch (err) {
    console.error('Vincular deal falló:', err);
    pintarMsgLink('No se pudo conectar con el servidor.', 'err');
  }
}

function pintarMsgPush(texto, tipo){
  const msg = document.getElementById('hubspot-push-msg');
  if (!msg) return;
  msg.className = 'hs-sync-msg' + (tipo ? ' is-' + tipo : '');
  msg.textContent = texto;
  msg.hidden = !texto;
}

async function reenviarAHubspot(apiBase){
  const oppId = window.__currentOppId;
  const btn = document.getElementById('hubspot-push-btn');
  if (!oppId) { pintarMsgPush('Esta contratación no está asociada a ninguna vacante.', 'err'); return; }
  const textoOriginal = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Enviando…'; }
  pintarMsgPush('', null);
  try {
    const res = await fetch(`${apiBase}/hubspot/push/opportunity/${encodeURIComponent(oppId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // El 409 es el caso esperable "el push está apagado": se explica, no se grita.
      const detalle = res.status === 409
        ? 'El envío a HubSpot está desactivado en este entorno.'
        : (data?.error || `No se pudo enviar (error ${res.status}).`);
      pintarMsgPush(detalle, res.status === 409 ? 'warn' : 'err');
      return;
    }
    const r = data.resultado || {};
    const campos = nombresLegibles(r.properties);
    if (r.accion === 'escrito') {
      pintarMsgPush(`Listo. Se actualizó en HubSpot: ${campos.join(', ')}.`, 'ok');
    } else if (r.accion === 'sin_cambios') {
      pintarMsgPush('HubSpot ya tiene estos mismos datos, no hizo falta cambiar nada.', 'ok');
    } else if (r.motivo && /hubspot_deal_id/.test(r.motivo)) {
      pintarMsgPush('Esta vacante no está vinculada a ningún deal de HubSpot.', 'warn');
    } else if (r.motivo && /solo Signed y Close Win/.test(r.motivo)) {
      pintarMsgPush(`Los datos viajan a HubSpot recién en Signed o Close Win (esta vacante está en ${r.opp_stage || 'otro stage'}).`, 'warn');
    } else {
      pintarMsgPush(r.motivo || 'No se envió nada.', 'warn');
    }
  } catch (err) {
    console.error('Enviar a HubSpot falló:', err);
    pintarMsgPush('No se pudo conectar con el servidor.', 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = textoOriginal; }
  }
}

function renderHubspotHireSuggestion(oppData, hireData){
  const panel  = document.getElementById('hubspot-hire-suggestion');
  const reopen = document.getElementById('hubspot-hire-reopen');
  if (!panel) return;

  const modelLower = String(oppData?.opp_model || '').toLowerCase();
  const isRecruiting = modelLower === 'recruiting';

  const salary   = hsNum(oppData?.hubspot_final_salary);
  const finalFee = hsNum(oppData?.hubspot_final_fee);
  const setupFee = hsNum(oppData?.hubspot_setup_fee);
  const roleHired = (oppData?.hubspot_role_hired || '').trim();
  const mktCollab = (oppData?.hubspot_mkt_collab || '').trim();

  const hayAlgo = [salary, finalFee, setupFee].some(v => v !== null) || roleHired || mktCollab;
  if (!hayAlgo){
    panel.hidden = true;
    if (reopen) reopen.hidden = true;
    window.__hubspotHireSuggestion = null;
    return;
  }

  window.__hubspotHireSuggestion = { salary, finalFee, setupFee, isRecruiting, oppData };

  // En Recruiting el Final Fee es el placement fee one-shot y va a Revenue; en
  // Staffing es el fee mensual y va a Fee. Misma propiedad, columnas distintas.
  const filas = [
    ['Salary', salary === null ? '' : hsMoney(salary), hsNum(hireData?.employee_salary)],
    [isRecruiting ? 'Revenue' : 'Fee', finalFee === null ? '' : hsMoney(finalFee),
      hsNum(isRecruiting ? hireData?.employee_revenue : hireData?.employee_fee)],
  ];
  if (!isRecruiting) filas.push(['Set up Fee', setupFee === null ? '' : hsMoney(setupFee), hsNum(hireData?.setup_fee)]);
  if (roleHired) filas.push(['Role Hired', roleHired, null]);
  if (mktCollab) filas.push(['MKT Collab', mktCollab, null]);

  const nums = { 'Salary': salary, 'Fee': finalFee, 'Revenue': finalFee, 'Set up Fee': setupFee };
  const cont = document.getElementById('hubspot-hire-values');
  let hayDiff = false;
  if (cont){
    cont.innerHTML = '';
    for (const [label, valor, enElHub] of filas){
      if (!valor) continue;
      const div = document.createElement('div');
      div.className = 'hs-suggest-item';
      const propuesto = nums[label];
      // Se marca cuando el hub YA tiene otro numero, para que la discrepancia se
      // vea antes de apretar nada.
      if (enElHub !== null && enElHub !== undefined && propuesto !== null && enElHub !== propuesto){
        div.classList.add('is-diff');
        hayDiff = true;
      }
      const b = document.createElement('b'); b.textContent = label;
      div.appendChild(b);
      div.appendChild(document.createTextNode(valor));
      if (div.classList.contains('is-diff')){
        const small = document.createElement('small');
        small.textContent = `en el hub: ${hsMoney(enElHub)}`;
        div.appendChild(small);
      }
      cont.appendChild(div);
    }
  }

  const nota = document.getElementById('hubspot-hire-note');
  if (nota){
    nota.hidden = !hayDiff;
    nota.textContent = hayDiff
      ? 'Hay campos donde el hub ya tiene otro valor. Aplicar los reemplaza.'
      : '';
  }

  const yaAplicado = !!oppData?.hubspot_hire_applied_at;
  panel.hidden = yaAplicado;
  if (reopen) reopen.hidden = !yaAplicado;
}

async function applyHubspotHireSuggestion(candidateId, apiBase){
  const sug = window.__hubspotHireSuggestion;
  if (!sug) return;
  const btn = document.getElementById('hubspot-hire-apply');
  const { salary, finalFee, setupFee, isRecruiting, oppData } = sug;

  const nota = document.getElementById('hubspot-hire-note');
  if (nota && !nota.hidden){
    if (!confirm('Algunos campos ya tienen otro valor en el hub y se van a reemplazar. ¿Seguimos?')) return;
  }

  if (btn){ btn.disabled = true; btn.textContent = 'Aplicando...'; }

  const salIn = document.getElementById('hire-salary');
  const feeIn = document.getElementById('hire-fee');
  const revIn = document.getElementById('hire-revenue');
  const setIn = document.getElementById('hire-setup-fee');

  if (salary !== null && salIn) salIn.value = salary;
  if (finalFee !== null){
    if (isRecruiting){ if (revIn) revIn.value = finalFee; }
    else { if (feeIn) feeIn.value = finalFee; }
  }
  if (!isRecruiting && setupFee !== null && setIn) setIn.value = setupFee;

  // Cada paso va aislado. syncHireFromLatestSalaryUpdate() (que corre dentro de
  // createSalaryUpdateFromInputs) LANZA si el PATCH /hire falla, y antes eso abortaba
  // el resto: quedaban escrituras a medias y el sello sin poner, en silencio.
  const fallaron = [];
  let algoEscrito = false;

  async function paso(nombre, fn){
    try { await fn(); algoEscrito = true; }
    catch (err){
      console.error(`HubSpot → hire: fallo "${nombre}"`, err);
      fallaron.push(`${nombre}: ${err.message || err}`);
    }
  }

  // Camino de guardado de SIEMPRE: createSalaryUpdateFromInputs resuelve el modelo,
  // deriva revenue = salary + fee en Staffing, serializa los POST y borra las filas
  // duplicadas de la misma fecha. Duplicar esa logica aca seria pedir el bug.
  if (salary !== null || (!isRecruiting && finalFee !== null)){
    await paso('Salary/Fee', () => createSalaryUpdateFromInputs('salary', candidateId, apiBase));
  }
  // En Recruiting el revenue es manual y no lo toca syncHireFromLatestSalaryUpdate.
  if (isRecruiting && finalFee !== null){
    await paso('Revenue', () => window.updateHireField('employee_revenue_recruiting', finalFee, { skipReload: true }));
  }
  if (!isRecruiting && setupFee !== null){
    await paso('Set up Fee', () => window.updateHireField('setup_fee', setupFee, { skipReload: true }));
  }

  // El sello va SIEMPRE que algo se haya escrito, aunque otro paso haya fallado: si
  // no, el panel seguiria ofreciendo valores que ya estan aplicados a medias.
  const oppId = Number(oppData?.opportunity_id) || window.__currentOppId;
  if (oppId && algoEscrito){
    try {
      const r = await fetch(`${apiBase}/opportunities/${oppId}/hubspot-hire-applied`, { method: 'POST' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    } catch (err){
      // No rompe nada: el unico efecto es que el panel vuelve a sugerir lo mismo.
      console.warn('No se pudo sellar hubspot_hire_applied_at', err);
    }
  }

  if (btn){ btn.disabled = false; btn.textContent = 'Aplicar'; }
  if (fallaron.length){
    alert(`No se pudieron aplicar todos los valores de HubSpot:\n\n- ${fallaron.join('\n- ')}\n\nEl detalle está en la consola.`);
  }
  if (typeof window.loadHireData === 'function') window.loadHireData();
}

async function syncHireFromLatestSalaryUpdate(candidateId, apiBase=candidatesApiBase()){
  if (!candidateId) return;
  try {
    // 1) updates y último
    const list   = await fetch(`${apiBase}/candidates/${candidateId}/salary_updates`).then(r=>r.json());
    const latest = pickLatestSalaryUpdate(list);
    if (!latest) return;

    // 2) hire actual
    const hire  = await fetch(`${apiBase}/candidates/${candidateId}/hire`).then(x=>x.json());

    // 3) modelo desde la API (fallback al pill si algo falla)
    let modelLower = '';
    try {
      const ho = await fetch(`${apiBase}/candidates/${candidateId}/hire_opportunity`).then(r=>r.json());
      modelLower = String(ho?.opp_model || '').toLowerCase();
    } catch {}
    if (!modelLower) {
      const txt = (document.getElementById('opp-model-pill')?.textContent || '').toLowerCase();
      if (txt.includes('staffing')) modelLower = 'staffing';
      else if (txt.includes('recruiting')) modelLower = 'recruiting';
    }

    // 4) números
    const latestSalary = Number(latest.salary);
    const latestFee    = Number(latest.fee);
    const hasLatestSalary = Number.isFinite(latestSalary);
    const hasLatestFee    = Number.isFinite(latestFee);

    const hireSalary   = Number(hire.employee_salary);
    const hireFee      = Number(hire.employee_fee);
    const hireRev      = Number(hire.employee_revenue);

    // 5) decidir qué setear
    const shouldSetSalary = hasLatestSalary && latestSalary !== hireSalary;

    // fee/revenue sólo para staffing; si no sabemos el modelo pero hay fee válido, lo aplicamos igual
    const isStaffing = (modelLower === 'staffing') || (!modelLower && hasLatestFee);

    let shouldSetFee = false, shouldSetRev = false, newRev = null;
    if (isStaffing) {
      if (hasLatestFee) shouldSetFee = latestFee !== hireFee;
      if (hasLatestSalary && hasLatestFee) {
        newRev = latestSalary + latestFee;
        if (Number.isFinite(newRev)) shouldSetRev = newRev !== hireRev;
      }
    }

    // 6) PATCH si hay algo por cambiar
if (shouldSetSalary || shouldSetFee || shouldSetRev) {
  // 🔑 Asegura opp_id para el backend
  const oppId = await ensureCurrentOppId(candidateId, apiBase); // <- usa apiBase

  const payload = { opportunity_id: oppId };
  if (shouldSetSalary) payload.employee_salary = latestSalary;
  if (isStaffing) {
    if (shouldSetFee) payload.employee_fee = latestFee;
    if (shouldSetRev && newRev != null) payload.employee_revenue = newRev;
  }

  console.debug('PATCH /hire payload →', payload);

  const r = await fetch(`${apiBase}/candidates/${candidateId}/hire`, { // <- usa apiBase
    method: 'PATCH',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify(payload)
  });

  if (!r.ok){
    const msg = await r.text().catch(()=> '');
    console.error('❌ PATCH /hire failed', r.status, msg);
    throw new Error(`PATCH /hire ${r.status}: ${msg}`);
  }
}


    // 7) refrescar UI si existe
    if (typeof window.loadHireData === 'function') window.loadHireData();
  } catch(e){
    console.warn('syncHireFromLatestSalaryUpdate failed', e);
  }
}



function normalizeDateForAPI(ymd) {
  const s = String(ymd || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; 
  return `${s}T12:00:00`;
}

const INACTIVE_EMAIL_TO = ['pgonzales@vintti.com', 'lara@vintti.com'];
const SEND_EMAIL_ENDPOINT = 'https://7m6mw95m8y.us-east-2.awsapprunner.com/send_email';
let candidateOverviewData = null;

function notifyCandidateInactiveEmail({
  candidateId,
  candidateName,
  clientName,
  roleName,
  endDate,
  opportunityId
}) {
  if (!endDate) return Promise.resolve();

  const displayName = (candidateName || '').trim() || `Candidate #${candidateId}`;
  const subject = `Inactive candidate – ${displayName}`;
  const detailRows = [
    { label: 'End date', value: endDate },
    { label: 'Client', value: clientName },
    { label: 'Role', value: roleName },
    { label: 'Opportunity ID', value: opportunityId }
  ].filter(item => item.value);

  const detailHtml = detailRows.length
    ? `<div style="background:#f5f7fa;border-radius:14px;padding:18px 20px;margin:0 0 20px;">
        ${detailRows.map(item => `<p style="margin:0 0 10px;font-size:15px;color:#111927;">
          <span style="font-weight:600;">${item.label}:</span> ${item.value}
        </p>`).join('')}
      </div>`
    : '';

  const htmlBody = `
    <div style="font-family:'Inter','Segoe UI',Arial,sans-serif;font-size:15px;line-height:1.65;color:#243B53;">
      <p style="margin:0 0 18px;font-size:16px;">Hi Lara,</p>
      <p style="margin:0 0 18px;">
        <strong>${displayName}</strong> has just been marked as
        <strong style="color:#b42318;">inactive</strong>.
      </p>
      ${detailHtml}
      <p style="margin:0 0 16px;">
        Please proceed with the <strong>billing adjustments</strong> and coordinate the
        <strong>laptop pickup</strong> with the client.
      </p>
      <p style="margin:0;font-size:14px;color:#52606d;">
        Thanks,<br/>
        <strong>Vintti Hub</strong>
      </p>
    </div>
  `.trim();

  return fetch(SEND_EMAIL_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: INACTIVE_EMAIL_TO,
      subject,
      body: htmlBody
    })
  })
  .then(res => {
    if (!res.ok) {
      return res.text().then(text => {
        throw new Error(`send_email failed ${res.status}: ${text}`);
      });
    }
    console.log(`📨 Notified Lara about inactive candidate ${candidateId}`);
  })
  .catch(err => console.error('❌ Failed to notify Lara about inactive candidate', err));
}

document.addEventListener("DOMContentLoaded", () => {

  // --- URL / Candidate id ---
  const urlParams   = new URLSearchParams(window.location.search);
  const candidateId = urlParams.get('id'); // ⚠️ NO hagas return todavía

  // --- AI Button / Client Version / Popup wiring (independiente de candidateId) ---
  const aiPopup   = document.getElementById('ai-popup');
  const aiClose   = document.getElementById('ai-close');
  // --- Tabs + visibilidad de pills (UNA sola implementación) ---
  const aiButton   = document.getElementById('ai-action-button');
  const clientBtn  = document.getElementById('client-version-btn');
  const talentDropBtn = document.getElementById('talent-drop-btn');

  function setActiveTab(tabId) {
    // pestañas
    document.querySelectorAll('.tab')
      .forEach(t => t.classList.toggle('active', t.dataset.tab === tabId));
    document.querySelectorAll('.tab-content')
      .forEach(c => c.classList.toggle('active', c.id === tabId));

    // cargas perezosas
    if (tabId === 'opportunities') window.loadOpportunitiesForCandidate?.();
    if (tabId === 'hire')          window.loadHireData?.();
    if (tabId === 'overview') {
      window.loadCVs?.();
      window.loadCandidateTests?.();
    }

    // pills
    const onResume = tabId === 'resume';
    // Se esconde la FILA entera, no sólo los pills de a uno. La fila vive en el flujo
    // del documento entre #overview y #resume, así que cualquier hijo visible aparece
    // flotando al fondo de la pestaña equivocada — le pasaba al badge "Seen by client",
    // que loadClientViewStats() inyecta acá y nadie apagaba.
    document.querySelector('.header-buttons-row')?.classList.toggle('hidden', !onResume);
    aiButton?.classList.toggle('hidden', !onResume);
    clientBtn?.classList.toggle('hidden', !onResume);
    talentDropBtn?.classList.toggle('hidden', !onResume);
  }

document.querySelectorAll('.tab').forEach(t => {
  t.addEventListener('click', () => setActiveTab(t.dataset.tab));
});

// estado inicial (respeta la marcada en el HTML)
setActiveTab(document.querySelector('.tab.active')?.dataset.tab || 'overview');


  // --- Abrir/cerrar popup AI ---
  aiButton?.addEventListener('click', () => aiPopup?.classList.remove('hidden'));
  aiClose?.addEventListener('click', () => aiPopup?.classList.add('hidden'));

  // --- AI popup: selector de vacante (target role) ---
  // El backend usa el opportunity_id para traer la job description real y
  // enfocar el CV a ese puesto. Sin selección, genera genérico.
  (function wireAiOpportunityPicker(){
    const sel     = document.getElementById('ai-opportunity');
    const note    = document.getElementById('ai-opportunity-note');
    const popupEl = document.getElementById('ai-popup');
    if (!sel) return;

    const GENERIC_NOTE = 'No vacancy selected — the resume will be generated generically.';
    let loaded  = false;
    let loading = null;

    const stageLabel = (opp) => {
      const raw = opp?.candidate_stage || opp?.opp_stage || '';
      const fmt = window.formatCandidatePipelineStage;
      return (typeof fmt === 'function') ? fmt(raw) : String(raw || '');
    };

    // El "#id" desambigua cuando el candidato está en dos batches del mismo
    // rol y cliente — pasa, y si no se ve, se elige la vacante equivocada.
    const optionLabel = (opp) => {
      const parts = [
        (opp.opp_position_name || 'Untitled position').trim(),
        (opp.client_name || '').trim(),
        stageLabel(opp)
      ].filter(Boolean);
      return `${parts.join(' · ')} (#${opp.opportunity_id})`;
    };

    // textContent, nunca innerHTML: estos datos vienen del backend.
    function paintNote(){
      if (!note) return;
      const opt = sel.options[sel.selectedIndex];
      if (!sel.value || !opt) { note.textContent = GENERIC_NOTE; return; }
      const client = opt.dataset.client ? ` at ${opt.dataset.client}` : '';
      note.textContent =
        `Tailoring this resume to “${opt.dataset.position || 'this vacancy'}”${client} ` +
        `(opportunity #${sel.value}). Its job description will be used.`;
    }

    function populate(){
      if (loaded)  return Promise.resolve();
      if (loading) return loading;

      sel.innerHTML = '<option value="">Loading opportunities…</option>';

      loading = fetchCandidateOpportunities(candidateId)
        .catch(err => { console.warn('⚠️ AI popup: could not load opportunities', err); return null; })
        .then(opps => {
          const failed = (opps === null);
          const list   = Array.isArray(opps) ? opps : [];

          sel.innerHTML = '';
          const generic = document.createElement('option');
          generic.value = '';
          generic.textContent = list.length
            ? 'None / generic CV'
            : (failed ? 'Could not load opportunities — generic CV'
                      : 'No opportunities yet — generic CV');
          sel.appendChild(generic);

          list.forEach(opp => {
            const o = document.createElement('option');
            o.value            = String(opp.opportunity_id);
            o.textContent      = optionLabel(opp);
            o.dataset.position = opp.opp_position_name || '';
            o.dataset.client   = opp.client_name || '';
            sel.appendChild(o);
          });

          // Preselección conservadora: sólo cuando no hay ambigüedad. Con 2+
          // vacantes y sin señal de hire queda en genérico — quien no elige
          // obtiene el resultado seguro, nunca un CV apuntado al cliente
          // equivocado en silencio.
          let preselect = '';
          if (list.length === 1) {
            preselect = String(list[0].opportunity_id);
          } else if (list.length > 1 && window.__currentOppId &&
                     list.some(o => String(o.opportunity_id) === String(window.__currentOppId))) {
            preselect = String(window.__currentOppId);
          }
          sel.value = preselect;

          loaded = !failed;   // si falló, reintenta la próxima vez que se abra
          paintNote();
        })
        .finally(() => { loading = null; });

      return loading;
    }

    sel.addEventListener('change', paintNote);
    aiButton?.addEventListener('click', () => { populate(); });
    if (popupEl && !popupEl.classList.contains('hidden')) populate();

    window.__aiOpportunity = {
      ensure: populate,
      id: () => { const v = (sel.value || '').trim(); return v ? Number(v) : null; },
      label: () => sel.options[sel.selectedIndex]?.textContent || '',
      reload: () => { loaded = false; return populate(); }
    };
  })();

  // --- LET'S GO (AI Assistant) ---
// --- Sustituye COMPLETO el bloque (function wireAiLetsGo(){...}) por:
(function wireAiGenerate(){
  const API_BASE =
  (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    ? 'http://127.0.0.1:5000'
    : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';
  const letsGoBtn =
    document.getElementById('ai-lets-go') ||
    document.getElementById('ai-submit') ||
    document.querySelector('#ai-popup [data-ai="lets-go"]') ||
    document.querySelector('#ai-popup .ai-lets-go') ||
    document.querySelector('#ai-popup button[type="submit"]');

  const aiPopup = document.getElementById('ai-popup');

  // 💬 Frases bonitas + loader
  const phrases = [
    "Las chicas lindas saben esperar 💅✨",
    "Gracias por tu paciencia, sos la mejor Vinttituta 💖👑",
    "Keep calm and deja que Vinttihub te lo solucione 😌🛠️",
    "Tranquila reina, tu CV está en buenas manos 📄👑",
    "Si esto fuera un casting de modelos, ya estarías contratada 😍",
    "Las Vinttitutas no se apuran, se hacen desear 💁‍♀️💫",
    "Generando algo genial para tu clientito ✨📤💌"
  ];
  let phraseIdx = 0;
  const loaderBox   = document.getElementById('resume-loader');         // <div id="resume-loader" class="hidden">
  const loaderLabel = document.getElementById('resume-loader-phrase');  // <div id="resume-loader-phrase"></div>
  let phraseTimer;

  function startResumeLoader(){
    if (!loaderBox || !loaderLabel) return;
    loaderBox.classList.remove('hidden');
    phraseIdx = 0;
    const tick = () => {
      loaderLabel.style.opacity = 0;
      setTimeout(() => {
        loaderLabel.textContent = phrases[phraseIdx];
        loaderLabel.style.opacity = 1;
        phraseIdx = (phraseIdx + 1) % phrases.length;
      }, 200);
    };
    tick();
    phraseTimer = setInterval(tick, 3000);
  }
  function stopResumeLoader(){
    if (!loaderBox) return;
    loaderBox.classList.add('hidden');
    if (phraseTimer) clearInterval(phraseTimer);
  }

  if (!letsGoBtn) {
    console.warn('AI Assistant: no se encontró el botón de generación');
    return;
  }

  // Enter en el popup = click
  aiPopup?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // Elegir una vacante con el teclado no debe disparar la generación.
    if ((e.target?.tagName || '').toUpperCase() === 'SELECT') return;
    e.preventDefault(); letsGoBtn.click();
  });

  const introLinkEl = document.getElementById('ai-intro-call-link');
  const introEl = document.getElementById('ai-intro-call-transcript');
  const deepDiveLinkEl = document.getElementById('ai-deep-dive-link');
  const deepDiveEl = document.getElementById('ai-deep-dive-transcript');
  const firstInterviewLinkEl = document.getElementById('ai-first-interview-link');
  const firstInterviewEl = document.getElementById('ai-first-interview-transcript');
  const commentsEl = document.getElementById('ai-comments');

  // Asegurar helper
  const ensureFn = window.Resume?.ensure || (typeof ensureResumeExists==='function' ? ensureResumeExists : async()=>true);

  // Reporte de cobertura de la JD (backend: utils/resume_coverage.py). Va arriba de la
  // pestaña Resume porque el popup se cierra al terminar. Sin vacante no viene nada y el
  // aviso se borra.
  function renderCoverageReport(cov) {
    const host = document.getElementById('resume');
    if (!host) return;
    host.querySelector('#ai-coverage-report')?.remove();
    if (!cov) return;
    const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const chips = (list) => (list || []).map((x) => `<span class="ai-cov-chip">${esc(x)}</span>`).join('');
    const box = document.createElement('div');
    box.id = 'ai-coverage-report';
    box.className = 'ai-coverage-report';
    let html = '<div class="ai-cov-head"><strong>JD must-haves in this CV</strong>'
      + '<button type="button" class="ai-cov-close" aria-label="Dismiss">×</button></div>';
    if (cov.covered?.length) {
      html += `<div class="ai-cov-row ai-cov-ok"><span class="ai-cov-label">✅ Covered</span>${chips(cov.covered)}</div>`;
    }
    if (cov.weak?.length) {
      html += `<div class="ai-cov-row ai-cov-weak"><span class="ai-cov-label">🟡 Weak evidence</span>${chips(cov.weak)}</div>`;
    }
    if (cov.not_in_sources?.length) {
      html += `<div class="ai-cov-row ai-cov-miss"><span class="ai-cov-label">⚠️ Not found in the sources</span>${chips(cov.not_in_sources)}</div>`
        + '<p class="ai-cov-hint">The CV does not claim these. If the candidate does have them, '
        + 'add the fact in "Do you want me to take something into account?" and generate again.</p>';
    }
    box.innerHTML = html;
    box.querySelector('.ai-cov-close')?.addEventListener('click', () => box.remove());
    host.prepend(box);
  }

  letsGoBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (!candidateId) return alert('Missing candidate id');

    const prev = letsGoBtn.textContent;
    letsGoBtn.disabled = true;
    letsGoBtn.textContent = 'Working…';
    startResumeLoader();

    try {
      // 1) crea resume si no existe
      await ensureFn();

      // 2) recolecta fuentes
      let linkedin_scrapper = '';
      let cv_pdf_scrapper   = '';
      const intro_call_link = (introLinkEl?.value || '').trim();
      const intro_call_transcript = (introEl?.value || '').trim();
      const deep_dive_link = (deepDiveLinkEl?.value || '').trim();
      const deep_dive_transcript = (deepDiveEl?.value || '').trim();
      const first_interview_link = (firstInterviewLinkEl?.value || '').trim();
      const first_interview_transcript = (firstInterviewEl?.value || '').trim();
      const notes = (commentsEl?.value || '').trim();

      // El selector se puebla al abrir el popup; esto sólo espera si se abrió
      // por otra vía o el fetch sigue en vuelo.
      try { await window.__aiOpportunity?.ensure?.(); } catch {}
      const opportunity_id = window.__aiOpportunity?.id?.() ?? null;

      let hasLinkedinUrl = false, hasAnyCvFile = false;

      try {
        const cand = await fetch(`${API_BASE}/candidates/${candidateId}`).then(r=>r.json());
        linkedin_scrapper = (cand.linkedin_scrapper || cand.coresignal_scrapper || '').trim();
        cv_pdf_scrapper = (cand.cv_pdf_scrapper || cand.affinda_scrapper || '').trim();
        hasLinkedinUrl = !!(cand.linkedin || '').trim();
      } catch {}
      try {
        const files = await fetch(`${API_BASE}/candidates/${candidateId}/cvs`).then(r=>r.json());
        hasAnyCvFile = Array.isArray(files) && files.length>0;
      } catch {}

      const hasAnySource = !!(
        linkedin_scrapper ||
        cv_pdf_scrapper ||
        intro_call_link ||
        intro_call_transcript ||
        deep_dive_link ||
        deep_dive_transcript ||
        first_interview_link ||
        first_interview_transcript ||
        hasLinkedinUrl ||
        hasAnyCvFile
      );
      if (!hasAnySource) {
        alert('Please add LinkedIn, CV, or call transcript info before generating.');
        return;
      }

      // 3) generar
      const resp = await fetch(`${API_BASE}/generate_resume_fields`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          candidate_id: candidateId,
          opportunity_id,          // null = CV genérico, sin JD
          linkedin_scrapper,
          cv_pdf_scrapper,
          intro_call_link,
          intro_call_transcript,
          deep_dive_link,
          deep_dive_transcript,
          first_interview_link,
          first_interview_transcript,
          notes
        })
      });
      if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(errText || 'Failed to generate resume');
      }
      const out = await resp.json();

      // 4) pintar + guardar con la API del resume
      if (window.Resume?.applyGenerated) {
        window.Resume.applyGenerated(out);
      }
      renderCoverageReport(out.coverage);

      // 5) UI: ir a Resume, cerrar popup
      if (typeof setActiveTab === 'function') setActiveTab('resume');
      aiPopup?.classList.add('hidden');

    } catch (err) {
      console.error('❌ AI generate failed', err);
      alert(err?.message || 'Something went wrong while generating the resume.');
    } finally {
      stopResumeLoader();
      letsGoBtn.disabled = false;
      letsGoBtn.textContent = prev;
    }
  });
})();
// --- STAR FLOWS: About / Education / Work / Tools --------------------------
(function wireStarFlows(){
  // Mismo auto-detect que wireAiGenerate: en local los ✨ de cada sección deben
  // pegarle al backend local, no a producción.
  const API_BASE =
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
      ? 'http://127.0.0.1:5000'
      : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';
  const cid = new URLSearchParams(location.search).get('id');

  // helpers tooltip
  function showStarTooltip(el, msg='Please use the AI Assistant button first.') {
    const tip = document.createElement('div');
    tip.className = 'star-tooltip';
    tip.textContent = msg;
    Object.assign(tip.style, {
      position:'absolute', zIndex:1000, background:'#111', color:'#fff',
      padding:'6px 10px', borderRadius:'8px', fontSize:'12px',
      whiteSpace:'nowrap', boxShadow:'0 2px 8px rgba(0,0,0,.2)'
    });
    const r = el.getBoundingClientRect();
    tip.style.left = `${r.left + window.scrollX}px`;
    tip.style.top  = `${r.bottom + 6 + window.scrollY}px`;
    document.body.appendChild(tip);
    el.__starTip = tip;
  }
  function hideStarTooltip(){ document.querySelectorAll('.star-tooltip').forEach(x=>x.remove()); }
// Antes había un HARD_DISABLED con popup-work/education/tools que sólo funcionaba
// a medias: disableStar usa stopPropagation, que NO frena a los otros listeners
// del mismo elemento, y gateStarsBySources le sacaba la clase después. Resultado:
// los botones abrían igual, por accidente. Ahora las 4 secciones tienen chat, así
// que se habilitan de forma explícita y la única inerte (Languages, sin endpoint)
// se marca en el HTML sin data-target.
function disableStar(btn, msg='Este botón está deshabilitado temporalmente.'){
  btn.classList.add('disabled-star','hard-disabled');
  btn.setAttribute('aria-disabled','true');
  const block = (e)=>{ e.preventDefault(); e.stopPropagation(); };
  btn.__block = block;
  btn.addEventListener('click', block);
  btn.addEventListener('mouseenter', ()=>showStarTooltip(btn, msg));
  btn.addEventListener('mouseleave', hideStarTooltip);
}
function enableStar(btn){
  // Nunca re-habilitar las hard
  if (btn.classList.contains('hard-disabled')) return;
  btn.classList.remove('disabled-star');
  btn.removeAttribute('aria-disabled');
  if (btn.__block){ btn.removeEventListener('click', btn.__block); btn.__block = null; }
}


  // abrir/cerrar popups
  document.querySelectorAll('.star-button[data-target]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{
      if (btn.classList.contains('disabled-star')) { e.preventDefault(); e.stopPropagation(); return; }
      const id = btn.getAttribute('data-target');
      const pop = document.getElementById(id);
      if (pop) pop.classList.remove('hidden');
    });
  });
  document.querySelectorAll('.star-popup .close-star-popup').forEach(x=>{
    x.addEventListener('click', ()=> x.closest('.star-popup')?.classList.add('hidden'));
  });
  document.querySelectorAll('.star-popup').forEach(pop=>{
    // En los chats .star-popup es el overlay y .star-chat-dialog el panel, así
    // que e.target === pop sólo ocurre al clickear el fondo. En los popups
    // viejos .star-popup ES el panel: ahí el click en su padding cerraba de más,
    // por eso se excluyen.
    if (!pop.classList.contains('star-chat')) return;
    pop.addEventListener('click', (e)=>{ if (e.target === pop) pop.classList.add('hidden'); });
  });
  document.addEventListener('keydown', (e)=>{
    if (e.key !== 'Escape') return;
    document.querySelectorAll('.star-popup.star-chat:not(.hidden)')
      .forEach(pop => pop.classList.add('hidden'));
  });

  // deshabilitar si faltan fuentes (linkedin/cv/affinda/coresignal/url)
  (async function gateStarsBySources(){
    try{
      const cand = await fetch(`${API_BASE}/candidates/${cid}`).then(r=>r.json());
      const hasAnySource =
        (cand.linkedin_scrapper && cand.linkedin_scrapper.trim()) ||
        (cand.cv_pdf_scrapper   && cand.cv_pdf_scrapper.trim())   ||
        (cand.affinda_scrapper  && cand.affinda_scrapper.trim())  ||
        (cand.coresignal_scrapper && cand.coresignal_scrapper.trim()) ||
        (cand.linkedin && cand.linkedin.trim());

      const allStars = document.querySelectorAll('.star-button');
      if (!hasAnySource){
        allStars.forEach(btn=>{
          btn.classList.add('disabled-star');
          const block = (e)=>{ e.preventDefault(); e.stopPropagation(); };
          btn.addEventListener('click', block);
          btn.addEventListener('mouseenter', ()=>showStarTooltip(btn, 'Please use the AI Assistant button first.'));
          btn.addEventListener('mouseleave', hideStarTooltip);
        });
      } else {
        allStars.forEach(btn=> btn.classList.remove('disabled-star'));
      }

      // Requisito extra para About: que exista fila en resume
      const aboutStar = document.getElementById('about-star-button');
      if (aboutStar){
        try{
          const r = await fetch(`${API_BASE}/resumes/${cid}`, { method:'GET' });
          if (!r.ok) throw 0;
          aboutStar.classList.remove('disabled-star');
        } catch {
          aboutStar.classList.add('disabled-star');
          const block = (e)=>{ e.preventDefault(); e.stopPropagation(); };
          aboutStar.addEventListener('click', block);
          aboutStar.addEventListener('mouseenter', ()=>showStarTooltip(aboutStar, 'Please complete resume first.'));
          aboutStar.addEventListener('mouseleave', hideStarTooltip);
        }
      }
    } catch(e){ console.warn('gateStarsBySources:', e); }
  })();

  // ---- Chat por sección ----------------------------------------------------
  // Cada popup EDITA su sección partiendo del estado actual + el historial de la
  // conversación. Es lo contrario del ✨ AI Assistant, que regenera el CV entero
  // desde las fuentes y pisa lo que había.
  const SECTION_CHATS = {
    'popup-about':     { field:'about',           endpoint:'/ai/improve_about',           label:'About' },
    'popup-work':      { field:'work_experience', endpoint:'/ai/improve_work_experience', label:'Work Experience' },
    'popup-education': { field:'education',       endpoint:'/ai/improve_education',       label:'Education' },
    'popup-tools':     { field:'tools',           endpoint:'/ai/improve_tools',           label:'Tools' },
  };
  const CHAT_TURN_LIMIT = 12;
  const undoSnapshots = {};   // field -> valor previo, para el botón Undo

  const chatKey  = (field) => `hx_cvchat_${cid}_${field}`;
  const logEl    = (popupId) => document.getElementById(`chatlog-${popupId.replace('popup-','')}`);

  function loadHistory(field){
    try {
      const raw = JSON.parse(localStorage.getItem(chatKey(field)) || '[]');
      return Array.isArray(raw) ? raw.slice(-CHAT_TURN_LIMIT) : [];
    } catch { return []; }
  }
  function saveHistory(field, turns){
    try { localStorage.setItem(chatKey(field), JSON.stringify(turns.slice(-CHAT_TURN_LIMIT))); }
    catch {}   // quota llena o storage bloqueado: el chat sigue andando en memoria
  }

  function bubble(text, kind){
    const el = document.createElement('div');
    el.className = `star-chat-msg is-${kind}`;
    el.textContent = text;              // textContent: nunca innerHTML con texto del modelo
    return el;
  }

  function renderChat(popupId){
    const cfg = SECTION_CHATS[popupId];
    const box = logEl(popupId);
    if (!cfg || !box) return;
    const turns = loadHistory(cfg.field);
    box.innerHTML = '';
    if (!turns.length){
      const empty = document.createElement('div');
      empty.className = 'star-chat-empty';
      empty.textContent = `Ask me to fix anything in ${cfg.label}. I keep the rest of the section untouched.`;
      box.appendChild(empty);
    } else {
      turns.forEach(t => box.appendChild(bubble(t.content, t.role === 'user' ? 'user' : 'ai')));
    }
    box.scrollTop = box.scrollHeight;

    const undoBtn = document.querySelector(`#${popupId} .star-chat-undo`);
    if (undoBtn) undoBtn.hidden = !(cfg.field in undoSnapshots);
  }

  // La vacante deja que el editor sepa para qué cliente es el CV ("priorizá lo
  // de FP&A"). Si el candidato no tiene oportunidad asociada, se manda null y el
  // backend trabaja sin ella.
  async function currentOpportunityId(){
    try {
      const fromPopup = window.__aiOpportunity?.id?.();
      if (fromPopup) return fromPopup;
    } catch {}
    try { return await ensureCurrentOppId(cid, API_BASE); }
    catch { return null; }
  }

  async function fetchSectionSnapshot(field){
    // El estado previo para poder deshacer. Si falla, se sigue igual: perder el
    // undo es molesto, bloquear la edición es peor.
    try {
      const r = await fetch(`${API_BASE}/resumes/${cid}`);
      if (!r.ok) return null;
      const data = await r.json();
      return data?.[field] ?? null;
    } catch { return null; }
  }

  async function sendChat(popupId){
    const cfg = SECTION_CHATS[popupId];
    if (!cfg) return;
    const ta = document.querySelector(`#${popupId} textarea`);
    const sendBtn = document.querySelector(`#${popupId} .generate-btn`);
    const box = logEl(popupId);
    const message = (ta?.value || '').trim();
    if (!message) { ta?.focus(); return; }
    // El botón deshabilitado no frena a Enter: sin esto dos envíos rápidos se
    // pisan y el segundo manda un historial desactualizado.
    if (sendBtn?.disabled) return;

    const history = loadHistory(cfg.field);        // turnos PREVIOS; el actual va aparte
    const turns = history.concat([{ role:'user', content: message }]);
    saveHistory(cfg.field, turns);
    renderChat(popupId);
    if (ta) ta.value = '';

    const pending = bubble('Working on it…', 'pending');
    box?.appendChild(pending);
    if (box) box.scrollTop = box.scrollHeight;
    if (sendBtn){ sendBtn.disabled = true; sendBtn.textContent = 'Working…'; }

    const [snapshot, opportunityId] = await Promise.all([
      fetchSectionSnapshot(cfg.field),
      currentOpportunityId(),
    ]);

    try {
      const res = await fetch(`${API_BASE}${cfg.endpoint}`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          candidate_id: cid, user_prompt: message, history,
          opportunity_id: opportunityId,
        })
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);

      const value = data[cfg.field];
      if (value === undefined || value === null) throw new Error('Empty response from the model.');

      if (snapshot !== null) undoSnapshots[cfg.field] = snapshot;
      window.Resume?.applyGenerated?.({ [cfg.field]: value });

      const summary = (data.summary || '').trim() || `Updated ${cfg.label}.`;
      pending.remove();
      saveHistory(cfg.field, turns.concat([{ role:'assistant', content: summary }]));
      renderChat(popupId);
    } catch(e){
      console.error(`${cfg.endpoint} failed`, e);
      pending.remove();
      box?.appendChild(bubble(`Couldn't apply that: ${e.message}. Your text is still in the box — try rephrasing.`, 'error'));
      if (ta) ta.value = message;      // no perder lo que escribió
      // El turno del usuario queda en el historial pero sin respuesta: lo sacamos
      // para que el próximo intento no arrastre un turno huérfano.
      saveHistory(cfg.field, history);
    } finally {
      if (sendBtn){ sendBtn.disabled = false; sendBtn.textContent = 'Send'; }
      if (box) box.scrollTop = box.scrollHeight;
    }
  }

  function undoChat(popupId){
    const cfg = SECTION_CHATS[popupId];
    if (!cfg || !(cfg.field in undoSnapshots)) return;
    window.Resume?.applyGenerated?.({ [cfg.field]: undoSnapshots[cfg.field] });
    delete undoSnapshots[cfg.field];
    const turns = loadHistory(cfg.field).concat([
      { role:'assistant', content:`↩ Reverted ${cfg.label} to the previous version.` }
    ]);
    saveHistory(cfg.field, turns);
    renderChat(popupId);
  }

  Object.keys(SECTION_CHATS).forEach(popupId => {
    const pop = document.getElementById(popupId);
    if (!pop) return;

    pop.querySelector('.generate-btn')?.addEventListener('click', () => sendChat(popupId));
    pop.querySelector('.star-chat-undo')?.addEventListener('click', () => undoChat(popupId));

    // Enter envía, Shift+Enter hace salto de línea.
    pop.querySelector('textarea')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey){ e.preventDefault(); sendChat(popupId); }
    });

    renderChat(popupId);
  });

  // Al abrir desde la estrella: repintar (puede haber historial de otra sesión)
  // y dejar el cursor listo para escribir.
  document.querySelectorAll('.star-button[data-target]').forEach(btn => {
    btn.addEventListener('click', () => {
      const popupId = btn.getAttribute('data-target');
      if (!SECTION_CHATS[popupId]) return;
      if (btn.classList.contains('disabled-star')) return;
      renderChat(popupId);
      setTimeout(() => document.querySelector(`#${popupId} textarea`)?.focus(), 30);
    });
  });
})();


  aiPopup?.addEventListener('click', (e) => {
    if (e.target === aiPopup) aiPopup.classList.add('hidden'); // click fuera cierra
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') aiPopup?.classList.add('hidden');
  });

  // ========================
  // A PARTIR DE AQUÍ, LO QUE SÍ REQUIERE candidateId
  // ========================
  if (!candidateId) {
    console.warn('No candidateId in URL; skipping data fetches.');
    return; // ya quedó todo el UI wiring arriba
  }

  // --- Helpers LinkedIn ---
function normalizeUrl(u) {
  let v = (u || '').trim();
  if (!v) return '';
  v = v.replace(/^\s*[-–—]+/, ''); // quita guiones/espacios iniciales
  v = v.replace(/\s+/g, '');      // quita espacios internos
  // si no tiene esquema, anteponer https:// (soporta "linkedin.com/..." también)
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v.replace(/^\/+/, '');
  return v;
}

function updateLinkedInUI(raw) {
  const openBtn = document.getElementById('linkedin-open-btn');
  const fld     = document.getElementById('field-linkedin');
  const url     = normalizeUrl(raw);

  // Muestra el texto en el field
  if (fld) fld.innerText = (raw || '').trim() || '—';

  // Configura botón "Open"
  if (!openBtn) return;
  if (url && /^https?:\/\//i.test(url)) {
    openBtn.href = url;
    openBtn.style.display   = 'inline-flex';
    openBtn.style.visibility= 'visible';
    openBtn.style.opacity   = 1;
    openBtn.onclick = (e) => { e.preventDefault(); window.open(url, '_blank'); };
  } else {
    openBtn.style.display = 'none';
  }
}

  // Tema
  document.documentElement.setAttribute('data-theme', 'light');
  if (!candidateId) return;

  // --- Helpers de UI ---
  function showTooltip(input, message) {
    if (document.querySelector('.input-tooltip')) return;
    const tooltip = document.createElement('div');
    tooltip.className = 'input-tooltip';
    tooltip.textContent = message;

    const rect = input.getBoundingClientRect();
    Object.assign(tooltip.style, {
      position: 'absolute',
      left: `${rect.left + window.scrollX}px`,
      top: `${rect.bottom + 5 + window.scrollY}px`,
      backgroundColor: '#333',
      color: '#fff',
      padding: '6px 10px',
      borderRadius: '6px',
      fontSize: '13px',
      zIndex: 1000,
      boxShadow: '0 2px 6px rgba(0,0,0,0.2)',
      pointerEvents: 'none'
    });
    document.body.appendChild(tooltip);
  }
  function hideTooltip() {
    const tooltip = document.querySelector('.input-tooltip');
    if (tooltip) tooltip.remove();
  }
  const CD_US_STATES = [
    { code: 'AL', name: 'Alabama' },
    { code: 'AK', name: 'Alaska' },
    { code: 'AZ', name: 'Arizona' },
    { code: 'AR', name: 'Arkansas' },
    { code: 'CA', name: 'California' },
    { code: 'CO', name: 'Colorado' },
    { code: 'CT', name: 'Connecticut' },
    { code: 'DE', name: 'Delaware' },
    { code: 'FL', name: 'Florida' },
    { code: 'GA', name: 'Georgia' },
    { code: 'HI', name: 'Hawaii' },
    { code: 'ID', name: 'Idaho' },
    { code: 'IL', name: 'Illinois' },
    { code: 'IN', name: 'Indiana' },
    { code: 'IA', name: 'Iowa' },
    { code: 'KS', name: 'Kansas' },
    { code: 'KY', name: 'Kentucky' },
    { code: 'LA', name: 'Louisiana' },
    { code: 'ME', name: 'Maine' },
    { code: 'MD', name: 'Maryland' },
    { code: 'MA', name: 'Massachusetts' },
    { code: 'MI', name: 'Michigan' },
    { code: 'MN', name: 'Minnesota' },
    { code: 'MS', name: 'Mississippi' },
    { code: 'MO', name: 'Missouri' },
    { code: 'MT', name: 'Montana' },
    { code: 'NE', name: 'Nebraska' },
    { code: 'NV', name: 'Nevada' },
    { code: 'NH', name: 'New Hampshire' },
    { code: 'NJ', name: 'New Jersey' },
    { code: 'NM', name: 'New Mexico' },
    { code: 'NY', name: 'New York' },
    { code: 'NC', name: 'North Carolina' },
    { code: 'ND', name: 'North Dakota' },
    { code: 'OH', name: 'Ohio' },
    { code: 'OK', name: 'Oklahoma' },
    { code: 'OR', name: 'Oregon' },
    { code: 'PA', name: 'Pennsylvania' },
    { code: 'RI', name: 'Rhode Island' },
    { code: 'SC', name: 'South Carolina' },
    { code: 'SD', name: 'South Dakota' },
    { code: 'TN', name: 'Tennessee' },
    { code: 'TX', name: 'Texas' },
    { code: 'UT', name: 'Utah' },
    { code: 'VT', name: 'Vermont' },
    { code: 'VA', name: 'Virginia' },
    { code: 'WA', name: 'Washington' },
    { code: 'WV', name: 'West Virginia' },
    { code: 'WI', name: 'Wisconsin' },
    { code: 'WY', name: 'Wyoming' },
    { code: 'DC', name: 'District of Columbia' }
  ];
  const CD_US_STATE_MAP = CD_US_STATES.reduce((acc, entry) => {
    acc[entry.code] = entry.name;
    return acc;
  }, {});
  const CD_US_STATE_LABEL_TO_CODE = CD_US_STATES.reduce((acc, entry) => {
    const label = `${entry.name} (${entry.code})`.toLowerCase();
    acc[label] = entry.code;
    acc[entry.code.toLowerCase()] = entry.code;
    return acc;
  }, {});
  const CD_USA_STATE_REGEX = /^USA\s+([A-Z]{2})$/i;
  const WORLD_COUNTRIES = [
    { name: 'Afghanistan', code: 'AF' },
    { name: 'Albania', code: 'AL' },
    { name: 'Algeria', code: 'DZ' },
    { name: 'Andorra', code: 'AD' },
    { name: 'Angola', code: 'AO' },
    { name: 'Antigua and Barbuda', code: 'AG' },
    { name: 'Argentina', code: 'AR' },
    { name: 'Armenia', code: 'AM' },
    { name: 'Australia', code: 'AU' },
    { name: 'Austria', code: 'AT' },
    { name: 'Azerbaijan', code: 'AZ' },
    { name: 'Bahamas', code: 'BS' },
    { name: 'Bahrain', code: 'BH' },
    { name: 'Bangladesh', code: 'BD' },
    { name: 'Barbados', code: 'BB' },
    { name: 'Belarus', code: 'BY' },
    { name: 'Belgium', code: 'BE' },
    { name: 'Belize', code: 'BZ' },
    { name: 'Benin', code: 'BJ' },
    { name: 'Bhutan', code: 'BT' },
    { name: 'Bolivia', code: 'BO' },
    { name: 'Bosnia and Herzegovina', code: 'BA' },
    { name: 'Botswana', code: 'BW' },
    { name: 'Brazil', code: 'BR' },
    { name: 'Brunei', code: 'BN' },
    { name: 'Bulgaria', code: 'BG' },
    { name: 'Burkina Faso', code: 'BF' },
    { name: 'Burundi', code: 'BI' },
    { name: 'Cabo Verde', code: 'CV' },
    { name: 'Cambodia', code: 'KH' },
    { name: 'Cameroon', code: 'CM' },
    { name: 'Canada', code: 'CA' },
    { name: 'Central African Republic', code: 'CF' },
    { name: 'Chad', code: 'TD' },
    { name: 'Chile', code: 'CL' },
    { name: 'China', code: 'CN' },
    { name: 'Colombia', code: 'CO' },
    { name: 'Comoros', code: 'KM' },
    { name: 'Congo', code: 'CG' },
    { name: 'Costa Rica', code: 'CR' },
    { name: "Cote d'Ivoire", code: 'CI' },
    { name: 'Croatia', code: 'HR' },
    { name: 'Cuba', code: 'CU' },
    { name: 'Cyprus', code: 'CY' },
    { name: 'Czechia', code: 'CZ' },
    { name: 'Democratic Republic of the Congo', code: 'CD' },
    { name: 'Denmark', code: 'DK' },
    { name: 'Djibouti', code: 'DJ' },
    { name: 'Dominica', code: 'DM' },
    { name: 'Dominican Republic', code: 'DO' },
    { name: 'Ecuador', code: 'EC' },
    { name: 'Egypt', code: 'EG' },
    { name: 'El Salvador', code: 'SV' },
    { name: 'Equatorial Guinea', code: 'GQ' },
    { name: 'Eritrea', code: 'ER' },
    { name: 'Estonia', code: 'EE' },
    { name: 'Eswatini', code: 'SZ' },
    { name: 'Ethiopia', code: 'ET' },
    { name: 'Fiji', code: 'FJ' },
    { name: 'Finland', code: 'FI' },
    { name: 'France', code: 'FR' },
    { name: 'Gabon', code: 'GA' },
    { name: 'Gambia', code: 'GM' },
    { name: 'Georgia', code: 'GE' },
    { name: 'Germany', code: 'DE' },
    { name: 'Ghana', code: 'GH' },
    { name: 'Greece', code: 'GR' },
    { name: 'Grenada', code: 'GD' },
    { name: 'Guatemala', code: 'GT' },
    { name: 'Guinea', code: 'GN' },
    { name: 'Guinea-Bissau', code: 'GW' },
    { name: 'Guyana', code: 'GY' },
    { name: 'Haiti', code: 'HT' },
    { name: 'Honduras', code: 'HN' },
    { name: 'Hungary', code: 'HU' },
    { name: 'Iceland', code: 'IS' },
    { name: 'India', code: 'IN' },
    { name: 'Indonesia', code: 'ID' },
    { name: 'Iran', code: 'IR' },
    { name: 'Iraq', code: 'IQ' },
    { name: 'Ireland', code: 'IE' },
    { name: 'Israel', code: 'IL' },
    { name: 'Italy', code: 'IT' },
    { name: 'Jamaica', code: 'JM' },
    { name: 'Japan', code: 'JP' },
    { name: 'Jordan', code: 'JO' },
    { name: 'Kazakhstan', code: 'KZ' },
    { name: 'Kenya', code: 'KE' },
    { name: 'Kiribati', code: 'KI' },
    { name: 'Kuwait', code: 'KW' },
    { name: 'Kyrgyzstan', code: 'KG' },
    { name: 'Laos', code: 'LA' },
    { name: 'Latvia', code: 'LV' },
    { name: 'Lebanon', code: 'LB' },
    { name: 'Lesotho', code: 'LS' },
    { name: 'Liberia', code: 'LR' },
    { name: 'Libya', code: 'LY' },
    { name: 'Liechtenstein', code: 'LI' },
    { name: 'Lithuania', code: 'LT' },
    { name: 'Luxembourg', code: 'LU' },
    { name: 'Madagascar', code: 'MG' },
    { name: 'Malawi', code: 'MW' },
    { name: 'Malaysia', code: 'MY' },
    { name: 'Maldives', code: 'MV' },
    { name: 'Mali', code: 'ML' },
    { name: 'Malta', code: 'MT' },
    { name: 'Marshall Islands', code: 'MH' },
    { name: 'Mauritania', code: 'MR' },
    { name: 'Mauritius', code: 'MU' },
    { name: 'Mexico', code: 'MX' },
    { name: 'Micronesia', code: 'FM' },
    { name: 'Moldova', code: 'MD' },
    { name: 'Monaco', code: 'MC' },
    { name: 'Mongolia', code: 'MN' },
    { name: 'Montenegro', code: 'ME' },
    { name: 'Morocco', code: 'MA' },
    { name: 'Mozambique', code: 'MZ' },
    { name: 'Myanmar', code: 'MM' },
    { name: 'Namibia', code: 'NA' },
    { name: 'Nauru', code: 'NR' },
    { name: 'Nepal', code: 'NP' },
    { name: 'Netherlands', code: 'NL' },
    { name: 'New Zealand', code: 'NZ' },
    { name: 'Nicaragua', code: 'NI' },
    { name: 'Niger', code: 'NE' },
    { name: 'Nigeria', code: 'NG' },
    { name: 'North Korea', code: 'KP' },
    { name: 'North Macedonia', code: 'MK' },
    { name: 'Norway', code: 'NO' },
    { name: 'Oman', code: 'OM' },
    { name: 'Pakistan', code: 'PK' },
    { name: 'Palau', code: 'PW' },
    { name: 'Palestine', code: 'PS' },
    { name: 'Panama', code: 'PA' },
    { name: 'Papua New Guinea', code: 'PG' },
    { name: 'Paraguay', code: 'PY' },
    { name: 'Peru', code: 'PE' },
    { name: 'Philippines', code: 'PH' },
    { name: 'Poland', code: 'PL' },
    { name: 'Portugal', code: 'PT' },
    { name: 'Qatar', code: 'QA' },
    { name: 'Romania', code: 'RO' },
    { name: 'Russia', code: 'RU' },
    { name: 'Rwanda', code: 'RW' },
    { name: 'Saint Kitts and Nevis', code: 'KN' },
    { name: 'Saint Lucia', code: 'LC' },
    { name: 'Saint Vincent and the Grenadines', code: 'VC' },
    { name: 'Samoa', code: 'WS' },
    { name: 'San Marino', code: 'SM' },
    { name: 'Sao Tome and Principe', code: 'ST' },
    { name: 'Saudi Arabia', code: 'SA' },
    { name: 'Senegal', code: 'SN' },
    { name: 'Serbia', code: 'RS' },
    { name: 'Seychelles', code: 'SC' },
    { name: 'Sierra Leone', code: 'SL' },
    { name: 'Singapore', code: 'SG' },
    { name: 'Slovakia', code: 'SK' },
    { name: 'Slovenia', code: 'SI' },
    { name: 'Solomon Islands', code: 'SB' },
    { name: 'Somalia', code: 'SO' },
    { name: 'South Africa', code: 'ZA' },
    { name: 'South Korea', code: 'KR' },
    { name: 'South Sudan', code: 'SS' },
    { name: 'Spain', code: 'ES' },
    { name: 'Sri Lanka', code: 'LK' },
    { name: 'Sudan', code: 'SD' },
    { name: 'Suriname', code: 'SR' },
    { name: 'Sweden', code: 'SE' },
    { name: 'Switzerland', code: 'CH' },
    { name: 'Syria', code: 'SY' },
    { name: 'Taiwan', code: 'TW' },
    { name: 'Tajikistan', code: 'TJ' },
    { name: 'Tanzania', code: 'TZ' },
    { name: 'Thailand', code: 'TH' },
    { name: 'Timor-Leste', code: 'TL' },
    { name: 'Togo', code: 'TG' },
    { name: 'Tonga', code: 'TO' },
    { name: 'Trinidad and Tobago', code: 'TT' },
    { name: 'Tunisia', code: 'TN' },
    { name: 'Turkey', code: 'TR' },
    { name: 'Turkmenistan', code: 'TM' },
    { name: 'Tuvalu', code: 'TV' },
    { name: 'Uganda', code: 'UG' },
    { name: 'Ukraine', code: 'UA' },
    { name: 'United Arab Emirates', code: 'AE' },
    { name: 'United Kingdom', code: 'GB' },
    { name: 'United States', code: 'US' },
    { name: 'Uruguay', code: 'UY' },
    { name: 'Uzbekistan', code: 'UZ' },
    { name: 'Vanuatu', code: 'VU' },
    { name: 'Vatican City', code: 'VA' },
    { name: 'Venezuela', code: 'VE' },
    { name: 'Vietnam', code: 'VN' },
    { name: 'Yemen', code: 'YE' },
    { name: 'Zambia', code: 'ZM' },
    { name: 'Zimbabwe', code: 'ZW' }
  ];
  const COUNTRY_CODE_BY_NAME = WORLD_COUNTRIES.reduce((acc, item) => {
    acc[item.name] = item.code;
    return acc;
  }, {});
  const WORLD_COUNTRY_NAMES = WORLD_COUNTRIES.map((item) => item.name);

  function getCountryFlag(countryName) {
    const base = normalizeCountryKey(countryName);
    const code = COUNTRY_CODE_BY_NAME[base];
    if (!code) return '';
    return code
      .toUpperCase()
      .replace(/[A-Z]/g, (char) => String.fromCodePoint(127397 + char.charCodeAt(0)));
  }

  function renderCountryOptions(selectEl, countries, selectedValue) {
    if (!selectEl) return;
    const list = countries.slice();
    if (selectedValue && !list.includes(selectedValue)) {
      list.unshift(selectedValue);
    }
    const fragment = document.createDocumentFragment();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '—';
    fragment.appendChild(placeholder);

    if (!list.length) {
      const emptyOption = document.createElement('option');
      emptyOption.value = '';
      emptyOption.textContent = 'No countries match';
      emptyOption.disabled = true;
      fragment.appendChild(emptyOption);
    } else {
      list.forEach((country) => {
        const option = document.createElement('option');
        option.value = country;
        const flag = getCountryFlag(country);
        option.textContent = flag ? `${flag} ${country}` : country;
        fragment.appendChild(option);
      });
    }

    selectEl.innerHTML = '';
    selectEl.appendChild(fragment);
  }

  function normalizeCountryKey(country){
    const value = (country || '').trim();
    if (!value) return '';
    const match = CD_USA_STATE_REGEX.exec(value);
    if (match) return 'United States';
    if (value.toUpperCase() === 'USA') return 'United States';
    return value;
  }

  function extractUsStateCode(country){
    const match = CD_USA_STATE_REGEX.exec(country || '');
    return match ? match[1].toUpperCase() : '';
  }

  function formatCountryDisplay(country){
    if (!country) return '—';
    const code = extractUsStateCode(country);
    if (code) {
    const name = CD_US_STATE_MAP[code] || code;
      return `USA · ${name} (${code})`;
    }
    return country;
  }

  function resolveUsStateCodeFromInput(value){
    if (!value) return '';
    const normalized = value.trim().toLowerCase();
    if (CD_US_STATE_LABEL_TO_CODE[normalized]) return CD_US_STATE_LABEL_TO_CODE[normalized];
    const direct = value.trim().toUpperCase();
    if (CD_US_STATE_MAP[direct]) return direct;
    const match = /\(([A-Z]{2})\)\s*$/.exec(value.trim());
    if (match) {
      const code = match[1].toUpperCase();
      if (CD_US_STATE_MAP[code]) return code;
    }
    return '';
  }

  function getFlagEmoji(countryName) {
    return getCountryFlag(countryName);
  }

  function setUsStateInputValue(inputEl, code) {
    if (!inputEl) return;
    const label = code && CD_US_STATE_MAP[code] ? `${CD_US_STATE_MAP[code]} (${code})` : '';
    inputEl.value = label;
    inputEl.dataset.code = code || '';
  }

  function populateUsStatesDatalist(listEl) {
    if (!listEl) return;
    listEl.innerHTML = '';
    CD_US_STATES.forEach(state => {
      const option = document.createElement('option');
      option.value = `${state.name} (${state.code})`;
      option.dataset.code = state.code;
      listEl.appendChild(option);
    });
  }

  function buildCountryPayload(baseCountry, stateInput) {
    if (normalizeCountryKey(baseCountry) === 'United States') {
      const code = resolveUsStateCodeFromInput(stateInput?.value || '');
      if (!code) return null;
      return `USA ${code}`;
    }
    return baseCountry || '';
  }

  function toggleUsStateField(countryValue, fieldEl, inputEl) {
    if (!fieldEl) return;
    const shouldShow = normalizeCountryKey(countryValue) === 'United States';
    fieldEl.classList.toggle('hidden', !shouldShow);
    if (!shouldShow && inputEl) {
      setUsStateInputValue(inputEl, '');
      inputEl.classList.remove('input-error');
    }
  }

  // --- Patch helpers (Hire) ---
async function patchHireFields(fields = {}, options = {}) {
  if (!candidateId) return;
  const entries = Object.entries(fields || {}).filter(([, value]) => value !== undefined);
  if (!entries.length) return;
  const referenceFieldNames = new Set([
    'reference_1_name',
    'reference_1_position',
    'reference_1_phone',
    'reference_1_email',
    'reference_1_linkedin',
    'reference_2_name',
    'reference_2_position',
    'reference_2_phone',
    'reference_2_email',
    'reference_2_linkedin',
  ]);

  const oppId = await ensureCurrentOppId(candidateId);  // 🔑
  const payload = entries.reduce(
    (acc, [key, value]) => {
      acc[key] = value;
      return acc;
    },
    { opportunity_id: oppId }
  );

  const r = await fetch(`${candidatesApiBase()}/candidates/${candidateId}/hire`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!r.ok) {
    const t = await r.text().catch(() => '');
    console.error('PATCH /hire failed', r.status, t);
    alert('We couldn’t save this field. Please try again.');
    return;
  }
  const result = await r.json().catch(() => ({}));
  if (entries.every(([key]) => referenceFieldNames.has(key))) {
    if (result && result.updated === false) {
      if (!window.__hireReferenceSaveWarningShown) {
        window.__hireReferenceSaveWarningShown = true;
        console.warn('PATCH /hire did not update reference fields. The deployed backend may need the reference-field changes and DB migration.', { payload, result });
      }
    }
    return;
  }
  if (options.skipReload) return;
  if (typeof window.loadHireData === 'function') window.loadHireData();
}

window.patchHireFields = patchHireFields;
window.updateHireField = function(field, value, options = {}) {
  return patchHireFields({ [field]: value }, options);
};

async function captureInactiveMetadataFromModal({ candidateName, clientName, roleName } = {}) {
  if (typeof window.openInactiveInfoModal !== 'function') return null;
  try {
    const modalResult = await window.openInactiveInfoModal({
      candidateName,
      clientName,
      roleName
    });
    if (!modalResult) return null;

    const trimmedComments = modalResult.comments?.trim();
    const normalizedComments = trimmedComments ? trimmedComments : null;
    await patchHireFields({
      inactive_reason: modalResult.reason,
      inactive_comments: normalizedComments,
      inactive_vinttierror: Boolean(modalResult.vinttiError)
    });
    if (typeof showCuteToast === 'function') {
      showCuteToast('Offboarding info saved ✅');
    }
    return {
      reason: modalResult.reason,
      comments: normalizedComments,
      vinttiError: Boolean(modalResult.vinttiError)
    };
  } catch (err) {
    console.error('❌ Failed to store inactive metadata', err);
    alert('We saved the end date but could not store the offboarding info. Please try again.');
    return null;
  }
}

  // --- Restore Hire dates con <input type="date"> nativo ---
  (function restoreHireDates() {
    const hostStart = document.getElementById('hire-start-picker');
    const hostEnd   = document.getElementById('hire-end-picker');

    // Montar inputs nativos si no existen
    if (hostStart && !hostStart.querySelector('input[type="date"]')) {
      hostStart.innerHTML = '<input type="date" id="hire-start-date" />';
    }
    if (hostEnd && !hostEnd.querySelector('input[type="date"]')) {
      hostEnd.innerHTML = '<input type="date" id="hire-end-date" />';
    }

    const startInp = document.getElementById('hire-start-date');
    const endInp   = document.getElementById('hire-end-date');
    if (endInp) {
      endInp.dataset.previousEndDate = endInp.value || '';
    }

    // ⬅️ cuando cambia START_DATE → guardar start_date normal
    if (startInp) {
      startInp.addEventListener('change', async () => {
        const ymd = startInp.value || '';

        await updateHireField(
          'start_date',
          ymd ? normalizeDateForAPI(ymd) : ''
        );
      });
    }

    // ⬅️ cuando cambia END_DATE → guardar end_date y carga_inactive_date
    if (endInp) {
      endInp.addEventListener('change', async () => {
        const ymd = endInp.value || '';
        const prevValue = endInp.dataset.previousEndDate || '';
        const shouldNotify = !prevValue && !!ymd;
        const normalizedEndDate = ymd ? normalizeDateForAPI(ymd) : '';

        const clientName =
          candidateOverviewData?.account_name ||
          candidateOverviewData?.client_name ||
          candidateOverviewData?.account ||
          '';
        const roleName =
          candidateOverviewData?.opp_position_name ||
          candidateOverviewData?.current_position ||
          candidateOverviewData?.title ||
          '';
        const candidateName = candidateOverviewData?.name;

        const persistEndDateFields = async () => {
          await updateHireField('end_date', normalizedEndDate);
          if (ymd) {
            const today = todayYmd();
            await updateHireField('carga_inactive', normalizeDateForAPI(today));
          } else {
            await updateHireField('carga_inactive', '');
          }
        };

        try {
          if (shouldNotify) {
            // El motivo es opcional ("I'll do it later" / se carga después desde
            // el popup de status): cerrar el modal NO puede descartar la baja ni
            // frenar el mail de churn, que era lo que pasaba antes.
            await captureInactiveMetadataFromModal({
              candidateName,
              clientName,
              roleName
            });
          }

          await persistEndDateFields();

          if (shouldNotify) {
            let oppIdForEmail = null;
            try {
              oppIdForEmail = await ensureCurrentOppId(candidateId);
            } catch (err) {
              console.error('Missing opportunity_id while preparing inactive email', err);
            }

            await notifyCandidateInactiveEmail({
              candidateId,
              candidateName,
              clientName,
              roleName,
              endDate: ymd,
              opportunityId: oppIdForEmail
            });
          }

          endInp.dataset.previousEndDate = ymd;
        } catch (err) {
          console.error('Failed to process hire end date change', err);
          endInp.value = prevValue;
          endInp.dataset.previousEndDate = prevValue;
        }
      });
    }
  })();

  // --- Overview: cargar datos del candidato ---
  fetch(`${candidatesApiBase()}/candidates/${candidateId}`)
    .then(r => r.json())
    .then(data => {
      candidateOverviewData = data;
      window.__referenceFeedbackSubmittedRefs = parseSubmittedReferenceFeedbackFromNotes(data.references_notes || '');
      hireReferenceFields.forEach(([id, field]) => {
        const input = document.getElementById(id);
        if (input && input !== document.activeElement) input.value = data[field] || '';
      });
      const candidateReferenceOverviewValues = extractReferenceOverviewValues(data);
      renderReferenceOverview(candidateReferenceOverviewValues);
      loadReferenceFeedbackRequests(window.__currentOppId).catch(console.error);
      if (!hasAnyReferenceOverviewValue(candidateReferenceOverviewValues)) {
        loadCandidateReferenceOverviewFallback().catch(console.error);
      }
      const isBlacklisted = Boolean(data && data.is_blacklisted);
      if (typeof window.__applyBlacklistState === 'function') {
        window.__applyBlacklistState({
          is_blacklisted: isBlacklisted,
          blacklist_id: data && data.blacklist_id ? data.blacklist_id : null
        });
      } else {
        const statusText = document.getElementById('blacklist-status-text');
        if (statusText) {
          statusText.textContent = isBlacklisted
            ? 'Candidate is currently blacklisted.'
            : 'Candidate is not blacklisted.';
          statusText.style.display = 'block';
        }
      }


      updateLinkedInUI(data.linkedin || '');
      // === Address & DNI (tabla candidates, pestaña Hire) ===
      const hireAddressInput = document.getElementById('hire-address');
      const hireDniInput     = document.getElementById('hire-dni');
      const API_CANDIDATES   = candidatesApiBase();   // detecta localhost; antes iba siempre a producción
      const timezoneSelect = document.getElementById('timezoneSelect');
      const timezoneTrigger = document.getElementById('timezoneTrigger');
      const timezoneTriggerLabel = document.getElementById('timezoneTriggerLabel');
      const timezoneDropdown = document.getElementById('timezoneDropdown');
      const timezoneInputs = timezoneSelect ? Array.from(timezoneSelect.querySelectorAll('input[type="checkbox"]')) : [];
      const parseTimezoneValue = (value) => (value || '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      const formatTimezoneLabel = (values) => {
        if (!values.length) return 'Select timezones';
        if (values.length === 1) return values[0];
        return `${values.length} selected`;
      };
      const setDropdownOpen = (isOpen) => {
        if (!timezoneDropdown || !timezoneTrigger) return;
        timezoneDropdown.hidden = !isOpen;
        timezoneTrigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      };

      if (timezoneSelect && timezoneTrigger && timezoneDropdown) {
        const selections = new Set(parseTimezoneValue(data.timezone));
        timezoneInputs.forEach((input) => {
          input.checked = selections.has(input.value);
        });
        if (timezoneTriggerLabel) {
          const selected = timezoneInputs.filter((input) => input.checked).map((input) => input.value);
          timezoneTriggerLabel.textContent = formatTimezoneLabel(selected);
        }

        timezoneTrigger.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          setDropdownOpen(timezoneDropdown.hidden);
        });

        timezoneDropdown.addEventListener('change', () => {
          const selected = timezoneInputs.filter((input) => input.checked).map((input) => input.value);
          if (timezoneTriggerLabel) {
            timezoneTriggerLabel.textContent = formatTimezoneLabel(selected);
          }
          const payload = selected.length ? selected.join(', ') : null;
          fetch(`${API_CANDIDATES}/candidates/${candidateId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timezone: payload })
          });
        });

        document.addEventListener('click', (event) => {
          if (!timezoneSelect.contains(event.target)) {
            setDropdownOpen(false);
          }
        });
      }

      // Pre-cargar valores desde candidates.address y candidates.dni
      if (hireAddressInput) {
        hireAddressInput.value = data.address || '';
        hireAddressInput.addEventListener('blur', () => {
          const val = hireAddressInput.value.trim();
          fetch(`${API_CANDIDATES}/candidates/${candidateId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ address: val || null })
          });
        });
      }

      if (hireDniInput) {
        if (data.dni !== undefined && data.dni !== null) {
          hireDniInput.value = data.dni;
        }
        hireDniInput.addEventListener('blur', () => {
          const raw = hireDniInput.value.trim();

          fetch(`${API_CANDIDATES}/candidates/${candidateId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dni: raw || null })
          });
        });
      }

      const ownComputerToggle = document.getElementById('own-computer-toggle');
      if (ownComputerToggle) {
        ownComputerToggle.checked = Boolean(data.compu_propia);
        ownComputerToggle.addEventListener('change', () => {
          fetch(`${API_CANDIDATES}/candidates/${candidateId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ compu_propia: ownComputerToggle.checked })
          });
        });
      }
      // Mapeo de campos (overview)
      const overviewFields = {
        'field-name': 'name',
        'field-phone': 'phone',
        'field-email': 'email',
        'field-english-level': 'english_level',
        'field-salary-range': 'salary_range',
        'field-linkedin':      'linkedin',  
      };
            // === WhatsApp (simple como en la tabla) =========================
      const waBtn   = document.getElementById('wa-btn-overview');
      const phoneEl = document.getElementById('field-phone');

      // helper: solo dígitos
      function onlyDigits(s){ return String(s||'').replace(/\D/g, ''); }

function paintWaBtn(){
  if (!waBtn || !phoneEl) return;
  const digits = (phoneEl.innerText || '').replace(/\D/g, '');
  if (digits) {
    waBtn.classList.add('is-visible');
    waBtn.onclick = (e) => {
      e.stopPropagation();
      window.open(`https://wa.me/${digits}`, '_blank');
    };
  } else {
    waBtn.classList.remove('is-visible');
    waBtn.onclick = null;
  }
}

      // refrescar cuando editen el teléfono (tu blur ya hace PATCH)
      phoneEl.addEventListener('blur', paintWaBtn);
      paintWaBtn();
      Object.entries(overviewFields).forEach(([elementId, fieldName]) => {
        const el = document.getElementById(elementId);
        if (!el) return;

        const value = data[fieldName];
        if (el.tagName === 'SELECT') {
          if (value) el.value = value;
          el.addEventListener('change', () => {
            fetch(`${candidatesApiBase()}/candidates/${candidateId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ [fieldName]: el.value })
            });
          });
        } else {
          if (value) el.innerText = value;
          if (value) el.innerText = value;
          el.contentEditable = "true";
          // Último valor guardado: si el backend frena un duplicado, el campo vuelve acá.
          el.dataset.saved = value || '';
          el.addEventListener('blur', async () => {
            const updated = el.innerText.trim();

            // Si este field es LinkedIn, refresca botón + normaliza visualmente
            if (fieldName === 'linkedin') {
              updateLinkedInUI(updated);
            }

            try {
              const res = await fetch(`${candidatesApiBase()}/candidates/${candidateId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ [fieldName]: updated })
              });
              if (res.status === 409) {
                // Email / teléfono / LinkedIn que ya tiene otro candidato: no se guardó.
                const body = await res.json().catch(() => ({}));
                const other = body?.candidate || {};
                const label = { email: 'email', phone: 'phone', linkedin: 'LinkedIn' }[fieldName] || fieldName;
                alert(`⚠️ This ${label} already belongs to ${other.name || 'another candidate'} (#${other.candidate_id ?? '?'}). It was not saved.`);
                const previous = el.dataset.saved || '';
                el.innerText = previous;
                if (fieldName === 'linkedin') updateLinkedInUI(previous);
                if (fieldName === 'phone') paintWaBtn();
                return;
              }
              if (res.ok) el.dataset.saved = updated;
            } catch (err) {
              console.error(`Error saving ${fieldName}:`, err);
            }
          });
        }
      });

      // País → bandera
      const countrySelect = document.getElementById('field-country');
      const countrySearchInput = document.getElementById('country-search');
      const countryFlagSpan = document.getElementById('country-flag');
      const usStateField = document.getElementById('us-state-field');
      const usStateInput = document.getElementById('us-state-input');
      const usStateList = document.getElementById('us-states-list');
      populateUsStatesDatalist(usStateList);

      const initialBaseCountry = normalizeCountryKey(data.country || '');
      const initialStateCode = extractUsStateCode(data.country);
      const setCountrySelectExpanded = (expanded, visibleCount = 8) => {
        if (!countrySelect) return;
        if (expanded) {
          countrySelect.size = Math.max(4, Math.min(visibleCount, 8));
          countrySelect.classList.add('country-select--expanded');
        } else {
          countrySelect.size = 1;
          countrySelect.classList.remove('country-select--expanded');
        }
      };
      const renderCountriesForTerm = (term = '') => {
        if (!countrySelect) return;
        const normalized = term.trim().toLowerCase();
        const matches = normalized
          ? WORLD_COUNTRY_NAMES.filter((country) => country.toLowerCase().includes(normalized))
          : WORLD_COUNTRY_NAMES.slice();
        const selectedValue = countrySelect.value || initialBaseCountry;
        renderCountryOptions(countrySelect, matches, selectedValue);
        if (selectedValue) {
          countrySelect.value = selectedValue;
        }
        const shouldExpand = countrySearchInput
          && (document.activeElement === countrySearchInput || (countrySearchInput.value || '').trim());
        if (shouldExpand) {
          setCountrySelectExpanded(true, matches.length + 1);
        }
      };

      renderCountriesForTerm('');
      if (countrySearchInput) {
        countrySearchInput.addEventListener('focus', () => {
          renderCountriesForTerm(countrySearchInput.value);
        });
        countrySearchInput.addEventListener('input', (event) => {
          renderCountriesForTerm(event.target.value);
        });
        countrySearchInput.addEventListener('blur', () => {
          setTimeout(() => {
            if (document.activeElement !== countrySelect) {
              setCountrySelectExpanded(false);
            }
          }, 0);
        });
      }
      if (countrySelect) {
        countrySelect.value = initialBaseCountry;
        countrySelect.addEventListener('change', () => {
          setCountrySelectExpanded(false);
        });
        countrySelect.addEventListener('blur', () => {
          setCountrySelectExpanded(false);
        });
      }
      if (usStateInput) {
        setUsStateInputValue(usStateInput, initialStateCode);
      }
      toggleUsStateField(initialBaseCountry, usStateField, usStateInput);
      if (countryFlagSpan) {
        countryFlagSpan.textContent = getFlagEmoji(data.country || initialBaseCountry);
      }

      const persistCountryValue = (requireState = false) => {
        if (!countrySelect) return;
        const payloadValue = buildCountryPayload(countrySelect.value, usStateInput);
        if (payloadValue === null) {
          if (requireState && usStateInput) {
            usStateInput.classList.add('input-error');
            if (usStateInput.reportValidity) {
              usStateInput.setCustomValidity('Select a valid state for United States');
              usStateInput.reportValidity();
            }
          }
          return;
        }
        if (usStateInput) {
          usStateInput.classList.remove('input-error');
          if (usStateInput.setCustomValidity) usStateInput.setCustomValidity('');
        }
        fetch(`${candidatesApiBase()}/candidates/${candidateId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ country: payloadValue })
        });
        if (countryFlagSpan) countryFlagSpan.textContent = getFlagEmoji(payloadValue || countrySelect.value);
      };

      if (countrySelect) {
        countrySelect.addEventListener('change', () => {
          toggleUsStateField(countrySelect.value, usStateField, usStateInput);
          if (normalizeCountryKey(countrySelect.value) !== 'United States') {
            persistCountryValue(false);
          }
        });
      }
      if (usStateInput) {
        usStateInput.addEventListener('input', () => {
          usStateInput.dataset.code = resolveUsStateCodeFromInput(usStateInput.value) || '';
        });
        usStateInput.addEventListener('change', () => {
          if (normalizeCountryKey(countrySelect?.value || '') === 'United States') {
            persistCountryValue(false);
          }
        });
        usStateInput.addEventListener('blur', () => {
          if (normalizeCountryKey(countrySelect?.value || '') === 'United States') {
            persistCountryValue(true);
          }
        });
      }

      // LinkedIn (limpio + abrir)
      const openBtn = document.getElementById('linkedin-open-btn');
      let linkedinUrl = (data.linkedin || '').trim().replace(/^[-–—\s]+/, '');
      if (openBtn) {
        if (linkedinUrl.startsWith('www')) linkedinUrl = 'https://' + linkedinUrl;
        if (/^https?:\/\//i.test(linkedinUrl)) {
          openBtn.href = linkedinUrl;
          openBtn.style.display = 'inline-flex';
          openBtn.style.visibility = 'visible';
          openBtn.style.opacity = 1;
          openBtn.onclick = (e) => { e.preventDefault(); window.open(linkedinUrl, '_blank'); };
        } else {
          openBtn.style.display = 'none';
        }
      }

      const richFactory = window.RichComments && typeof window.RichComments.enhance === 'function';
      const ensureCandidatePatch = (field, value) => {
        if (!candidateId) return;
        const payloadValue = value === undefined || value === null ? '' : value;
        fetch(`${candidatesApiBase()}/candidates/${candidateId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [field]: payloadValue })
        }).catch((err) => console.warn(`Failed to update ${field}`, err));
      };

      // Campos que también completa la nube desde la entrevista (función hub-ficha, Lara 23-dic-2026).
      // 1) Solo se guardan si la persona los cambió: antes se guardaban al salir del campo aunque
      //    no hubiera cambios, y la pantalla vieja pisaba lo que había agregado la nube.
      // 2) Al entrar al campo se trae el valor actual del Hub.
      // 3) Si al guardar el Hub tiene algo nuevo arriba (lo que agregó la nube), se conserva.
      const fetchCandidateField = async (field) => {
        try {
          const res = await fetch(`${candidatesApiBase()}/candidates/${candidateId}`);
          if (!res.ok) return null;
          const fresh = await res.json();
          return fresh && typeof fresh === 'object' ? (fresh[field] || '') : null;
        } catch (err) {
          return null;
        }
      };
      const guardCloudField = (field, { read, write, separator }) => {
        const state = { raw: data[field] || '', shown: read() };
        const remember = (raw) => { state.raw = raw; state.shown = read(); };
        return {
          async onFocus() {
            if (!candidateId) return;
            const fresh = await fetchCandidateField(field);
            if (fresh === null || fresh === state.raw || read() !== state.shown) return;
            write(fresh);
            remember(fresh);
          },
          async onBlur() {
            const typed = read();
            if (typed === state.shown) return;
            let finalValue = typed;
            const fresh = await fetchCandidateField(field);
            if (fresh !== null && fresh !== state.raw && fresh.endsWith(state.raw)) {
              const added = fresh.slice(0, fresh.length - state.raw.length);
              finalValue = state.raw ? added + typed : (typed ? fresh + separator + typed : fresh);
              write(finalValue);
            }
            ensureCandidatePatch(field, finalValue);
            remember(finalValue);
          },
        };
      };
      const guardRichEditor = (id, field, placeholder) => {
        let guard = null;
        const editor = window.RichComments.enhance(id, {
          placeholder,
          onBlur: () => { if (guard) guard.onBlur(); }
        });
        if (!editor) return;
        editor.setHTML(data[field] || '');
        guard = guardCloudField(field, {
          read: () => editor.getHTML(),
          write: (html) => editor.setHTML(html),
          separator: ''
        });
        editor.editor.addEventListener('focus', () => guard.onFocus());
      };
      const guardPlainInput = (input, field) => {
        if (!input) return;
        input.value = data[field] || '';
        const guard = guardCloudField(field, {
          read: () => input.value.trim(),
          write: (text) => { input.value = text; },
          separator: '\n\n'
        });
        input.addEventListener('focus', () => guard.onFocus());
        input.addEventListener('blur', () => guard.onBlur());
      };

      if (richFactory) {
        guardRichEditor('redFlags', 'red_flags', 'No red flags');
        guardRichEditor('comments', 'comments', 'No comments');

        const processErrorEditor = window.RichComments.enhance('processError', {
          placeholder: 'No process errors',
          onBlur: (html) => ensureCandidatePatch('process_error', html)
        });
        if (processErrorEditor) processErrorEditor.setHTML(data.process_error || '');
      } else {
        const plainFields = { redFlags: 'red_flags', comments: 'comments', processError: 'process_error' };
        Object.entries(plainFields).forEach(([id, field]) => {
          const ta = document.getElementById(id);
          if (!ta) return;
          ta.value = data[field] || '';
          ta.addEventListener('blur', () => {
            ensureCandidatePatch(field, ta.value.trim());
          });
        });
      }

      guardPlainInput(document.getElementById('other-process'), 'other_process');
      guardPlainInput(document.getElementById('vacations'), 'vacations');

      const usaNationalityInput = document.getElementById('usa-nationality');
      if (usaNationalityInput) {
        usaNationalityInput.checked = Boolean(data.usa_nationality);
        usaNationalityInput.addEventListener('change', () => {
          ensureCandidatePatch('usa_nationality', usaNationalityInput.checked);
        });
      }

      const quickbooksInput = document.getElementById('quickbooks');
      if (quickbooksInput) {
        quickbooksInput.checked = Boolean(data.quickbooks);
        quickbooksInput.addEventListener('change', () => {
          ensureCandidatePatch('quickbooks', quickbooksInput.checked);
        });
      }

      // Otros metadatos
      const by = document.getElementById("field-created-by");
      const at = document.getElementById("field-created-at");
      if (by) by.textContent = data.created_by || '—';
      if (at) at.textContent = data.created_at ? new Date(data.created_at).toLocaleString() : '—';
      // --- Normalizador ligero (igual a lo que ya usabas) ---
function normalizeLinkedinUrl(u) {
  let v = (u || '').trim();
  v = v.replace(/^\s*[-–—]+/, ''); // quita guiones al inicio
  v = v.replace(/\s+/g, '');       // quita espacios internos
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v.replace(/^\/+/, '');
  return v;
}

// --- Guard central para decidir si correr Coresignal ---
function shouldSyncCoresignal(candidate, candidateId) {
  // 1) Misma condición que tu JS anterior:
  const hasCore = !!(candidate.coresignal_scrapper && candidate.coresignal_scrapper.trim());
  if (hasCore) return false;

  const linkedinUrl = normalizeLinkedinUrl(candidate.linkedin);
  const looksLinkedin = /^https?:\/\/(?:www\.)?[\w.-]*linkedin\.com\/.+/i.test(linkedinUrl);
  if (!looksLinkedin) return false;

  // 2) Deduplicado opcional (evita múltiples POST en segundos/minutos):
  const key = `coresignal:sync:${candidateId}`;
  const last = Number(localStorage.getItem(key) || 0);
  const FIVE_MIN = 5 * 60 * 1000;
  if (Date.now() - last < FIVE_MIN) return false;          // ya lo intentaste hace <5min
  if (window.__coreSyncInFlight) return false;             // ya hay una llamada en curso

  return { linkedinUrl, storeKey: key };
}

// --- Uso: idéntico a tu flujo de Overview ---
const gate = shouldSyncCoresignal(data, candidateId);
if (gate) {
  window.__coreSyncInFlight = true;
  fetch(`${candidatesApiBase()}/coresignal/candidates/${candidateId}/sync`, {
    method: 'POST'
  })
  .then(async (r) => {
    let payload;
    try { payload = await r.json(); } catch { payload = await r.text(); }
    console.log('🔄 Coresignal sync:', { ok: r.ok, status: r.status, payload });
  })
  .catch(e => console.warn('⚠️ Coresignal sync failed', e))
  .finally(() => {
    window.__coreSyncInFlight = false;
    try { localStorage.setItem(gate.storeKey, String(Date.now())); } catch {}
  });
}
function renderEquipmentChips(items){
  const host = document.getElementById('equipments-chips');
  if (!host) return;
  host.innerHTML = '';
  const arr = Array.isArray(items) ? items : (items ? [items] : []);
  if (!arr.length) { host.textContent = '—'; return; }

  arr.forEach(val => {
    const chip = document.createElement('span');
    chip.className = 'chip equip-chip';
    const emoji = equipmentEmoji(val);
    chip.textContent = `${emoji} ${val}`;
    host.appendChild(chip);
  });
}

async function loadEquipmentsForCandidate(cid){
  try{
    const r = await fetch(`${candidatesApiBase()}/candidates/${cid}/equipments`);
    const data = await r.json();
    renderEquipmentChips(data);
  } catch(e){
    console.warn('equipments load failed', e);
  }
}
// Equipments: chips + link "Details"
loadEquipmentsForCandidate(candidateId);
const eqLink = document.getElementById('equipments-details-link');
if (eqLink) eqLink.href = `equipments.html?candidate_id=${encodeURIComponent(candidateId)}`;
function wireRichToolbar(toolbarId){
  const tb = document.getElementById(toolbarId);
  if (!tb || tb.__wired) return;
  tb.__wired = true;

  tb.querySelectorAll('button[data-command]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const targetId = btn.getAttribute('data-target');
      const cmd = btn.getAttribute('data-command');
      const target = document.getElementById(targetId);
      if (!target) return;
      target.focus();
      document.execCommand(cmd, false, null);
    });
  });
}
// === Candidate success: cargar, toolbar, guardar ===
wireRichToolbar('candidate-succes-toolbar');

const successDiv = document.getElementById('candidate-succes');
if (successDiv) {
  successDiv.innerHTML = (data.candidate_succes || '');

  // Guardar al salir de foco
  successDiv.addEventListener('blur', () => {
    const html = successDiv.innerHTML.trim();
    fetch(`${candidatesApiBase()}/candidates/${candidateId}`, {
      method: 'PATCH',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ candidate_succes: html })
    });
  });

  // Sanea estilos pegados: ya tienes un listener global para contenteditable;
  // con eso alcanzaría. Si quieres, re-aplicas el mismo estilo aquí.
}

    })
    .catch(err => console.error('❌ Error fetching candidate:', err));

  // Ocultar pestaña Hire si no está contratado
  fetch(`${candidatesApiBase()}/candidates/${candidateId}/is_hired`)
    .then(res => res.json())
  .then(d => {
    const hireTab = document.querySelector('.tab[data-tab="hire"]');
    const hireContent = document.getElementById('hire');
    if (!d.is_hired) {
      if (hireTab) hireTab.style.display = 'none';
      if (hireContent) hireContent.style.display = 'none';
      return;
    }
    loadHireData();
  });


  // Go Back
  const goBackButton = document.getElementById('goBackButton');
  if (goBackButton) {
    goBackButton.addEventListener('click', () => {
      if (document.referrer) window.history.back();
      else window.location.href = '/';
    });
  }

  // --- Salary Updates (Hire) ---
(function salaryUpdatesSection(){
  const API = candidatesApiBase();
  const cid = new URLSearchParams(location.search).get('id');

  const box   = document.getElementById('salary-updates-box');
  const open  = document.getElementById('add-salary-update');
  const popup = document.getElementById('salary-update-popup');
  const save  = document.getElementById('save-salary-update');
  const close = document.getElementById('close-salary-update');
  const salIn = document.getElementById('update-salary');
  const feeIn = document.getElementById('update-fee');
  const dateIn= document.getElementById('update-date');

  if (!cid) return;

  // —— helper: formatea "YYYY-MM-DD" sin usar new Date() (evita TZ shi
function formatDateHumanES(isoLike){
  if (!isoLike) return '';
  const ymd = String(isoLike).slice(0, 10); // "YYYY-MM-DD"
  const [y, m, d] = ymd.split('-').map(n => Number(n));
  if (!y || !m || !d) return ymd;
  const meses = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  return `${String(d).padStart(2,'0')} ${meses[m - 1]} ${y}`;
}



  async function loadSalaryUpdates(){
    if (!box) return;
    const r = await fetch(`${API}/candidates/${cid}/salary_updates`);
    const data = await r.json();

    box.innerHTML = '';
    const header = document.createElement('div');
    header.className = 'salary-entry';
    header.style.fontWeight = 'bold';
    header.innerHTML = `<span>Salary</span><span>Fee</span><span>Date</span><span></span>`;
    box.appendChild(header);

    (data || []).forEach(up => {
      const row = document.createElement('div');
      row.className = 'salary-entry';
      const d = (window.formatDateHumanES ? window.formatDateHumanES(up.date) : formatDateHumanES(up.date));
      row.innerHTML = `
        <span>$${Number.isInteger(Number(up.salary)) ? Number(up.salary) : Number(up.salary).toFixed(2)}</span>
        <span>${up.fee != null ? '$'+up.fee : ''}</span>
        <span>${d}</span>
        <button class="delete-salary-update" data-id="${up.update_id}">🗑️</button>
      `;
      box.appendChild(row);
    });

    // borrar
box.querySelectorAll('.delete-salary-update').forEach(btn=>{
  btn.addEventListener('click', async ()=>{
    const id = btn.dataset.id;
    await fetch(`${API}/salary_updates/${id}`, { method:'DELETE' });
    await loadSalaryUpdates();
    await syncHireFromLatestSalaryUpdate(cid, API); // <-- asegura que el HIRE refleje el nuevo “último”
  });
});

  }
  window.loadSalaryUpdates = loadSalaryUpdates;

  // abrir
  if (open && popup){
    open.addEventListener('click', () => {
      popup.classList.remove('hidden');

      // ocultar Fee si el modelo es Recruiting
      const modelText = document.getElementById('opp-model-pill')?.textContent?.toLowerCase() || '';
      const isRecruiting = modelText.includes('recruiting');
      const labels = popup.querySelectorAll('label');
      const feeLabel = labels[1]; // 2° label es "Fee ($)" en tu HTML
      if (feeLabel && feeIn){
        feeLabel.style.display = isRecruiting ? 'none' : '';
        feeIn.style.display    = isRecruiting ? 'none' : '';
      }
    });
  }

  // ❌ cerrar con la X
  function wireSalaryPopupClose(){
    if (!close || !popup) return;
    close.addEventListener('click', ()=> popup.classList.add('hidden'));
    // opcional: Esc para cerrar
    document.addEventListener('keydown', (e)=>{
      if (!popup.classList.contains('hidden') && e.key === 'Escape'){
        popup.classList.add('hidden');
      }
    });
  }
  wireSalaryPopupClose();

  // guardar
if (save){
  save.addEventListener('click', async () => {
    const salary = parseFloat(salIn?.value || '');
    const fee    = parseFloat(feeIn?.value || '');
    const date   = dateIn?.value; // "YYYY-MM-DD"

    const isRecruiting = (document.getElementById('opp-model-pill')?.textContent || '')
                          .toLowerCase().includes('recruiting');

    if (!date || isNaN(salary) || (!isRecruiting && (feeIn?.value === '' || isNaN(fee)))){
      return alert('Please fill all required fields');
    }

    const body = {
      date,
      salary: Number.isFinite(salary) ? Number(salary) : 0,
      // manda fee siempre; 0 en recruiting o si no hay valor
      fee: (!isRecruiting && Number.isFinite(fee)) ? Number(fee) : 0
    };

    await fetch(`${API}/candidates/${cid}/salary_updates`, {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify(body)
    });

    // reset + refresco de la lista
    popup?.classList.add('hidden');
    if (salIn)  salIn.value  = '';
    if (feeIn)  feeIn.value  = '';
    if (dateIn) dateIn.value = '';
    await loadSalaryUpdates();

    // ⬇️ NUEVO: sincroniza Hire con el último update y refresca UI
    await syncHireFromLatestSalaryUpdate(cid, API);
  });
}

  // primera carga si estás en Hire, o deja expuesto window.loadSalaryUpdates()
  if (document.querySelector('.tab.active')?.dataset.tab === 'hire') {
    loadSalaryUpdates();
  }
  // ✅ Resignation & References (check_hr_lead) — estado inicial desde BD
// ✅ Estado inicial del checkbox desde BD (autónomo)
(async function loadResigRefInitial(){
  const check = document.getElementById('resig-ref-check');
  if (!check) return;

  const API  = candidatesApiBase();
  const cid  = new URLSearchParams(window.location.search).get('id');
  if (!cid) return;

  try {
    const r = await fetch(`${API}/candidates/${cid}`);
    if (!r.ok) throw 0;
    const row = await r.json();
    const raw = row?.check_hr_lead;

    // normalización flexible → booleano
    const initial = (typeof raw === 'boolean')
      ? raw
      : /^(1|y|yes|true|✓|\[v\])$/i.test(String(raw ?? '').trim());

    check.checked = !!initial;

    // References filled (Second Interview): mismo GET, otra columna.
    const refs = document.getElementById('references-filled-check');
    if (refs) refs.checked = row?.references_filled === true;

    // Contacted via (Apriora / WhatsApp): mismo GET.
    document.querySelectorAll('#contact-channel-block input[data-field]').forEach(el => {
      el.checked = row?.[el.dataset.field] === true;
    });
  } catch(e) {
    console.warn('No se pudo leer check_hr_lead inicial', e);
  }
})();

})(); 

  // Los mails de CV review linkean a #resume para caer directo en la pestaña del CV,
  // que es donde se hacen los cambios que pidió el sales lead.
  const _hashTab = (window.location.hash || '').replace('#', '');
  if (/^[a-z][a-z0-9_-]*$/i.test(_hashTab) && _hashTab !== 'hire') {
    document.querySelector(`.tab[data-tab="${_hashTab}"]`)?.click();
  }

  // Si llegaste con #hire desde Close Win → mensaje
  if (window.location.hash === '#hire') {
    const hireTab = document.querySelector('.tab[data-tab="hire"]');
    hireTab?.click();
    if (localStorage.getItem('fromCloseWin') === 'true') {
      localStorage.removeItem('fromCloseWin');
      const msg = document.createElement('div');
      msg.className = 'apple-hire-notice';
      msg.textContent = 'Now please complete the Hire fields';
      document.body.appendChild(msg);
      setTimeout(() => msg.remove(), 6000);
    }
  }

  // --- Wire Hire inputs básicos ---
const hireWorkingSchedule = document.getElementById('hire-working-schedule');
const hirePTO = document.getElementById('hire-pto');
const hireComputer = document.getElementById('hire-computer');
const hirePerks = document.getElementById('hire-extraperks');
const hireSalary = document.getElementById('hire-salary');
const hireFee = document.getElementById('hire-fee');
const hireRevenue = document.getElementById('hire-revenue');
const hirePriceType = document.getElementById('hire-price-type');
const hireGuarantee = document.getElementById('hire-guarantee');
const hireSetupFee = document.getElementById('hire-setup-fee');
const referencesDiv = document.getElementById('hire-references');
const hireReferenceFields = [
  ['hire-reference-1-name', 'reference_1_name'],
  ['hire-reference-1-position', 'reference_1_position'],
  ['hire-reference-1-company', 'reference_1_company'],
  ['hire-reference-1-phone', 'reference_1_phone'],
  ['hire-reference-1-email', 'reference_1_email'],
  ['hire-reference-1-linkedin', 'reference_1_linkedin'],
  ['hire-reference-2-name', 'reference_2_name'],
  ['hire-reference-2-position', 'reference_2_position'],
  ['hire-reference-2-company', 'reference_2_company'],
  ['hire-reference-2-phone', 'reference_2_phone'],
  ['hire-reference-2-email', 'reference_2_email'],
  ['hire-reference-2-linkedin', 'reference_2_linkedin'],
];

function escapeReferenceHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

function stripStructuredReferencesHtml(html = '') {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html || '';
  wrapper.querySelectorAll('[data-structured-references="true"]').forEach((node) => node.remove());
  return wrapper.innerHTML.trim();
}

function buildStructuredReferencesHtml() {
  const values = Object.fromEntries(hireReferenceFields.map(([id, field]) => [
    field,
    document.getElementById(id)?.value?.trim() || ''
  ]));
  const hasAnyValue = Object.values(values).some(Boolean);
  if (!hasAnyValue) return '';

  const linesFor = (idx) => {
    const prefix = `reference_${idx}`;
    const fields = [
      ['Name', `${prefix}_name`],
      ['Position', `${prefix}_position`],
      ['Company', `${prefix}_company`],
      ['Phone', `${prefix}_phone`],
      ['Email', `${prefix}_email`],
      ['LinkedIn', `${prefix}_linkedin`],
    ];
    if (!fields.some(([, field]) => values[field])) return '';
    return `
      <p>
        <strong>Reference ${idx}</strong><br>
        ${fields.map(([label, field]) => (
          `<span data-reference-field="${field}"><strong>${label}:</strong> ${escapeReferenceHtml(values[field] || '-')}</span>`
        )).join('<br>')}
      </p>
    `;
  };

  return `<div data-structured-references="true">${linesFor(1)}${linesFor(2)}</div>`;
}

function mergeStructuredReferencesIntoNotes() {
  if (!referencesDiv) return '';
  const manualNotes = stripStructuredReferencesHtml(referencesDiv.innerHTML);
  const structuredReferences = buildStructuredReferencesHtml();
  const merged = [structuredReferences, manualNotes].filter(Boolean).join('<br>');
  referencesDiv.innerHTML = merged;
  return merged;
}

function parseStructuredReferencesFromNotes(html = '') {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html || '';
  const values = {};
  wrapper.querySelectorAll('[data-reference-field]').forEach((node) => {
    const field = node.getAttribute('data-reference-field');
    const raw = (node.textContent || '').replace(/^[^:]+:\s*/, '').trim();
    values[field] = raw === '-' ? '' : raw;
  });
  return values;
}

function normalizeReferenceLink(value) {
  const clean = String(value || '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  return `https://${clean.replace(/^\/+/, '')}`;
}

window.__referenceFeedbackRequests = {};
window.__currentReferenceOverviewValues = {};
window.__referenceFeedbackDraft = null;
window.__referenceFeedbackSubmittedRefs = new Set();
const REFERENCE_DELETE_ALLOWED_EMAILS = new Set([
  'agostina@vintti.com',
  'lara@vintti.com',
  'pgonzales@vintti.com',
]);

function referenceFeedbackStorageKey(opportunityId = null) {
  return `reference_feedback_requests:${candidateId}:${opportunityId || 'latest'}`;
}

function encodeReferenceFeedbackPayload(payload) {
  return btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
}

function decodeReferenceFeedbackPayload(value) {
  try {
    return JSON.parse(decodeURIComponent(escape(atob(value))));
  } catch {
    return null;
  }
}

function getStoredReferenceFeedbackRequests(opportunityId = null) {
  try {
    const raw = localStorage.getItem(referenceFeedbackStorageKey(opportunityId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function setStoredReferenceFeedbackRequests(requests, opportunityId = null) {
  try {
    localStorage.setItem(referenceFeedbackStorageKey(opportunityId), JSON.stringify(requests || {}));
  } catch {}
}

function parseSubmittedReferenceFeedbackFromNotes(html = '') {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html || '';
  const submitted = new Set();
  wrapper.querySelectorAll('[data-reference-feedback-section]').forEach((node) => {
    const refNum = Number(node.getAttribute('data-reference-feedback-section'));
    if (Number.isFinite(refNum)) submitted.add(refNum);
  });
  return submitted;
}

function extractReferenceOverviewValues(source = {}) {
  return {
    reference_1_name: source.reference_1_name || '',
    reference_1_position: source.reference_1_position || '',
    reference_1_company: source.reference_1_company || '',
    reference_1_phone: source.reference_1_phone || '',
    reference_1_email: source.reference_1_email || '',
    reference_1_linkedin: source.reference_1_linkedin || '',
    reference_2_name: source.reference_2_name || '',
    reference_2_position: source.reference_2_position || '',
    reference_2_company: source.reference_2_company || '',
    reference_2_phone: source.reference_2_phone || '',
    reference_2_email: source.reference_2_email || '',
    reference_2_linkedin: source.reference_2_linkedin || '',
  };
}

function hasAnyReferenceOverviewValue(values = {}) {
  return Object.values(values || {}).some((value) => String(value || '').trim());
}

async function loadCandidateReferenceOverviewFallback() {
  try {
    const url = new URL(`${REFERENCE_API_BASE}/public/candidate_references/context`);
    url.searchParams.set('candidate_id', candidateId);
    if (window.__currentOppId) url.searchParams.set('opportunity_id', window.__currentOppId);
    const res = await fetch(url.toString());
    if (!res.ok) return;
    const data = await res.json();
    const refs = extractReferenceOverviewValues(data?.references || {});
    if (!hasAnyReferenceOverviewValue(refs)) return;

    hireReferenceFields.forEach(([id, field]) => {
      const input = document.getElementById(id);
      if (input && input !== document.activeElement && !String(input.value || '').trim()) {
        input.value = refs[field] || '';
      }
    });

    renderReferenceOverview({
      ...(window.__currentReferenceOverviewValues || {}),
      ...refs,
    });
  } catch (err) {
    console.warn('Unable to load candidate reference overview fallback', err);
  }
}

function getCandidateDisplayName() {
  const current = (document.getElementById('field-name')?.textContent || '').trim();
  return current && current !== '—' ? current : 'the candidate';
}

function getReferenceValuesFromForm(idx) {
  const prefix = `hire-reference-${idx}`;
  return {
    reference_number: idx,
    reference_name: document.getElementById(`${prefix}-name`)?.value?.trim() || '',
    reference_position: document.getElementById(`${prefix}-position`)?.value?.trim() || '',
    reference_company: document.getElementById(`${prefix}-company`)?.value?.trim() || '',
    reference_phone: document.getElementById(`${prefix}-phone`)?.value?.trim() || '',
    reference_email: document.getElementById(`${prefix}-email`)?.value?.trim() || '',
    reference_linkedin: document.getElementById(`${prefix}-linkedin`)?.value?.trim() || '',
  };
}

// Preguntas extra por área del puesto. El dropdown del builder inyecta el set
// del área elegida sobre las preguntas base; cambiar de área saca las anteriores
// y pone las nuevas, así nunca quedan mezcladas dos áreas.
const REFERENCE_AREA_QUESTIONS = {
  design: {
    label: 'Design',
    build: (label) => [
      `Can you describe a project where ${label} delivered exceptional creative work? What made it stand out?`,
      `How did ${label} handle feedback and design revisions from clients?`,
      `How well did ${label} manage deadlines?`,
    ],
  },
  marketing: {
    label: 'Marketing',
    build: (label) => [
      `Can you share an example of a campaign or initiative where ${label} made a significant impact?`,
      `Was ${label} proactive in bringing new ideas and identifying growth opportunities?`,
    ],
  },
  c_level: {
    label: 'C-Level positions',
    build: (label) => [
      `How would you describe ${label}'s leadership and decision-making during high-pressure situations?`,
      `Can you share an example of a strategic initiative ${label} led and the impact it had on the business?`,
      `How effectively did ${label} influence clients and align teams toward company goals?`,
    ],
  },
  tech: {
    label: 'Tech / IT',
    build: (label) => [
      `How well did ${label} manage deadlines?`,
      `How well did ${label} balance speed and quality in their work?`,
      `How did ${label} handle technical challenges?`,
    ],
  },
  accounting: {
    label: 'Accounting',
    build: (label) => [
      `Was ${label} able to consistently meet deadlines while maintaining high-quality work, especially during month-end or year-end close?`,
      `How would you describe ${label}'s attention to detail and accuracy when handling accounting information?`,
    ],
  },
  finance: {
    label: 'Finance',
    build: (label) => [
      `How strong were ${label}'s analytical and financial decision-making skills?`,
      `How well did ${label} balance accuracy, business priorities, and tight deadlines?`,
      `How proactive was ${label} in identifying financial risks or opportunities for improvement?`,
    ],
  },
  sales: {
    label: 'Sales',
    build: (label) => [
      `How would you describe ${label}'s ability to build relationships and earn the trust of prospects or clients?`,
      `How did ${label} respond to feedback and coaching when they were not meeting targets?`,
      `What were ${label}'s sales targets and KPIs? Could you share the specific metrics and how they performed against them?`,
    ],
  },
  customer_support: {
    label: 'Customer Support',
    build: (label) => [
      `How did ${label} handle difficult or dissatisfied customers?`,
      `How well did ${label} balance productivity with delivering a high-quality customer experience?`,
      `Was ${label} able to work independently while following established processes and policies?`,
    ],
  },
  executive_assistant: {
    label: 'Executive Assistant',
    build: (label) => [
      `How effectively did ${label} manage the executive's calendar, priorities, and competing deadlines?`,
      `How well did ${label} anticipate the executive's needs and handle tasks proactively without requiring close supervision?`,
    ],
  },
};

function getReferenceAreaQuestions(areaKey, candidateName) {
  const area = REFERENCE_AREA_QUESTIONS[areaKey];
  if (!area) return [];
  return area.build(candidateName || 'the candidate');
}

// La última pregunta base es el cierre ("anything else..."), así que las del área
// entran justo antes para que el formulario no termine con un cambio de tema.
function insertReferenceAreaQuestions(questions, areaQuestions) {
  if (!areaQuestions.length) return questions;
  const closerIndex = questions.findIndex(q => /^Is there anything else you'd like to share/i.test(String(q || '')));
  if (closerIndex === -1) return [...questions, ...areaQuestions];
  return [...questions.slice(0, closerIndex), ...areaQuestions, ...questions.slice(closerIndex)];
}

// Cuando se reabre un form ya generado, las preguntas vienen de la base: detecta
// qué área se había usado para que el dropdown arranque en el valor correcto y
// cambiarlo siga limpiando las anteriores.
function detectReferenceArea(questions, candidateName) {
  const list = Array.isArray(questions) ? questions.map(q => String(q || '')) : [];
  for (const key of Object.keys(REFERENCE_AREA_QUESTIONS)) {
    const areaQuestions = getReferenceAreaQuestions(key, candidateName);
    if (areaQuestions.length && areaQuestions.every(q => list.includes(q))) {
      return { key, questions: areaQuestions };
    }
  }
  return { key: '', questions: [] };
}

function getDefaultReferenceQuestions(candidateName) {
  const label = candidateName || 'the candidate';
  return [
    `What was your working relationship with ${label}? Could you please tell me ${label}'s weaknesses and strengths?`,
    `How would you describe ${label}'s overall performance?`,
    `How would you describe ${label}'s responsiveness to emails, messages, and time-sensitive requests?`,
    `Why did ${label} leave the company (or why did you stop working together)?`,
    `When did ${label} stop working with your company?`,
    `Would you rehire or work with ${label} again? Why or why not?`,
    `Are there any areas where you feel ${label} might need additional support or development?`,
    `Is ${label} receptive to feedback? Have you ever given ${label} feedback and did ${label} actually implement it, or does ${label} tend not to take it into account?`,
    `Is there anything else you'd like to share about ${label}'s work style or personality?`,
  ];
}

// Same auto-detect the ✨ AI blocks below already use: served from localhost,
// talk to the local backend. Without this the reference block would read from
// production, which doesn't know about the AI columns yet.
// Override per visit with ?api=<url>.
const REFERENCE_API_BASE = (() => {
  const override = new URLSearchParams(location.search).get('api');
  if (override) return override.replace(/\/$/, '');
  return (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    ? 'http://127.0.0.1:5000'
    : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';
})();

const REFERENCE_RUNNING_LOCAL = REFERENCE_API_BASE.includes('127.0.0.1') || REFERENCE_API_BASE.includes('localhost');

/** The backend always mints the production form URL. Locally, point it at the
 *  page being served here so the form can actually be filled in and submitted. */
function localizeReferenceFormUrl(url) {
  if (!url || !REFERENCE_RUNNING_LOCAL) return url;
  try {
    const parsed = new URL(url);
    return `${location.origin}/reference-feedback-form.html${parsed.search}`;
  } catch {
    return url;
  }
}

// Declared ahead of renderReferenceFeedbackActions so it is never read from the
// temporal dead zone, whichever render path fires first.
const REFERENCE_FLAG_META = {
  green: { emoji: '🟢', label: 'Solid' },
  amber: { emoji: '🟡', label: 'Check' },
  red: { emoji: '🔴', label: 'Red flag' },
  unknown: { emoji: '⚪', label: 'Not analyzed' },
};

const REFERENCE_REASON_LABELS = {
  green: "Why it's solid",
  amber: 'Why to check',
  red: "Why it's a red flag",
  unknown: 'Not analyzed',
};

// Which dimension tripped the flag — deliberately wider than "technical".
const REFERENCE_CONCERN_LABELS = {
  performance: 'Performance',
  resilience: 'Resilience & pressure',
  emotional: 'Emotional maturity',
  behavior: 'Behaviour & teamwork',
  reliability: 'Reliability',
  integrity: 'Integrity',
  communication: 'Communication',
  technical: 'Technical',
  growth: 'Growth & coachability',
  fit: 'Role fit',
  departure: 'Departure',
  vague: 'Evasive answer',
  other: 'Other',
};

async function loadReferenceFeedbackRequests(opportunityId = null) {
  try {
    const url = new URL(`${REFERENCE_API_BASE}/public/reference_feedback/candidate`);
    url.searchParams.set('candidate_id', candidateId);
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`Failed to load reference feedback requests (${res.status})`);
    const data = await res.json();
    const requestMap = {};
    const submittedRefs = new Set();
    (data?.items || []).forEach((item) => {
      requestMap[String(item.reference_number)] = {
        ...item,
        public_url: localizeReferenceFormUrl(item.public_url || ''),
      };
      if (item?.submitted_at) submittedRefs.add(Number(item.reference_number));
    });
    window.__referenceFeedbackRequests = requestMap;
    window.__referenceFeedbackSubmittedRefs = submittedRefs;
    setStoredReferenceFeedbackRequests(requestMap, opportunityId);
  } catch (err) {
    console.warn('Failed to load reference feedback requests from backend', err);
    window.__referenceFeedbackRequests = getStoredReferenceFeedbackRequests(opportunityId);
  }
  renderReferenceOverview(window.__currentReferenceOverviewValues || {});
  return window.__referenceFeedbackRequests;
}

function renderReferenceFeedbackActions(idx, hasReference = false) {
  const host = document.getElementById(`overview-reference-${idx}-actions`);
  if (!host) return;

  const requestInfo = window.__referenceFeedbackRequests?.[String(idx)] || null;
  const submitted = window.__referenceFeedbackSubmittedRefs?.has(idx) || Boolean(requestInfo?.submitted_at);
  if (!hasReference) {
    host.innerHTML = '<span class="reference-overview-chip">Complete reference info to create the form</span>';
    return;
  }

  // Gated on the row we actually have, NOT on `submitted`: that Set is built by
  // parsing the notes HTML, which aggregates every opportunity, so it can claim
  // a reference replied while this row never did.
  const hasResponse = Boolean(requestInfo?.submitted_at);
  const analysis = requestInfo?.ai_analysis || null;

  const statusText = hasResponse
    ? 'Response received'
    : requestInfo
    ? 'Form ready to share'
    : 'No feedback form yet';
  const statusClass = hasResponse ? 'reference-overview-chip is-complete' : 'reference-overview-chip';
  const countsChip = analysis ? referenceFlagCountsChip(analysis) : '';

  // Exactly one primary action per state — whatever the next real step is.
  // Everything else is demoted into the ··· menu so the card reads at a glance.
  let primary;
  if (!requestInfo) {
    primary = { attr: `data-reference-feedback-builder="${idx}"`, label: 'Create feedback form' };
  } else if (!hasResponse) {
    primary = { attr: `data-reference-feedback-builder="${idx}"`, label: 'Share feedback form' };
  } else if (!analysis) {
    primary = { attr: `data-reference-feedback-analyze="${idx}"`, label: '✨ Analyze with AI' };
  } else {
    primary = { attr: `data-reference-feedback-view="${idx}"`, label: 'View responses & flags' };
  }

  const menuItems = [];
  if (hasResponse && !analysis) {
    menuItems.push(`<button type="button" role="menuitem" data-reference-feedback-view="${idx}">View responses</button>`);
  }
  if (requestInfo && hasResponse) {
    menuItems.push(`<button type="button" role="menuitem" data-reference-feedback-builder="${idx}">Edit / share form</button>`);
  }

  const currentUserEmail = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '').toLowerCase().trim();
  if (REFERENCE_DELETE_ALLOWED_EMAILS.has(currentUserEmail)) {
    if (menuItems.length) menuItems.push('<hr />');
    menuItems.push(`<button type="button" role="menuitem" class="is-danger" data-reference-delete="${idx}">Delete reference</button>`);
  }

  const menu = menuItems.length ? `
    <div class="reference-menu">
      <button type="button" class="reference-menu-toggle" data-reference-menu-toggle="${idx}"
              aria-haspopup="true" aria-expanded="false" aria-label="More actions">⋯</button>
      <div class="reference-menu-list" role="menu" hidden>${menuItems.join('')}</div>
    </div>
  ` : '';

  host.innerHTML = `
    ${menu}
    <div class="reference-status-row">
      <span class="${statusClass}">${statusText}</span>
      ${countsChip}
    </div>
    <button type="button" class="reference-primary-btn" ${primary.attr}>${primary.label}</button>
  `;
}

/** Menus live inside a host that is re-rendered wholesale, so they only ever
 *  need closing, never restoring. */
function closeReferenceMenus(except = null) {
  document.querySelectorAll('.reference-menu-list').forEach((list) => {
    if (list === except) return;
    list.hidden = true;
    list.previousElementSibling?.setAttribute('aria-expanded', 'false');
  });
}

/* ===== AI flagging of reference answers ===== */

function referenceFlagMeta(flag) {
  return REFERENCE_FLAG_META[flag] || REFERENCE_FLAG_META.unknown;
}

function referenceFlagCountsChip(analysis) {
  const counts = analysis?.counts || {};
  const parts = ['green', 'amber', 'red']
    .filter((flag) => counts[flag])
    .map((flag) => `${REFERENCE_FLAG_META[flag].emoji} ${counts[flag]}`);
  if (!parts.length) return '';
  return `<span class="reference-overview-chip is-ai-counts" title="AI flags across the answers">${parts.join(' ')}</span>`;
}

async function analyzeReferenceFeedback(referenceNumber, button) {
  const requestInfo = window.__referenceFeedbackRequests?.[String(referenceNumber)];
  if (!requestInfo?.request_id) {
    alert('This reference has no feedback form on record yet.');
    return;
  }
  if (!requestInfo.submitted_at) {
    alert('This reference has not submitted the form yet.');
    return;
  }

  const originalLabel = button?.innerHTML;
  if (button) {
    button.disabled = true;
    button.innerHTML = '✨ Analyzing…';
  }

  try {
    const userEmail = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '').trim();
    const res = await fetch(
      `${REFERENCE_API_BASE}/candidates/${encodeURIComponent(candidateId)}/reference_feedback/${referenceNumber}/analyze`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-User-Email': userEmail },
        body: JSON.stringify({ request_id: requestInfo.request_id }),
      },
    );

    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      // 503 is the OpenAI budget being exhausted — a real, actionable message
      // that must not be flattened into "something went wrong".
      alert(payload.error || `We could not analyze this reference (${res.status}).`);
      return;
    }

    requestInfo.ai_analysis = payload.analysis;
    await loadReferenceFeedbackRequests(window.__currentOppId).catch(console.error);
    await openReferenceFeedbackResponses(referenceNumber);
    showCuteToast(
      payload.email_sent
        ? 'Analysis ready — emailed to the team ✨'
        : 'Analysis ready ✨ (the email could not be sent)',
    );
  } finally {
    if (button) {
      button.disabled = false;
      button.innerHTML = originalLabel;
    }
  }
}

function buildReferenceRecencyBanner(recency) {
  if (!recency) return '';
  const meta = referenceFlagMeta(recency.flag);
  const bits = [];
  if (recency.stated_company) {
    const period = recency.stated_period ? ` (${escapeReferenceHtml(recency.stated_period)})` : '';
    bits.push(`<div><strong>Says they worked together at:</strong> ${escapeReferenceHtml(recency.stated_company)}${period}</div>`);
  }
  if (recency.matched_company) {
    bits.push(`<div><strong>Matched CV entry:</strong> ${escapeReferenceHtml(recency.matched_company)} (${escapeReferenceHtml(recency.matched_period || '')})</div>`);
  }
  if (recency.used_fallback_company) {
    bits.push('<div class="reference-recency-note">Submitted before we started asking where they worked together — matched against the company on file instead.</div>');
  }

  return `
    <div class="reference-recency-banner reference-flag--${escapeReferenceHtml(recency.flag || 'unknown')}">
      <div class="reference-recency-head">${meta.emoji} ${escapeReferenceHtml(recency.headline || 'Reference check')}</div>
      ${recency.reason ? `<div class="reference-recency-reason">${escapeReferenceHtml(recency.reason)}</div>` : ''}
      ${bits.join('')}
    </div>
  `;
}

async function deleteReference(referenceNumber) {
  const referenceName = window.__currentReferenceOverviewValues?.[`reference_${referenceNumber}_name`] || `Reference ${referenceNumber}`;
  if (!window.confirm(`Delete ${referenceName} and its feedback?`)) return;

  const response = await fetch(`${REFERENCE_API_BASE}/public/candidate_references/delete_reference`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      candidate_id: Number(candidateId),
      opportunity_id: window.__currentOppId || null,
      reference_number: referenceNumber,
    }),
  });
  if (!response.ok) {
    const txt = await response.text().catch(() => '');
    alert(`We could not delete this reference.\n${txt}`);
    return;
  }

  delete window.__referenceFeedbackRequests[String(referenceNumber)];
  window.__referenceFeedbackSubmittedRefs.delete(referenceNumber);
  setStoredReferenceFeedbackRequests(window.__referenceFeedbackRequests, window.__currentOppId);

  const emptyValues = { ...(window.__currentReferenceOverviewValues || {}) };
  ['name', 'position', 'phone', 'email', 'linkedin'].forEach((field) => {
    emptyValues[`reference_${referenceNumber}_${field}`] = '';
  });
  window.__currentReferenceOverviewValues = emptyValues;

  hireReferenceFields.forEach(([id, field]) => {
    if (field.startsWith(`reference_${referenceNumber}_`)) {
      const input = document.getElementById(id);
      if (input) input.value = '';
    }
  });

  renderReferenceOverview(window.__currentReferenceOverviewValues || {});
  if (typeof loadHireData === 'function') {
    loadHireData();
  }
  showCuteToast(`Reference ${referenceNumber} deleted.`);
}

function renderReferenceFeedbackQuestionPreview() {
  const preview = document.getElementById('reference-feedback-question-preview');
  if (!preview) return;
  const draft = window.__referenceFeedbackDraft;
  const questions = Array.isArray(draft?.questions) ? draft.questions : [];
  preview.innerHTML = questions.map((question, index) => `
    <div class="reference-feedback-question-item">
      <div class="reference-feedback-question-number">${index + 1}</div>
      <div class="reference-feedback-question-content">
        <div class="reference-feedback-question-kicker">Question ${index + 1}</div>
        <div class="reference-feedback-question-text">${escapeReferenceHtml(question)}</div>
      </div>
      <button type="button" title="Remove question" data-remove-reference-question="${index}">×</button>
    </div>
  `).join('');
}

// Llena el <select> de área una sola vez (desde REFERENCE_AREA_QUESTIONS, así no
// se desincroniza con las preguntas) y lo deja en el valor que corresponde.
function syncReferenceAreaSelect(areaKey = '') {
  const select = document.getElementById('reference-feedback-area');
  if (!select) return;
  if (!select.dataset.filled) {
    Object.entries(REFERENCE_AREA_QUESTIONS).forEach(([key, area]) => {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = area.label;
      select.appendChild(option);
    });
    select.dataset.filled = '1';
  }
  select.value = areaKey || '';
}

function applyReferenceAreaQuestions(areaKey = '') {
  const draft = window.__referenceFeedbackDraft;
  if (!draft) return;
  const previous = Array.isArray(draft.areaQuestions) ? draft.areaQuestions : [];
  const kept = (draft.questions || []).filter(q => !previous.includes(q));
  const next = getReferenceAreaQuestions(areaKey, draft.candidateName);
  draft.questions = insertReferenceAreaQuestions(kept, next);
  draft.areaKey = areaKey || '';
  draft.areaQuestions = next;
  renderReferenceFeedbackQuestionPreview();
}

function setReferenceFeedbackLink(url = '') {
  const input = document.getElementById('reference-feedback-link');
  if (input) input.value = url || '';
}

function openReferenceFeedbackBuilder(referenceNumber) {
  const modal = document.getElementById('reference-feedback-builder');
  if (!modal) return;

  const reference = getReferenceValuesFromForm(referenceNumber);
  if (!reference.reference_name) {
    alert(`Please complete Reference ${referenceNumber} first.`);
    return;
  }

  const candidateName = getCandidateDisplayName();
  const existing = window.__referenceFeedbackRequests?.[String(referenceNumber)] || null;
  const questions = existing?.questions?.length
    ? [...existing.questions]
    : getDefaultReferenceQuestions(candidateName);
  const detectedArea = detectReferenceArea(questions, candidateName);
  window.__referenceFeedbackDraft = {
    referenceNumber,
    reference,
    candidateName,
    questions,
    areaKey: detectedArea.key,
    areaQuestions: detectedArea.questions,
    publicUrl: existing?.public_url || '',
    submittedAt: existing?.submitted_at || null,
  };
  syncReferenceAreaSelect(detectedArea.key);

  const target = document.getElementById('reference-feedback-builder-target');
  if (target) target.textContent = `Reference ${referenceNumber} • ${reference.reference_name}`;

  const status = document.getElementById('reference-feedback-builder-status');
  if (status) status.textContent = window.__referenceFeedbackSubmittedRefs?.has(referenceNumber)
    ? 'Response received'
    : (existing ? 'Form ready to share' : 'Draft');

  setReferenceFeedbackLink(existing?.public_url || '');
  if (referenceFeedbackQuestionInput) referenceFeedbackQuestionInput.value = '';
  renderReferenceFeedbackQuestionPreview();
  modal.classList.remove('hidden');
}

async function generateReferenceFeedbackForm() {
  const draft = window.__referenceFeedbackDraft;
  if (!draft) return;

  const generateButton = document.getElementById('reference-feedback-generate');
  const status = document.getElementById('reference-feedback-builder-status');

  if (generateButton) {
    generateButton.disabled = true;
    generateButton.textContent = 'Generating...';
  }
  if (status) status.textContent = 'Generating link';

  try {
    let opportunityId = window.__currentOppId || null;
    if (!opportunityId) {
      try {
        opportunityId = await ensureCurrentOppId(candidateId);
        window.__currentOppId = opportunityId;
      } catch (err) {
        console.warn('Failed to resolve opportunity_id for feedback form', err);
      }
    }

    const payload = {
      candidate_id: Number(candidateId),
      opportunity_id: opportunityId,
      reference_number: draft.referenceNumber,
      reference_name: draft.reference.reference_name,
      reference_position: draft.reference.reference_position,
      reference_email: draft.reference.reference_email,
      reference_phone: draft.reference.reference_phone,
      reference_linkedin: draft.reference.reference_linkedin,
      candidate_name: draft.candidateName,
      questions: draft.questions,
    };

    const res = await fetch(`${REFERENCE_API_BASE}/public/reference_feedback/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(txt || `Request failed with status ${res.status}`);
    }

    const saved = await res.json();
    draft.publicUrl = localizeReferenceFormUrl(saved.public_url || '');
    draft.submittedAt = saved.submitted_at || null;
    window.__referenceFeedbackRequests[String(draft.referenceNumber)] = {
      ...saved,
      public_url: draft.publicUrl,
      reference_number: draft.referenceNumber,
      questions: Array.isArray(saved.questions) ? saved.questions : [...payload.questions],
      answers: Array.isArray(saved.answers) ? saved.answers : [],
      submitted_at: saved.submitted_at || null,
    };
    setStoredReferenceFeedbackRequests(window.__referenceFeedbackRequests, opportunityId);
    setReferenceFeedbackLink(draft.publicUrl);
    if (status) status.textContent = 'Form ready to share';
    showCuteToast('Feedback form link generated successfully.');
    renderReferenceOverview(window.__currentReferenceOverviewValues || {});
  } catch (err) {
    console.error('generateReferenceFeedbackForm failed', err);
    if (status) status.textContent = 'Draft';
    alert('We could not generate the feedback form link. Please try again.');
  } finally {
    if (generateButton) {
      generateButton.disabled = false;
      generateButton.textContent = draft.publicUrl ? 'Regenerate form' : 'Generate form';
    }
  }
}

async function openReferenceFeedbackResponses(referenceNumber) {
  const modal = document.getElementById('reference-feedback-response-modal');
  const content = document.getElementById('reference-feedback-response-content');
  const subtitle = document.getElementById('reference-feedback-response-subtitle');
  if (!modal || !content) return;

  await loadReferenceFeedbackRequests(window.__currentOppId).catch(console.error);
  const requestInfo = window.__referenceFeedbackRequests?.[String(referenceNumber)];
  if (!requestInfo || !requestInfo.submitted_at) {
    alert('No submitted responses found for this reference yet.');
    return;
  }

  const title = `Reference ${referenceNumber}${requestInfo.reference_name ? ` - ${requestInfo.reference_name}` : ''}`;
  if (subtitle) subtitle.textContent = `${title} • Submitted feedback`;

  const questions = Array.isArray(requestInfo.questions) ? requestInfo.questions : [];
  const answers = Array.isArray(requestInfo.answers) ? requestInfo.answers : [];
  const analysis = requestInfo.ai_analysis || null;
  const flagItems = Array.isArray(analysis?.items) ? analysis.items : [];

  const banner = analysis
    ? buildReferenceRecencyBanner(analysis.reference_recency)
    : '<div class="reference-recency-banner reference-flag--unknown">'
      + '<div class="reference-recency-head">✨ Not analyzed yet</div>'
      + '<div class="reference-recency-reason">Use "Analyze with AI" to flag each answer.</div>'
      + '</div>';

  // Built as one innerHTML assignment: this container is written wholesale, so
  // a sibling banner element would be clobbered on the next render.
  const items = questions.map((question, index) => {
    const item = flagItems[index];
    const meta = item ? referenceFlagMeta(item.flag) : null;
    const pill = item
      ? `<span class="reference-flag-pill reference-flag--${escapeReferenceHtml(item.flag)}">${meta.emoji} ${meta.label}</span>`
      : '';
    const concernLabel = item && item.concern && item.concern !== 'none'
      ? REFERENCE_CONCERN_LABELS[item.concern] || item.concern
      : '';
    const concernTag = concernLabel
      ? `<span class="reference-flag-concern">${escapeReferenceHtml(concernLabel)}</span>`
      : '';
    const reason = item?.reason
      ? `<div class="reference-flag-reason reference-flag-reason--${escapeReferenceHtml(item.flag)}">
           <span class="reference-flag-reason-label">${escapeReferenceHtml(REFERENCE_REASON_LABELS[item.flag] || REFERENCE_REASON_LABELS.unknown)}</span>
           ${escapeReferenceHtml(item.reason)}
         </div>`
      : '';
    return `
      <article class="reference-feedback-response-item">
        <div class="reference-feedback-response-label">Question ${index + 1} ${pill}${concernTag}</div>
        <div class="reference-feedback-response-question">${escapeReferenceHtml(question)}</div>
        <div class="reference-feedback-response-answer">${escapeReferenceHtml(answers[index] || '—')}</div>
        ${reason}
      </article>
    `;
  }).join('');

  // Re-analyze lives here rather than on the card: this is where you can see the
  // result and actually judge whether it is worth running again.
  const toolbar = `
    <div class="reference-response-toolbar">
      <button type="button" class="reference-overview-action-btn is-ai" data-reference-feedback-analyze="${referenceNumber}">
        ${analysis ? '↻ Re-analyze' : '✨ Analyze with AI'}
      </button>
    </div>
  `;

  content.innerHTML = banner + toolbar + items;

  modal.classList.remove('hidden');
}

function buildReferenceOverviewMarkup(idx, values = {}) {
  const body = document.getElementById(`overview-reference-${idx}`);
  if (!body) return;

  const prefix = `reference_${idx}_`;
  const name = values[`${prefix}name`] || '';
  const position = values[`${prefix}position`] || '';
  const company = values[`${prefix}company`] || '';
  const phone = values[`${prefix}phone`] || '';
  const email = values[`${prefix}email`] || '';
  const linkedin = values[`${prefix}linkedin`] || '';
  const hasAny = [name, position, company, phone, email, linkedin].some(Boolean);

  body.classList.toggle('is-empty', !hasAny);
  if (!hasAny) {
    body.textContent = 'No information yet.';
    renderReferenceFeedbackActions(idx, false);
    return;
  }

  const lines = [];
  if (name) lines.push(`<div><strong>Name:</strong> ${escapeReferenceHtml(name)}</div>`);
  if (position) lines.push(`<div><strong>Position:</strong> ${escapeReferenceHtml(position)}</div>`);
  if (company) lines.push(`<div><strong>Company:</strong> ${escapeReferenceHtml(company)}</div>`);
  if (phone) lines.push(`<div><strong>Phone:</strong> ${escapeReferenceHtml(phone)}</div>`);
  if (email) lines.push(`<div><strong>Email:</strong> <a href="mailto:${escapeReferenceHtml(email)}">${escapeReferenceHtml(email)}</a></div>`);
  if (linkedin) {
    // Show a short label: the raw URL carries utm_* params that ate four lines.
    const href = normalizeReferenceLink(linkedin);
    lines.push(`<div><strong>LinkedIn:</strong> <a href="${escapeReferenceHtml(href)}" target="_blank" rel="noopener noreferrer" title="${escapeReferenceHtml(linkedin)}">Open profile ↗</a></div>`);
  }
  body.innerHTML = lines.join('');
  renderReferenceFeedbackActions(idx, hasAny);
}

function renderReferenceOverview(values = {}) {
  window.__currentReferenceOverviewValues = values;
  buildReferenceOverviewMarkup(1, values);
  buildReferenceOverviewMarkup(2, values);

  const statusEl = document.getElementById('overview-reference-status');
  if (!statusEl) return;

  // This used to report whether the six CONTACT fields were filled, which read as
  // "Waiting for references" long after a reference had actually replied. Report
  // the state of the feedback loop instead — that is what anyone is watching for.
  const onFile = [1, 2].filter((idx) => (
    ['name', 'position', 'company', 'phone', 'email', 'linkedin'].some((field) => values[`reference_${idx}_${field}`])
  )).length;
  const answered = [1, 2].filter((idx) => (
    Boolean(window.__referenceFeedbackRequests?.[String(idx)]?.submitted_at)
  )).length;
  const reds = [1, 2].reduce((total, idx) => (
    total + (window.__referenceFeedbackRequests?.[String(idx)]?.ai_analysis?.counts?.red || 0)
  ), 0);

  let label;
  if (!onFile) label = 'Waiting for references';
  else if (!answered) label = 'Waiting for feedback';
  else if (answered < 2) label = `${answered} of 2 responses received`;
  else label = 'All responses received';
  if (reds) label += ` · 🔴 ${reds}`;

  statusEl.textContent = label;
  statusEl.classList.toggle('is-complete', answered >= 2);
  statusEl.classList.toggle('has-red-flags', reds > 0);
}

if (hireWorkingSchedule) hireWorkingSchedule.addEventListener('blur', () => updateHireField('working_schedule', hireWorkingSchedule.value));
if (hirePTO) hirePTO.addEventListener('blur', () => updateHireField('pto', hirePTO.value));
if (hireComputer) hireComputer.addEventListener('change', () => updateHireField('computer', hireComputer.value));
if (hirePriceType) hirePriceType.addEventListener('change', () => updateHireField('price_type', hirePriceType.value));
// Arrangement de garantia (60/90). Campo plano como price_type: NO pasa por
// createSalaryUpdateFromInputs, que es solo para salary/fee/revenue.
if (hireGuarantee) hireGuarantee.addEventListener('change', () => updateHireField('replacement_guarantee_days', hireGuarantee.value));
if (hirePerks) hirePerks.addEventListener('blur', () => updateHireField('extraperks', hirePerks.innerHTML));
if (hireSetupFee) hireSetupFee.addEventListener('blur', () => { const v = parseFloat(hireSetupFee.value); if (!isNaN(v)) updateHireField('setup_fee', v); });
if (referencesDiv) referencesDiv.addEventListener('blur', () => updateHireField('references_notes', referencesDiv.innerHTML));
hireReferenceFields.forEach(([id, field]) => {
  const input = document.getElementById(id);
  if (input) {
    input.addEventListener('blur', () => patchHireFields({
      [field]: input.value,
      references_notes: referencesDiv?.innerHTML || ''
    }, { skipReload: true }));
  }
});

/**
 * NUEVO COMPORTAMIENTO:
 * - Editar Salary/Fee/Revenue crea un salary_update con date = start_date del Hire (o hoy)
 * - Luego sincroniza el Hire tomando el update más reciente
 * - Recruiting: revenue_recruiting sigue siendo manual y se guarda directo en Hire
 */
if (hireSalary){
  hireSalary.addEventListener('blur', async () => {
    const v = hireSalary.value.trim();
    if (!v) return;
    try {
      await createSalaryUpdateFromInputs('salary', candidateId);
    } catch(e){
      console.error('❌ salary→salary_update failed', e);
      alert('Error saving salary update from Salary field.');
    }
  });
}

if (hireFee){
  hireFee.addEventListener('blur', async () => {
    const modelTxt = (document.getElementById('opp-model-pill')?.textContent || '').toLowerCase();
    if (!modelTxt.includes('staffing')) return; // fee sólo aplica en Staffing
    const v = hireFee.value.trim();
    if (!v) return;
    try {
      await createSalaryUpdateFromInputs('fee', candidateId);
    } catch(e){
      console.error('❌ fee→salary_update failed', e);
      alert('Error saving salary update from Fee field.');
    }
  });
}

if (hireRevenue){
  hireRevenue.addEventListener('blur', async () => {
    const modelTxt = (document.getElementById('opp-model-pill')?.textContent || '').toLowerCase();
    // Recruiting: revenue_recruiting se guarda directo y NO crea salary_update
    if (modelTxt.includes('recruiting')){
      await updateHireField('employee_revenue_recruiting', hireRevenue.value);
      return;
    }

    // Staffing: revenue deriva fee y crea salary_update
    const v = hireRevenue.value.trim();
    if (!v) return;
    try {
      await createSalaryUpdateFromInputs('revenue', candidateId);
    } catch(e){
      console.error('❌ revenue→salary_update failed', e);
      alert('Error saving salary update from Revenue field.');
    }
  });
}

  // Cargar Hire + Opportunity model
  function adaptHireFieldsByModel(model) {
    window.__oppModelLower = String(model||'').toLowerCase().startsWith('recr') ? 'recruiting'
                        : String(model||'').toLowerCase().startsWith('staff') ? 'staffing'
                        : '';

    const feeField = document.getElementById('hire-fee')?.closest('.field');
    const revenueInput = document.getElementById('hire-revenue');
    const setupField = document.getElementById('setup-fee-field');
    const isRecruiting = model.toLowerCase() === 'recruiting';

    if (feeField) feeField.style.display = isRecruiting ? 'none' : 'block';
    if (setupField) setupField.style.display = isRecruiting ? 'none' : 'block';

    // El arrangement de garantia es al reves que Set up Fee: solo Recruiting.
    const guaranteeField = document.getElementById('hire-guarantee-field');
    if (guaranteeField) guaranteeField.style.display = isRecruiting ? '' : 'none';
    if (revenueInput) {
      revenueInput.disabled = !isRecruiting;
      revenueInput.classList.toggle('disabled-hover', !isRecruiting);
    }

    // Ocultar campos irrelevantes en Recruiting
    const hideInRecruiting = ['hire-working-schedule','hire-pto','hire-computer','hire-extraperks'];
    hideInRecruiting.forEach(id => {
      const f = document.getElementById(id)?.closest('.field');
      if (f) f.style.display = isRecruiting ? 'none' : '';
    });

    if (isRecruiting && revenueInput) {
      fetch(`${candidatesApiBase()}/candidates/${candidateId}/hire`)
        .then(res => res.json())
        .then(data => { revenueInput.value = data.employee_revenue_recruiting || ''; });

      revenueInput.addEventListener('blur', () => updateHireField('employee_revenue_recruiting', revenueInput.value));
    }

    // Tooltips cuando están bloqueados
    [document.getElementById('hire-salary'), document.getElementById('hire-fee')].forEach(input => {
      if (!input) return;
      const tipMessage = "To update salary or fee, please use the 'Salary Updates' section below.";
      input.addEventListener('mouseenter', () => { if (input.disabled) showTooltip(input, tipMessage); });
      input.addEventListener('mouseleave', hideTooltip);
      input.addEventListener('click', () => { if (input.disabled) showTooltip(input, tipMessage); });
    });
  }

  function loadHireData() {
    const revenueInput = document.getElementById('hire-revenue');
    // Se guarda para el .then de abajo: el panel de HubSpot necesita comparar lo que
    // dice el deal contra lo que ya tiene el hire.
    let hsOppData = null;
    fetch(`${candidatesApiBase()}/candidates/${candidateId}/hire_opportunity`, { cache: 'no-store' })
      .then(res => res.json())
      .then(async (oppData) => {
        hsOppData = oppData;
        window.__currentOppId = Number(oppData?.opportunity_id) || window.__currentOppId;
        if (referenceRequestLink) {
          const refUrl = new URL('reference-request.html', window.location.href);
          refUrl.searchParams.set('candidate_id', candidateId);
          if (window.__currentOppId) refUrl.searchParams.set('opportunity_id', window.__currentOppId);
          referenceRequestLink.href = refUrl.toString();
        }
        const model = oppData?.opp_model;
        if (model) {
          const pill = document.getElementById('opp-model-pill');
          if (pill) pill.textContent = `Model: ${model}`;
          adaptHireFieldsByModel(model);
        }

        return fetchHire(candidateId, candidatesApiBase(), window.__currentOppId);
      })
      .then(data => {
        const salaryInput = document.getElementById('hire-salary');
        const feeInput = document.getElementById('hire-fee');
        const setupEl = document.getElementById('hire-setup-fee');

        if (setupEl) setupEl.value = data.setup_fee || '';
        if (salaryInput) salaryInput.value = data.employee_salary ? Number(data.employee_salary) : '';
        if (feeInput)    feeInput.value    = data.employee_fee    || '';
        try { renderHubspotHireSuggestion(hsOppData, data); }
        catch (err) { console.warn('No se pudo pintar la sugerencia de HubSpot', err); }
        try { mostrarBotonPushHubspot(hsOppData); }
        catch (err) { console.warn('No se pudo pintar el botón de push', err); }
        const priceType = document.getElementById('hire-price-type'); if (priceType) priceType.value = data.price_type || '';
        // ?? y no ||: un 0 no es un arrangement valido, pero tampoco hay que
        // convertir null en '' por dos caminos distintos.
        const guaranteeSel = document.getElementById('hire-guarantee');
        if (guaranteeSel) guaranteeSel.value = data.replacement_guarantee_days ?? '';
        const comp = document.getElementById('hire-computer');      if (comp) comp.value = data.computer || '';
        const perks = document.getElementById('hire-extraperks');   if (perks) perks.innerHTML = data.extraperks || '';
        const ws = document.getElementById('hire-working-schedule');if (ws) ws.value = data.working_schedule || '';
        const pto = document.getElementById('hire-pto');            if (pto) pto.value = data.pto || '';
        const ref = document.getElementById('hire-references');     if (ref) ref.innerHTML = data.references_notes || '';
        window.__referenceFeedbackSubmittedRefs = parseSubmittedReferenceFeedbackFromNotes(data.references_notes || '');
        const fallbackReferenceValues = parseStructuredReferencesFromNotes(data.references_notes || '');
        const existingOverviewValues = window.__currentReferenceOverviewValues || {};
        hireReferenceFields.forEach(([id, field]) => {
          const input = document.getElementById(id);
          if (input && input !== document.activeElement) input.value = data[field] || fallbackReferenceValues[field] || existingOverviewValues[field] || '';
        });
        renderReferenceOverview({
          reference_1_name: data.reference_1_name || fallbackReferenceValues.reference_1_name || existingOverviewValues.reference_1_name || '',
          reference_1_position: data.reference_1_position || fallbackReferenceValues.reference_1_position || existingOverviewValues.reference_1_position || '',
          reference_1_company: data.reference_1_company || fallbackReferenceValues.reference_1_company || existingOverviewValues.reference_1_company || '',
          reference_1_phone: data.reference_1_phone || fallbackReferenceValues.reference_1_phone || existingOverviewValues.reference_1_phone || '',
          reference_1_email: data.reference_1_email || fallbackReferenceValues.reference_1_email || existingOverviewValues.reference_1_email || '',
          reference_1_linkedin: data.reference_1_linkedin || fallbackReferenceValues.reference_1_linkedin || existingOverviewValues.reference_1_linkedin || '',
          reference_2_name: data.reference_2_name || fallbackReferenceValues.reference_2_name || existingOverviewValues.reference_2_name || '',
          reference_2_position: data.reference_2_position || fallbackReferenceValues.reference_2_position || existingOverviewValues.reference_2_position || '',
          reference_2_company: data.reference_2_company || fallbackReferenceValues.reference_2_company || existingOverviewValues.reference_2_company || '',
          reference_2_phone: data.reference_2_phone || fallbackReferenceValues.reference_2_phone || existingOverviewValues.reference_2_phone || '',
          reference_2_email: data.reference_2_email || fallbackReferenceValues.reference_2_email || existingOverviewValues.reference_2_email || '',
          reference_2_linkedin: data.reference_2_linkedin || fallbackReferenceValues.reference_2_linkedin || existingOverviewValues.reference_2_linkedin || '',
        });
        loadReferenceFeedbackRequests(window.__currentOppId);

        // fechas (YYYY-MM-DD)
        const startInp = document.getElementById('hire-start-date');
        const endInp   = document.getElementById('hire-end-date');
        if (startInp) startInp.value = (data.start_date || '').slice(0,10);
        if (endInp) {
          const endVal = (data.end_date || '').slice(0,10);
          endInp.value = endVal;
          endInp.dataset.previousEndDate = endVal || '';
        }

        const model = document.getElementById('opp-model-pill')?.textContent?.toLowerCase();
        if (model?.includes('recruiting')) {
          if (revenueInput) revenueInput.value = data.employee_revenue_recruiting || '';
        } else {
          if (revenueInput) revenueInput.value = data.employee_revenue || '';
        }

        // Deshabilitar si ya hay valores
        if (salaryInput && data.employee_salary && parseFloat(data.employee_salary) > 0) {
          salaryInput.disabled = true;
        }
        if (feeInput && data.employee_fee && parseFloat(data.employee_fee) > 0) {
          feeInput.disabled = true;
        }

        loadSalaryUpdates();
      });
  }
  window.loadHireData = loadHireData;

  // Botones del panel de sugerencia de HubSpot. Se cablean una sola vez; el panel
  // se muestra u oculta desde renderHubspotHireSuggestion() en cada loadHireData().
  const hsApplyBtn = document.getElementById('hubspot-hire-apply');
  if (hsApplyBtn) {
    hsApplyBtn.addEventListener('click', () =>
      applyHubspotHireSuggestion(candidateId, candidatesApiBase()));
  }
  const hsPushBtn = document.getElementById('hubspot-push-btn');
  if (hsPushBtn) {
    hsPushBtn.addEventListener('click', () => reenviarAHubspot(candidatesApiBase()));
  }
  const hsUnlinkBtn = document.getElementById('hubspot-unlink-btn');
  if (hsUnlinkBtn) {
    hsUnlinkBtn.addEventListener('click', () =>
      desvincularDeal(candidatesApiBase(), candidateId));
  }
  // Vinculación con el deal. El panel arranca cerrado y la primera búsqueda sale
  // sin `q`: el backend usa el nombre de la cuenta y devuelve con qué buscó.
  const hsLinkOpen = document.getElementById('hubspot-link-open');
  if (hsLinkOpen) {
    hsLinkOpen.addEventListener('click', () => {
      const panel = document.getElementById('hubspot-link-panel');
      if (!panel) return;
      panel.hidden = !panel.hidden;
      if (!panel.hidden) buscarDealsParaVincular(candidatesApiBase(), '');
    });
  }
  const hsLinkSearch = document.getElementById('hubspot-link-search');
  const hsLinkQ = document.getElementById('hubspot-link-q');
  if (hsLinkSearch) {
    hsLinkSearch.addEventListener('click', () =>
      buscarDealsParaVincular(candidatesApiBase(), (hsLinkQ?.value || '').trim()));
  }
  if (hsLinkQ) {
    hsLinkQ.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();   // adentro de la solapa Hire, Enter manda el form
      buscarDealsParaVincular(candidatesApiBase(), (hsLinkQ.value || '').trim());
    });
  }
  // Delegado: las filas se repintan en cada búsqueda, así que no se puede cablear
  // botón por botón.
  const hsLinkList = document.getElementById('hubspot-link-list');
  if (hsLinkList) {
    hsLinkList.addEventListener('click', (e) => {
      const btn = e.target.closest('.hs-link-pick');
      if (!btn) return;
      vincularDeal(candidatesApiBase(), btn.dataset.dealId, candidateId);
    });
  }
  const hsReopen = document.querySelector('#hubspot-hire-reopen button');
  if (hsReopen) {
    hsReopen.addEventListener('click', () => {
      const panel = document.getElementById('hubspot-hire-suggestion');
      const wrap  = document.getElementById('hubspot-hire-reopen');
      if (panel) panel.hidden = false;
      if (wrap) wrap.hidden = true;
    });
  }

  const referenceRequestLink = document.getElementById('reference-request-link');
  if (referenceRequestLink) {
    referenceRequestLink.href = `reference-request.html?candidate_id=${encodeURIComponent(candidateId)}`;
  }

  const referenceFeedbackBuilder = document.getElementById('reference-feedback-builder');
  const referenceFeedbackQuestionInput = document.getElementById('reference-feedback-question-input');
  document.addEventListener('click', async (event) => {
    const menuToggle = event.target.closest('[data-reference-menu-toggle]');
    if (menuToggle) {
      event.preventDefault();
      const list = menuToggle.nextElementSibling;
      const willOpen = list?.hidden;
      closeReferenceMenus(willOpen ? list : null);
      if (list) {
        list.hidden = !willOpen;
        menuToggle.setAttribute('aria-expanded', String(Boolean(willOpen)));
      }
      return;
    }
    // Any other click dismisses an open menu, including a click on one of its items.
    closeReferenceMenus();

    const builderBtn = event.target.closest('[data-reference-feedback-builder]');
    if (builderBtn) {
      event.preventDefault();
      openReferenceFeedbackBuilder(Number(builderBtn.getAttribute('data-reference-feedback-builder')));
      return;
    }

    const viewBtn = event.target.closest('[data-reference-feedback-view]');
    if (viewBtn) {
      event.preventDefault();
      openReferenceFeedbackResponses(Number(viewBtn.getAttribute('data-reference-feedback-view'))).catch(console.error);
      return;
    }

    const analyzeBtn = event.target.closest('[data-reference-feedback-analyze]');
    if (analyzeBtn) {
      event.preventDefault();
      analyzeReferenceFeedback(
        Number(analyzeBtn.getAttribute('data-reference-feedback-analyze')),
        analyzeBtn,
      ).catch(console.error);
      return;
    }

    const deleteBtn = event.target.closest('[data-reference-delete]');
    if (deleteBtn) {
      event.preventDefault();
      deleteReference(Number(deleteBtn.getAttribute('data-reference-delete'))).catch(console.error);
      return;
    }

    const removeBtn = event.target.closest('[data-remove-reference-question]');
    if (removeBtn && window.__referenceFeedbackDraft) {
      const index = Number(removeBtn.getAttribute('data-remove-reference-question'));
      if (Number.isFinite(index)) {
        window.__referenceFeedbackDraft.questions.splice(index, 1);
        renderReferenceFeedbackQuestionPreview();
      }
    }
  });

  document.getElementById('reference-feedback-area')?.addEventListener('change', (event) => {
    applyReferenceAreaQuestions(event.target.value || '');
  });

  document.getElementById('reference-feedback-add-question')?.addEventListener('click', () => {
    const question = referenceFeedbackQuestionInput?.value?.trim();
    if (!question || !window.__referenceFeedbackDraft) return;
    window.__referenceFeedbackDraft.questions.push(question);
    if (referenceFeedbackQuestionInput) referenceFeedbackQuestionInput.value = '';
    renderReferenceFeedbackQuestionPreview();
  });

  referenceFeedbackQuestionInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      document.getElementById('reference-feedback-add-question')?.click();
    }
  });

  document.getElementById('reference-feedback-generate')?.addEventListener('click', () => {
    const questions = window.__referenceFeedbackDraft?.questions || [];
    if (!questions.length) {
      alert('Please keep at least one question in the form.');
      return;
    }
    generateReferenceFeedbackForm().catch(console.error);
  });

  document.getElementById('reference-feedback-copy-link')?.addEventListener('click', async () => {
    const link = document.getElementById('reference-feedback-link')?.value?.trim();
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      showCuteToast('Feedback form link copied to clipboard.');
    } catch (err) {
      console.warn('Clipboard write failed', err);
    }
  });

  document.getElementById('reference-feedback-open-link')?.addEventListener('click', () => {
    const link = document.getElementById('reference-feedback-link')?.value?.trim();
    if (!link) return;
    window.open(link, '_blank', 'noopener,noreferrer');
  });

  referenceFeedbackBuilder?.querySelector('.close-star-popup')?.addEventListener('click', () => {
    referenceFeedbackBuilder.classList.add('hidden');
  });
  referenceFeedbackBuilder?.addEventListener('click', (event) => {
    if (event.target === referenceFeedbackBuilder) {
      referenceFeedbackBuilder.classList.add('hidden');
    }
  });

  const referenceFeedbackResponseModal = document.getElementById('reference-feedback-response-modal');
  referenceFeedbackResponseModal?.querySelector('.reference-feedback-response-close')?.addEventListener('click', () => {
    referenceFeedbackResponseModal.classList.add('hidden');
  });
  referenceFeedbackResponseModal?.addEventListener('click', (event) => {
    if (event.target === referenceFeedbackResponseModal) {
      referenceFeedbackResponseModal.classList.add('hidden');
    }
  });

  // Cargar salary updates si estás en Hire
  if (document.querySelector('.tab.active')?.dataset.tab === 'hire') {
    loadSalaryUpdates();
  }

  // --- Opportunities del candidato ---
  const PIPELINE_STAGE_LABELS = {
    Applicant: 'Applicant',
    Contactado: 'Contacted',
    'No avanza primera': 'No Advance',
    'Primera entrevista': 'First Interview',
    'En proceso con Cliente': 'In Client Process',
    'Segunda entrevista': 'Second Interview'
  };

  function formatCandidatePipelineStage(stage) {
    const normalizedStage = String(stage || '').trim();
    return PIPELINE_STAGE_LABELS[normalizedStage] || normalizedStage;
  }
  // El selector del AI popup vive en otro IIFE y no alcanza esta función.
  window.formatCandidatePipelineStage = formatCandidatePipelineStage;

  // Estado del candidato en el batch de esa vacante; '' si no está en ninguno. Mismo mapa y
  // mismo default que el dropdown de batches (getCanonicalCandidateStatus, opportunity-detail.js).
  function batchStageLabel(opp) {
    if (opp?.batch_id == null) return '';
    const raw = String(opp.batch_status || '').trim();
    if (!raw) return 'Client Interviewing';
    return {
      'rejected by sales': 'Rejected By Sales',
      'client rejected cv': 'Client Rejected CV',
      'client interviewing/testing': 'Client Interviewing',
      'client interviewing': 'Client Interviewing',
      'candidate testing': 'Candidate Testing',
      'client rejected after interviewing': 'Client Rejected after interviewing',
      'candidate failed test': 'Candidate Failed Test',
      'candidate abandoned process': 'Candidate abandoned process',
      'client abandoned process': 'Client abandoned process',
      'client hired': 'Candidate hired',
      'candidate hired': 'Candidate hired'
    }[raw.toLowerCase()] || raw;
  }

  // Mismos tonos que el dropdown de batches (getCandidateStatusTone, opportunity-detail.js).
  function batchStageTone(label) {
    const s = label.toLowerCase();
    if (s.includes('hired')) return 'success';
    if (s.includes('rejected') || s.includes('abandoned')) return 'danger';
    if (s.includes('interview') || s.includes('testing')) return 'warning';
    return 'info';
  }

  window.loadOpportunitiesForCandidate = function () {
    // Fetch + dedupe compartidos con el selector del AI popup.
    fetchCandidateOpportunities(candidateId)
      .then(uniqueOpps => {
        const tbody = document.querySelector("#opportunitiesTable tbody");
        if (!tbody) return;
        tbody.innerHTML = "";
        uniqueOpps.forEach(opp => {
          const row = document.createElement("tr");
          row.innerHTML = `
            <td>${opp.opportunity_id}</td>
            <td>${opp.opp_model || ''}</td>
            <td>${opp.opp_position_name || ''}</td>
            <td>${opp.opp_sales_lead || ''}</td>
            <td>${opp.opp_stage || ''}</td>
            <td><span class="opp-batch-stage"></span></td>
            <td>${opp.client_name || ''}</td>
            <td>${opp.opp_hr_lead || ''}</td>
          `;
          const stageEl = row.querySelector('.opp-batch-stage');
          const stage = batchStageLabel(opp);
          stageEl.textContent = stage || 'Not in a batch';
          if (stage) stageEl.dataset.statusTone = batchStageTone(stage);
          row.addEventListener('click', () => {
            window.location.href = `./opportunity-detail.html?id=${opp.opportunity_id}`;
          });
          tbody.appendChild(row);
        });
      })
      .catch(err => console.warn('⚠️ Could not load opportunities table', err));
  };
  if (document.querySelector('.tab.active')?.dataset.tab === 'opportunities') {
    loadOpportunitiesForCandidate();
  }

  // --- Tabs (sin lógica de resume/AI) ---
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const tabId = tab.dataset.tab;
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(tabId)?.classList.add('active');

    });
  });

// ✅ Un solo sanitizador global de paste para TODOS los contenteditable
if (!window.__VINTTI_WIRED) window.__VINTTI_WIRED = {};
if (!window.__VINTTI_WIRED.globalPasteOnce) {
  window.__VINTTI_WIRED.globalPasteOnce = true;

  document.addEventListener('paste', (e) => {
    const target = e.target?.closest?.('[contenteditable="true"]');
    if (!target || target.id === 'videoLinkInput') return; // videoLinkInput ya maneja su propio paste
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text') || '';
    document.execCommand('insertText', false, text);
  }, true);
}
// ✅ Dedupe del campo de Video Link (blindado)
function wireVideoLinkDedupe() {
  const el = document.getElementById('videoLinkInput');
  if (!el || el.__dedupeWired) return;
  el.__dedupeWired = true;

  // Si al pegar queda URL+URL (back-to-back), dejar solo una
  const dedupe = () => {
    const s = (el.textContent || '').trim();
    const m = s.match(/https?:\/\/\S+/g);
    if (m && m.length >= 2 && m[0] === m[1] && s === (m[0] + m[1])) {
      el.textContent = m[0];
    }
  };

  el.addEventListener('input', dedupe, { passive: true });
  el.addEventListener('blur', dedupe);

  // 👇 plus: si pega una URL, sustituimos TODO el contenido por UNA sola URL limpia
  el.addEventListener('paste', (e) => {
    e.preventDefault();
    const raw = (e.clipboardData || window.clipboardData).getData('text') || '';
    const url = (raw.match(/https?:\/\/\S+/) || [raw.trim()])[0];
    document.execCommand('insertText', false, url);
    // forzamos dedupe por si el otro archivo también insertó
    setTimeout(dedupe, 0);
  });
}
// === Resignation & References: checkbox + toast + PATCH =====================
(function wireResigRefCheck(){
  const check = document.getElementById('resig-ref-check');
  if (!check) return;

  const API  = candidatesApiBase();
  const cid  = new URLSearchParams(window.location.search).get('id');

  check.addEventListener('change', async () => {
    if (!cid) return;
    const val = !!check.checked;

    try {
      const r = await fetch(`${API}/candidates/${cid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ check_hr_lead: val })
      });
      if (!r.ok) throw new Error(await r.text().catch(()=> 'PATCH failed'));

      if (val) {
        showCuteToast(
          `🎀 You rock! Task completed — resignation letter & references are on track.<br/>
           You’re the cutest recruiter ever 💖✨`,
          5000
        );
      }
    } catch (e) {
      console.error('❌ Saving check_hr_lead failed', e);
      check.checked = !val; // revertir si falló
      alert('We could not save this change. Please try again.');
    }
  });
})();

// === Contacted via (Apriora / WhatsApp): se marca al crear, se corrige acá ====
(function wireContactChannelChecks(){
  const API  = candidatesApiBase();
  const cid  = new URLSearchParams(window.location.search).get('id');

  document.querySelectorAll('#contact-channel-block input[data-field]').forEach(check => {
    check.addEventListener('change', async () => {
      if (!cid) return;
      const val = !!check.checked;
      try {
        const r = await fetch(`${API}/candidates/${cid}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [check.dataset.field]: val })
        });
        if (!r.ok) throw new Error(await r.text().catch(()=> 'PATCH failed'));
      } catch (e) {
        console.error(`❌ Saving ${check.dataset.field} failed`, e);
        check.checked = !val; // revertir si falló
        alert('We could not save this change. Please try again.');
      }
    });
  });
})();

// === References filled: corta el recordatorio de 24 h de Second Interview ====
(function wireReferencesFilledCheck(){
  const check = document.getElementById('references-filled-check');
  if (!check) return;

  const API  = candidatesApiBase();
  const cid  = new URLSearchParams(window.location.search).get('id');

  check.addEventListener('change', async () => {
    if (!cid) return;
    const val = !!check.checked;

    try {
      const r = await fetch(`${API}/candidates/${cid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ references_filled: val })
      });
      if (!r.ok) throw new Error(await r.text().catch(()=> 'PATCH failed'));

      if (val) {
        showCuteToast(`📎 References filled — the daily reminder stops here. 💖`, 5000);
      }
    } catch (e) {
      console.error('❌ Saving references_filled failed', e);
      check.checked = !val; // revertir si falló
      alert('We could not save this change. Please try again.');
    }
  });
})();

// === CV checklist (pestaña Resume): lo que todo CV tiene que llevar ===========
// Se guarda por candidato en GET/PATCH /candidates/<id>/cv_checklist. wireCvReview()
// lee window.cvChecklistMissing() para avisar antes de mandar a Sales Review.
(function wireCvChecklist(){
  const box = document.getElementById('cv-checklist');
  if (!box) return;
  const API = candidatesApiBase();
  const cid = new URLSearchParams(window.location.search).get('id');
  const inputs = [...box.querySelectorAll('input[data-key]')];
  const countEl = document.getElementById('cv-checklist-count');
  const metaEl = document.getElementById('cv-checklist-meta');
  let loaded = false;

  // El checklist es sticky debajo del .header-row, que también es sticky y cambia de
  // alto según el ancho: se mide en vivo para que nunca lo tape.
  const header = document.querySelector('.header-row');
  if (header) {
    const setHeaderH = () => document.documentElement.style
      .setProperty('--cd-header-h', `${Math.ceil(header.getBoundingClientRect().height)}px`);
    setHeaderH();
    if (window.ResizeObserver) new ResizeObserver(setHeaderH).observe(header);
    else window.addEventListener('resize', setHeaderH);
  }

  const labelOf =(input) => input.closest('label')?.querySelector('span')?.textContent.trim() || input.dataset.key;

  function paint(meta){
    const done = inputs.filter(i => i.checked).length;
    if (countEl) countEl.textContent = `${done}/${inputs.length}`;
    box.classList.toggle('is-complete', done === inputs.length);
    if (metaEl && meta) {
      const who = (meta.updated_by || '').split('@')[0];
      const when = meta.updated_at ? new Date(meta.updated_at).toLocaleDateString() : '';
      metaEl.textContent = who || when ? `Last checked by ${who || '—'}${when ? ' · ' + when : ''}` : '';
    }
  }

  // Si el GET falló no sabemos qué está marcado: no avisar de más.
  window.cvChecklistMissing = () => loaded ? inputs.filter(i => !i.checked).map(labelOf) : [];

  if (!cid) return;

  // También la llama wireCvReview() al abrir la ventana de envío: el checklist vuelve a
  // 0/6 cuando Sales pide cambios, y una pestaña abierta de antes tendría los tildes viejos.
  const load = () => fetch(`${API}/candidates/${cid}/cv_checklist`)
    .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
    .then(data => {
      inputs.forEach(i => { i.checked = data.items?.[i.dataset.key] === true; });
      loaded = true;
      paint(data);
    })
    .catch(e => console.warn('Could not load the CV checklist', e));
  window.cvChecklistReload = load;
  load();

  inputs.forEach(input => {
    input.addEventListener('change', async () => {
      const val = input.checked;
      paint();
      try {
        const me = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '').trim();
        const r = await fetch(`${API}/candidates/${cid}/cv_checklist`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [input.dataset.key]: val, updated_by: me }),
        });
        if (!r.ok) throw new Error(await r.text().catch(() => 'PATCH failed'));
        const data = await r.json();
        // La respuesta trae el estado entero: sirve también si el GET inicial falló.
        inputs.forEach(i => { i.checked = data.items?.[i.dataset.key] === true; });
        loaded = true;
        paint(data);
      } catch (e) {
        console.error('❌ Saving the CV checklist failed', e);
        input.checked = !val; // revertir si falló
        paint();
        alert('We could not save this change. Please try again.');
      }
    });
  });
})();

(function wireBlacklistToggle(){
  const checkbox = document.getElementById('blacklist-toggle');
  const card = document.getElementById('blacklist-card');
  if (!checkbox || !card) return;

  const statusText = document.getElementById('blacklist-status-text');
  const cardTitle = card.querySelector('.blacklist-card-title');
  const cardDescription = card.querySelector('.blacklist-card-description');
  const defaultTitleCopy = cardTitle ? cardTitle.textContent.trim() : '';
  const defaultDescriptionCopy = cardDescription ? cardDescription.textContent.trim() : '';
  const params = new URLSearchParams(window.location.search);
  const candidateParam = params.get('id');
  const candidateId = candidateParam ? Number(candidateParam) : NaN;
  const API  = candidatesApiBase();

  if (!candidateParam || Number.isNaN(candidateId)) {
    checkbox.disabled = true;
    if (statusText) {
      statusText.textContent = 'Missing candidate id.';
      statusText.style.display = 'block';
    }
    return;
  }

  // Únicas personas que pueden SACAR a un candidato de la blacklist (agregar sigue abierto).
  // BLACKLIST_REMOVERS de backend/routes/candidates_routes.py: si tocás una, tocá la otra.
  const BLACKLIST_REMOVERS = new Set([
    'agostina@vintti.com',
    'agustin@vintti.com',
    'lara@vintti.com',
    'pgonzales@vintti.com'
  ]);
  const REMOVE_DENIED_MSG = 'Only Agostina, Agustin or Lara can remove a candidate from the blacklist.';
  function currentUserEmail() {
    return (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '')
      .toLowerCase()
      .trim();
  }
  const canRemoveFromBlacklist = () => BLACKLIST_REMOVERS.has(currentUserEmail());

  const state = {
    candidateId,
    blacklistId: null,
    isBlacklisted: false,
    busy: false
  };

  async function ensureBlacklistId() {
    if (state.blacklistId) return state.blacklistId;
    try {
      const resp = await fetch(
        `${API}/api/blacklist/status?candidate_id=${state.candidateId}`,
        { cache: 'no-store' }
      );
      if (!resp.ok) return null;
      const payload = await resp.json();
      const serverId = payload?.blacklist_id || null;
      if (serverId) {
        state.blacklistId = serverId;
      }
      return serverId;
    } catch (err) {
      console.error('❌ Unable to refresh blacklist id before deletion', err);
      return null;
    }
  }

  function setStatusMessage(message) {
    if (!statusText) return;
    statusText.textContent = message;
    statusText.style.display = message ? 'block' : 'none';
  }

  function confirmBlacklistAddition() {
    return showCuteConfirmDialog({
      title: 'Add this candidate to your blacklist?',
      message: 'We will hide this profile from searches and alerts. Are you sure you want to continue?',
      confirmText: 'Yes, blacklist',
      cancelText: 'No, keep visible',
      tone: 'danger'
    });
  }

  function paintState() {
    const checked = Boolean(state.isBlacklisted);
    checkbox.checked = checked;
    card.classList.toggle('is-blacklisted', checked);
    card.classList.toggle('not-blacklisted', !checked);
    if (cardTitle) {
      cardTitle.textContent = checked
        ? defaultTitleCopy || 'Blacklist (dangerous)'
        : 'Candidate is not blacklisted.';
    }
    if (cardDescription) {
      if (checked) {
        cardDescription.textContent = defaultDescriptionCopy || 'Keep risky candidates hidden from searches.';
        cardDescription.style.display = 'block';
      } else {
        cardDescription.textContent = '';
        cardDescription.style.display = 'none';
      }
    }
    const locked = checked && !canRemoveFromBlacklist();
    checkbox.disabled = locked || state.busy;
    checkbox.title = locked ? REMOVE_DENIED_MSG : '';
    setStatusMessage(
      checked
        ? (locked ? `Candidate is currently blacklisted. ${REMOVE_DENIED_MSG}` : 'Candidate is currently blacklisted.')
        : ''
    );
  }

  window.__applyBlacklistState = function applyBlacklistState(payload) {
    if (!payload) return;
    state.blacklistId = payload.blacklist_id || null;
    state.isBlacklisted = Boolean(payload.is_blacklisted);
    paintState();
  };

  setStatusMessage('Loading blacklist status...');

  checkbox.addEventListener('change', async () => {
    if (state.busy) {
      checkbox.checked = state.isBlacklisted;
      return;
    }
    const shouldBlacklist = checkbox.checked;
    if (!shouldBlacklist && !canRemoveFromBlacklist()) {
      checkbox.checked = state.isBlacklisted;
      paintState();
      showCuteToast(REMOVE_DENIED_MSG, 4000);
      return;
    }
    if (shouldBlacklist) {
      const confirmed = await confirmBlacklistAddition();
      if (!confirmed) {
        checkbox.checked = state.isBlacklisted;
        paintState();
        return;
      }
    }
    state.busy = true;
    checkbox.disabled = true;
    setStatusMessage(shouldBlacklist ? 'Adding candidate to blacklist...' : 'Removing candidate from blacklist...');

    try {
      if (shouldBlacklist) {
        if (!state.blacklistId) {
          const resp = await fetch(`${API}/api/blacklist`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ candidate_id: state.candidateId })
          });
          if (!resp.ok) throw new Error(await resp.text().catch(() => 'Failed to create blacklist entry'));
          const payload = await resp.json();
          state.blacklistId = payload?.blacklist_id || state.blacklistId;
        }
        showCuteToast('Candidate added to blacklist ⚠️', 4000);
      } else {
        const blacklistId = state.blacklistId || (await ensureBlacklistId());
        if (blacklistId) {
          const resp = await fetch(`${API}/api/blacklist/${blacklistId}`, {
            method: 'DELETE',
            headers: { 'X-User-Email': currentUserEmail() }
          });
          if (!resp.ok) throw new Error(await resp.text().catch(() => 'Failed to delete blacklist entry'));
        } else {
          console.warn('⚠️ No blacklist entry found for candidate, skipping delete');
        }
        state.blacklistId = null;
        showCuteToast('Candidate removed from blacklist ✅', 4000);
      }
      state.isBlacklisted = shouldBlacklist;
      paintState();
    } catch (err) {
      console.error('❌ Unable to save blacklist change', err);
      checkbox.checked = state.isBlacklisted;
      paintState();
      alert('We could not update the blacklist status. Please try again.');
    } finally {
      state.busy = false;
      paintState();
    }
  });
})();

//  Llamar de inmediato 
wireVideoLinkDedupe();


// Abre el selector de archivos UNA vez por click.
// El botón "browse" vive dentro de la zona de arrastre, y el widget del CV lo
// engancha también resume.js: un solo click llegaba a pedir input.click() 4 veces
// (botón + zona, en los dos archivos) y el navegador terminaba sin abrir nada.
// La marca va en el propio <input>, así la comparten los dos archivos.
function openFilePicker(input, event) {
  if (!input || input.disabled) return;
  // El click sintético del input rebota hasta la zona: no volver a abrir.
  if (event && event.target === input) return;
  const now = Date.now();
  if (input.__pickerOpenedAt && now - input.__pickerOpenedAt < 800) return;
  input.__pickerOpenedAt = now;
  input.click();
}
window.openFilePicker = openFilePicker;

// Los ↻ de Documents recargan la lista, pero si no hay archivos nuevos la lista
// vuelve igual y parecía que el botón no hacía nada: un giro corto lo confirma.
document.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest('#cv-refresh, #resig-refresh, #tests-refresh') : null;
  if (!btn) return;
  btn.classList.remove('is-spinning');
  void btn.offsetWidth; // reinicia la animación si se aprieta dos veces seguidas
  btn.classList.add('is-spinning');
  setTimeout(() => btn.classList.remove('is-spinning'), 700);
});

// ====== Candidate CVs ======================================================
// La caja "Candidate CV" la maneja SÓLO resume.js (listar, subir, borrar, refresh
// y extraer el texto del PDF para el AI Assistant). Acá había una segunda copia
// del mismo widget: cada acción salía dos veces y cada CV se subía dos veces.

// ====== Candidate Tests documents (any file type) ==========================
(() => {
  if (!window.__VINTTI_WIRED) window.__VINTTI_WIRED = {};
  if (window.__VINTTI_WIRED.testsWidgetOnce) return;
  window.__VINTTI_WIRED.testsWidgetOnce = true;

  const apiBase = candidatesApiBase();
  const cid = new URLSearchParams(window.location.search).get('id');

  const drop = document.getElementById('tests-drop');
  const input = document.getElementById('tests-input');
  const browseBtn = document.getElementById('tests-browse');
  const refreshBtn = document.getElementById('tests-refresh');
  const list = document.getElementById('tests-list');
  const errorBox = document.getElementById('tests-error');

  if (!cid || !drop || !list) return;

  let busy = false;

  function setError(message) {
    if (!errorBox) return;
    errorBox.textContent = message || '';
  }

  function formatDateLabel(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatFileSize(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = num;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    const precision = value >= 10 ? 0 : 1;
    return `${value.toFixed(precision)} ${units[idx]}`;
  }

  function render(items = []) {
    list.innerHTML = '';
    const normalized = Array.isArray(items) ? items : [];
    if (!normalized.length) {
      const empty = document.createElement('div');
      empty.className = 'tests-empty';
      empty.textContent = 'No files yet';
      list.appendChild(empty);
      return;
    }
    normalized.forEach((doc) => {
      if (!doc || !doc.key) return;
      const row = document.createElement('div');
      row.className = 'tests-row';

      const info = document.createElement('div');
      info.className = 'tests-row-info';

      const link = document.createElement('a');
      link.href = doc.url || '#';
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = doc.name || (doc.key.split('/').pop() || 'File');
      info.appendChild(link);

      const metaParts = [];
      const label = formatDateLabel(doc.uploaded_at);
      if (label) metaParts.push(`Uploaded ${label}`);
      const sizeLabel = formatFileSize(doc.size);
      if (sizeLabel) metaParts.push(sizeLabel);
      const typeLabel = (doc.content_type || '').split(';')[0];
      if (typeLabel) metaParts.push(typeLabel);
      if (metaParts.length) {
        const note = document.createElement('span');
        note.className = 'tests-row-note';
        note.textContent = metaParts.join(' • ');
        info.appendChild(note);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'tests-remove';
      removeBtn.dataset.key = doc.key;
      removeBtn.textContent = 'Remove';

      row.appendChild(info);
      row.appendChild(removeBtn);
      list.appendChild(row);
    });
  }

  async function loadCandidateTests() {
    setError('');
    try {
      const resp = await fetch(`${apiBase}/candidates/${cid}/tests`);
      const data = await resp.json();
      const items = Array.isArray(data) ? data : (data?.items || []);
      render(items);
    } catch (err) {
      console.warn('Failed to load candidate tests', err);
      setError('Unable to load files right now.');
      render([]);
    }
  }
  window.loadCandidateTests = loadCandidateTests;

  function setBusy(flag) {
    busy = !!flag;
    drop?.classList.toggle('is-uploading', busy);
    drop?.classList.remove('dragover');
    if (browseBtn) browseBtn.disabled = busy;
    if (refreshBtn) refreshBtn.disabled = busy;
    if (input) input.disabled = busy;
  }

  async function uploadTests(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length || busy) return;

    const formData = new FormData();
    files.forEach((file) => formData.append('files', file));

    setBusy(true);
    setError('');
    try {
      const resp = await fetch(`${apiBase}/candidates/${cid}/tests`, {
        method: 'POST',
        body: formData,
      });
      if (!resp.ok) throw new Error(await resp.text().catch(() => 'Upload failed'));
      const data = await resp.json();
      const items = Array.isArray(data) ? data : (data?.items || []);
      render(items);
    } catch (err) {
      console.error('Failed to upload tests', err);
      setError(err?.message || 'Unable to upload files.');
    } finally {
      setBusy(false);
      if (input) input.value = '';
    }
  }

  async function deleteTest(key) {
    if (!key) return;
    try {
      const resp = await fetch(`${apiBase}/candidates/${cid}/tests`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      });
      if (!resp.ok) throw new Error(await resp.text().catch(() => 'Delete failed'));
      const data = await resp.json();
      const items = Array.isArray(data) ? data : (data?.items || []);
      render(items);
    } catch (err) {
      console.error('Failed to delete test file', err);
      setError('Unable to delete file right now.');
    }
  }

  drop.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.add('dragover');
  });
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.add('dragover');
  });
  drop.addEventListener('dragleave', (e) => {
    if (e.target === drop) {
      drop.classList.remove('dragover');
    }
  });
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('dragover');
    if (busy) return;
    const files = e.dataTransfer?.files;
    if (files?.length) uploadTests(files);
  });

  // Igual que CV y Resignation: "browse" dentro de la zona y click en la zona abre el selector.
  browseBtn?.addEventListener('click', (e) => openFilePicker(input, e));
  drop.addEventListener('click', (e) => {
    if (busy) return;
    openFilePicker(input, e);
  });
  input?.addEventListener('change', (e) => {
    if (busy) return;
    uploadTests(e.target.files);
  });
  refreshBtn?.addEventListener('click', () => loadCandidateTests());

  list.addEventListener('click', (event) => {
    const btn = event.target.closest('.tests-remove');
    if (!btn) return;
    const key = btn.dataset.key;
    if (!key) return;
    if (!window.confirm('Delete this file?')) return;
    deleteTest(key);
  });

  loadCandidateTests();
})();
(() => {
  // Evita doble wiring
  if (!window.__VINTTI_WIRED) window.__VINTTI_WIRED = {};
  if (window.__VINTTI_WIRED.resigWidgetOnce) return;
  window.__VINTTI_WIRED.resigWidgetOnce = true;

  const apiBase   = candidatesApiBase();
  const cid       = new URLSearchParams(window.location.search).get('id');

  const drop      = document.getElementById('resig-drop');
  const input     = document.getElementById('resig-input');
  const browseBtn = document.getElementById('resig-browse');
  const refreshBtn= document.getElementById('resig-refresh');
  const list      = document.getElementById('resig-list');

  if (!cid || !list) return;

  let inFlight = false;
  let lastUploadSig = null;     // firma (nombre+tamaño+mtime) del último archivo
  let lastUploadTs  = 0;        // timestamp del último intento (ms)
  const BIND = (el, type, fn) => {
    if (!el) return;
    el.__wired = el.__wired || {};
    const key = `on:${type}`;
    if (el.__wired[key]) return;
    el.addEventListener(type, fn);
    el.__wired[key] = true;
  };

  function render(items = []) {
    // De-dupe por key (o por nombre si no hay key)
    const seen = new Set();
    items = (items || []).filter(it => {
      const k = it?.key || `name:${it?.name}`;
      if (!k) return false;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = `<div class="cv-item"><span class="cv-name" style="opacity:.65">No files yet</span></div>`;
      return;
    }
    items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'cv-item';
      // Asumimos que _list_s3_with_prefix devuelve {name,url,key}
      row.innerHTML = `
        <span class="cv-name" title="${it.name}">${it.name}</span>
        <div class="cv-actions">
          <a class="btn" href="${it.url}" target="_blank" rel="noopener">Open</a>
          <button class="btn danger" data-key="${it.key}" type="button">Delete</button>
        </div>
      `;
      const delBtn = row.querySelector('.danger');
      BIND(delBtn, 'click', async (e) => {
        const key = e.currentTarget.getAttribute('data-key');
        if (!key) return;
        if (!confirm('Delete this resignation letter?')) return;
        await fetch(`${apiBase}/candidates/${cid}/resignations`, {
          method: 'DELETE',
          headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ key })
        });
        await loadResignations();
      });
      list.appendChild(row);
    });
  }

async function loadResignations() {
  try {
    const r = await fetch(`${apiBase}/candidates/${cid}/resignations`);
    const data = await r.json();
    console.debug('🔎 resignations GET →', data);
    // Acepta {items:[...]} o lista directa
    const items = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
    render(items);
  } catch (e) {
    console.warn('Failed to load resignations', e);
    render([]);
  }
}

  window.loadResignations = loadResignations;

  async function uploadResignationFile(file) {
    if (inFlight) return;
    inFlight = true;

    const isPdfByExt  = /\.(pdf)$/i.test(file?.name || '');
    const isPdfByMime = (file?.type || '').toLowerCase().startsWith('application/pdf');

    if (!isPdfByExt && !isPdfByMime) {
      alert('Only PDF is allowed for resignation letters.');
      inFlight = false;
      return;
    }

    const fd = new FormData();
    fd.append('file', file);

    try {
      drop?.classList.add('dragover');
      const r = await fetch(`${apiBase}/candidates/${cid}/resignations`, { method: 'POST', body: fd });
      const text = await r.text();
      if (!r.ok) throw new Error(text || 'Upload failed');
      // El backend devuelve {message, items}; podemos refrescar con loadResignations():
      await loadResignations();
    } catch (e) {
      console.error('Resignation upload failed', e);
      alert('Upload failed');
    } finally {
      drop?.classList.remove('dragover');
      if (input) input.value = '';
      setTimeout(() => { inFlight = false; }, 200);
    }
  }

  // Drag & Drop
  if (drop) {
    ['dragenter','dragover'].forEach(ev => BIND(drop, ev, e => {
      e.preventDefault(); e.stopPropagation(); drop.classList.add('dragover');
    }));
    ['dragleave','dragend','drop'].forEach(ev => BIND(drop, ev, e => {
      e.preventDefault(); e.stopPropagation(); drop.classList.remove('dragover');
    }));
    BIND(drop, 'drop', (e) => {
      const files = e.dataTransfer?.files;
      if (files?.length) uploadResignationFile(files[0]);
    });
    BIND(drop, 'click', (e) => {
      if ((e.target instanceof HTMLElement) && e.target.closest('.cv-actions')) return;
      openFilePicker(input, e);
    });
  }

  // Browse
  BIND(browseBtn, 'click', (e) => openFilePicker(input, e));
  BIND(input, 'change', () => { const f = input.files?.[0]; if (f) uploadResignationFile(f); });

  // Refresh
  BIND(refreshBtn, 'click', loadResignations);

  // Carga inicial
  loadResignations();
  // Drag & Drop (zona específica)
if (drop) {
  ['dragenter','dragover'].forEach(ev => BIND(drop, ev, e => {
    e.preventDefault(); e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    drop.classList.add('dragover');
  }));
  ['dragleave','dragend'].forEach(ev => BIND(drop, ev, e => {
    e.preventDefault(); e.stopPropagation();
    drop.classList.remove('dragover');
  }));
  BIND(drop, 'drop', (e) => {
    e.preventDefault(); e.stopPropagation();
    drop.classList.remove('dragover');

    // Safari: preferir items si existen
    const dt = e.dataTransfer;
    let file = null;
    if (dt?.items && dt.items.length) {
      for (const it of dt.items) {
        if (it.kind === 'file') { file = it.getAsFile(); break; }
      }
    } else if (dt?.files && dt.files.length) {
      file = dt.files[0];
    }
    if (file) uploadResignationFile(file);
  });

  // Click en la zona → abrir file picker
  BIND(drop, 'click', (e) => {
    if ((e.target instanceof HTMLElement) && e.target.closest('.cv-actions')) return;
    openFilePicker(input, e);
  });
}

})();
// configura el link del client version (solo lectura). El href definitivo lo termina de
// armar wireResumeBrandPicker(), que le agrega la vacante; esto es el fallback por si
// las oportunidades no cargan.
if (clientBtn && candidateId) {
  clientBtn.href = `resume-readonly.html?id=${candidateId}`;
}

// Indicador de "visto por el cliente": muestra si/ cuántas veces el cliente abrió este CV.
// Solo cuenta aperturas externas (las vistas internas del equipo se excluyen en el backend).
(function loadClientViewStats() {
  if (!candidateId) return;
  const row = document.querySelector('.header-buttons-row');
  if (!row) return;

  // Arranca escondido: un chip que dice "cargando" o "todavía nadie lo abrió" es ruido —
  // ocupa lugar para informar que NO pasó nada. Sólo aparece cuando hay algo que contar.
  const badge = document.createElement('span');
  badge.id = 'client-view-indicator';
  badge.className = 'pill hidden';
  badge.style.cssText =
    'display:inline-flex;align-items:center;gap:6px;font-weight:600;cursor:default;';
  row.appendChild(badge);

  const fmt = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return `today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  };

  const fmtLong = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString([], {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  };

  let popover = null;
  const closePopover = () => {
    if (popover) { popover.remove(); popover = null; }
    document.removeEventListener('click', onDocClick, true);
  };
  const onDocClick = (e) => {
    if (popover && !popover.contains(e.target) && e.target !== badge) closePopover();
  };

  const positionPopover = () => {
    if (!popover) return;
    const rect = badge.getBoundingClientRect();
    const width = popover.offsetWidth || 300;
    // Keep it inside the viewport horizontally (flip/clamp near the right edge).
    let left = rect.left + window.scrollX;
    const maxLeft = window.scrollX + document.documentElement.clientWidth - width - 12;
    if (left > maxLeft) left = Math.max(window.scrollX + 12, maxLeft);
    popover.style.top = `${rect.bottom + window.scrollY + 8}px`;
    popover.style.left = `${left}px`;
  };

  const openPopover = async () => {
    if (popover) { closePopover(); return; }
    popover = document.createElement('div');
    popover.style.cssText =
      'position:absolute;z-index:99999;width:300px;max-width:calc(100vw - 24px);max-height:340px;overflow-y:auto;' +
      'background:#fff;border:1px solid #e2e6ef;border-radius:14px;box-shadow:0 12px 32px rgba(15,23,42,.20);' +
      'padding:14px 16px;font-size:0.82rem;line-height:1.35;color:#2a2f45;box-sizing:border-box;';
    popover.innerHTML = '<div style="color:#888;">Loading…</div>';
    document.body.appendChild(popover);
    positionPopover();
    setTimeout(() => document.addEventListener('click', onDocClick, true), 0);

    try {
      const r = await fetch(`${candidatesApiBase()}/resume-tracking/candidate/${candidateId}/events`);
      if (!r.ok) throw new Error('http ' + r.status);
      const data = await r.json();
      const events = (data && data.events) || [];
      if (!events.length) {
        popover.innerHTML = '<div style="color:#888;">No detailed records yet.</div>';
        positionPopover();
        return;
      }
      const header = `<div style="font-weight:700;margin-bottom:8px;color:#1a7a44;">👁️ Client opens (${events.length})</div>`;
      const rows = events.map((ev) => {
        const loc = ev.location ? `📍 ${ev.location}` : '📍 Location unknown';
        const dev = ev.device ? ` · ${ev.device}` : '';
        return (
          `<div style="padding:7px 0;border-top:1px solid #f0f2f7;">` +
          `<div style="font-weight:600;">${fmtLong(ev.viewed_at)}</div>` +
          `<div style="color:#6b7280;font-size:0.76rem;margin-top:2px;">${loc}${dev}</div>` +
          `</div>`
        );
      }).join('');
      const note = '<div style="color:#9aa0ad;font-size:0.7rem;margin-top:8px;">Location is approximate (from IP).</div>';
      popover.innerHTML = header + rows + note;
      positionPopover();
    } catch (_) {
      if (popover) {
        popover.innerHTML = '<div style="color:#c0392b;">Could not load view details.</div>';
        positionPopover();
      }
    }
  };

  fetch(`${candidatesApiBase()}/resume-tracking/candidate/${candidateId}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const count = (data && data.view_count) || 0;
      if (count > 0) {
        const times = count === 1 ? '1 time' : `${count} times`;
        badge.textContent = `👁️ Seen by client · ${times}`;
        badge.title = 'Click to see when & where';
        badge.style.background = '#e6f7ed';
        badge.style.color = '#1a7a44';
        badge.style.cursor = 'pointer';
        badge.classList.remove('hidden');
        badge.addEventListener('click', (e) => { e.stopPropagation(); openPopover(); });
      }
      // count === 0: se queda escondido. Que no haya chip ES la señal de que el cliente
      // todavía no lo abrió; un chip gris diciéndolo ocupaba lugar para no aportar nada.
    })
    .catch(() => {
      badge.remove();
    });
})();
if (talentDropBtn && candidateId) {
  talentDropBtn.href = `resume-readonly.html?id=${candidateId}&view=talent-drop`;
}

/* ===== Qué vacante = qué marca del CV ==================================================
   El CV client-version sale con la marca de vintti.ai o con la de Vintti según la cuenta
   de la vacante, y la misma persona puede estar en las dos aguas (un proceso de Vintti AI
   y otro de Vintti normal). Antes el link no llevaba vacante y el backend miraba TODOS
   los procesos del candidato, así que a alguien mezclado se le mandaba siempre el CV con
   marca AI. Ahora el link lleva ?opportunity_id= y la marca sale de esa cuenta.

   El picker sólo aparece cuando las vacantes del candidato están MEZCLADAS (alguna de
   cuenta AI y alguna que no): es el único caso en que la elección cambia algo. Si todas
   son del mismo tipo —o hay una sola— el href se arma solo y el click abre directo.
   El botón de abrir es un <a> real y no window.open() para que ningún bloqueador de
   popups se coma el click. */
(function wireResumeBrandPicker(){
  if (!candidateId || (!clientBtn && !talentDropBtn)) return;

  const popup    = document.getElementById('cv-brand-popup');
  const listEl   = document.getElementById('cv-brand-options');
  const noteEl   = document.getElementById('cv-brand-note');
  const kickerEl = document.getElementById('cv-brand-kicker');
  const openEl   = document.getElementById('cv-brand-open');
  const closeEl  = popup?.querySelector('.cv-brand-close');
  if (!popup || !listEl || !openEl) return;

  let opps = [];
  let mode = 'client';   // 'client' | 'talent-drop'

  const isAiOpp = (opp) =>
    opp?.vintti_ai === true || opp?.vintti_ai === 1 ||
    ['true', 't', '1', 'yes'].includes(String(opp?.vintti_ai ?? '').toLowerCase().trim());

  function buildUrl(oppId, which){
    const qs = new URLSearchParams({ id: String(candidateId) });
    if (which === 'talent-drop') qs.set('view', 'talent-drop');
    if (oppId) qs.set('opportunity_id', String(oppId));
    return `resume-readonly.html?${qs.toString()}`;
  }

  // Mismo formato que el picker del AI Assistant: el "#id" desambigua cuando el candidato
  // está en dos batches del mismo rol y cliente.
  function optionLabel(opp){
    const fmt = window.formatCandidatePipelineStage;
    const stage = (typeof fmt === 'function')
      ? fmt(opp?.candidate_stage || opp?.opp_stage || '')
      : String(opp?.candidate_stage || opp?.opp_stage || '');
    const parts = [
      (opp.opp_position_name || 'Untitled position').trim(),
      (opp.client_name || '').trim(),
      stage
    ].filter(Boolean);
    return `${parts.join(' · ')} (#${opp.opportunity_id})`;
  }

  function selectedOppId(){
    return listEl.querySelector('input[name="cv-brand-opp"]:checked')?.value || '';
  }

  function paint(){
    const id  = selectedOppId();
    const opp = opps.find(o => String(o.opportunity_id) === String(id));

    // Este diálogo sólo aparece cuando las vacantes están mezcladas, así que cada una da
    // una marca distinta y "no elegir" no es una respuesta: hasta que haya una marcada el
    // botón queda apagado, en vez de abrir el CV con una marca que nadie eligió.
    if (!id) {
      openEl.removeAttribute('href');
      openEl.setAttribute('aria-disabled', 'true');
      if (noteEl) noteEl.textContent = 'Pick the vacancy this CV is going to.';
      return;
    }
    openEl.href = buildUrl(id, mode);
    openEl.removeAttribute('aria-disabled');
    if (!noteEl) return;
    const client = (opp?.client_name || '').trim();
    noteEl.textContent = isAiOpp(opp)
      ? `${client || 'This account'} is a Vintti AI account — the CV goes out with the vintti.ai branding.`
      : `${client || 'This account'} is a regular Vintti account — the CV goes out with the Vintti branding.`;
  }

  function render(){
    listEl.innerHTML = '';
    // Preselección conservadora, igual que el picker del AI Assistant: sólo la vacante del
    // hire, si es una de éstas. Si no, no se marca nada y hay que elegir — quien no elige
    // no se lleva un CV con la marca del cliente equivocado en silencio.
    const preselect = (window.__currentOppId &&
      opps.some(o => String(o.opportunity_id) === String(window.__currentOppId)))
        ? String(window.__currentOppId) : '';

    opps.forEach(opp => {
      const ai  = isAiOpp(opp);
      const row = document.createElement('label');
      row.className = `cv-brand-option${ai ? ' cv-brand-option--ai' : ''}`;

      const radio = document.createElement('input');
      radio.type  = 'radio';
      radio.name  = 'cv-brand-opp';
      radio.value = String(opp.opportunity_id);
      if (preselect && preselect === String(opp.opportunity_id)) radio.checked = true;

      const txt = document.createElement('span');
      txt.className = 'cv-brand-option-label';
      txt.textContent = optionLabel(opp);   // textContent: viene del backend

      row.appendChild(radio);
      row.appendChild(txt);
      if (ai) {
        const badge = document.createElement('span');
        badge.className = 'cv-brand-badge';
        badge.textContent = 'vintti.ai';
        row.appendChild(badge);
      }
      listEl.appendChild(row);
    });

    paint();
  }

  function closePicker(){ popup.classList.add('hidden'); }
  function openPicker(which){
    mode = which;
    if (kickerEl) kickerEl.textContent = which === 'talent-drop' ? 'Talent Drop' : 'Client Version';
    render();
    popup.classList.remove('hidden');
  }

  listEl.addEventListener('change', paint);
  closeEl?.addEventListener('click', closePicker);
  popup.addEventListener('click', (e) => { if (e.target === popup) closePicker(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !popup.classList.contains('hidden')) closePicker();
  });
  openEl.addEventListener('click', () => closePicker());

  // Estado por defecto: los links siguen andando aunque el fetch falle.
  let needsPicker = false;

  function wire(btn, which){
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      if (!needsPicker) return;      // 0 o 1 vacante: el href ya es el correcto
      e.preventDefault();
      openPicker(which);
    });
  }
  wire(clientBtn, 'client');
  wire(talentDropBtn, 'talent-drop');

  fetchCandidateOpportunities(candidateId)
    .then(list => {
      opps = Array.isArray(list) ? list : [];
      // El picker existe sólo para resolver la ambigüedad de marca. Si todas las vacantes
      // caen del mismo lado —todas de cuentas AI o ninguna— la marca es la misma elija lo
      // que elija: preguntar sería fricción con una sola respuesta posible, y la mayoría
      // de los candidatos están en varias vacantes de Vintti normal. Sólo se pregunta
      // cuando hay mezcla, que es el caso que traía el CV con la marca equivocada.
      const mixed = opps.length > 1 && opps.some(isAiOpp) && !opps.every(isAiOpp);
      if (mixed) { needsPicker = true; return; }
      // Sin mezcla se fija la vacante en el href y el click abre directo. Cualquiera de
      // ellas da la misma marca, así que alcanza con la primera.
      const pick = opps.length ? opps[0].opportunity_id : '';
      if (clientBtn)     clientBtn.href     = buildUrl(pick, 'client');
      if (talentDropBtn) talentDropBtn.href = buildUrl(pick, 'talent-drop');
    })
    .catch(err => {
      // Sin la lista, el link queda como estaba: el backend cae a su fallback conservador.
      console.warn('⚠️ Client Version: could not load opportunities', err);
    });
})();

// muéstralos solo cuando la pestaña activa sea "resume"
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    const tabId = tab.dataset.tab;
    const show = tabId === 'resume';
    if (aiButton) aiButton.classList.toggle('hidden', !show);
    if (clientBtn) clientBtn.classList.toggle('hidden', !show);
    if (talentDropBtn) talentDropBtn.classList.toggle('hidden', !show);
  });
});

// si ya estás en "resume" al cargar
if (document.querySelector('.tab.active')?.dataset.tab === 'resume') {
  if (aiButton) aiButton.classList.remove('hidden');
  if (clientBtn) clientBtn.classList.remove('hidden');
  if (talentDropBtn) talentDropBtn.classList.remove('hidden');
}

(function wireHireReminders(){
  const API = candidatesApiBase();
  const cid = new URLSearchParams(location.search).get('id');
  if (!cid) return;

  const btn   = document.getElementById('btn-send-reminders');
  const cbLar = document.getElementById('rem-lara');
  const cbJaz = document.getElementById('rem-jazmin');
  const cbAm  = document.getElementById('rem-am');
  const rowAm = document.getElementById('rem-am-row');
  // Lucia desactivada: hire reminders queda solo con Lara y Jazmin.
  // const cbAgs = document.getElementById('rem-agustin');

  const cdLar = document.getElementById('cd-lar');
  const cdJaz = document.getElementById('cd-jaz');
  const cdAm  = document.getElementById('cd-am');
  // const cdAgs = document.getElementById('cd-agus');

  const msgLar = document.getElementById('msg-lar');
  const msgJaz = document.getElementById('msg-jaz');
  const msgAm  = document.getElementById('msg-am');
  // const msgAgs = document.getElementById('msg-agus');

  let currentReminder = null;
  let tickTimer = null;

  function showFireworks(msg="Thanks for completing — Vintti Hub appreciates you! 🎆"){
    const pop = document.createElement('div');
    pop.className = 'fireworks-pop';
    pop.innerHTML = `
      <div class="bubble">
        <img src="https://media.giphy.com/media/v1.Y2lkPTc5MGI3NjExa3JvZ2trdXZ0ZTNkdG1wdnBseG4xN3lqY2V3Z3g4cGZiaGd5bTNtZSZlcD12MV9naWZzX3NlYXJjaCZjdD1n/3o6Zt6ML6BklcajjsA/giphy.gif" alt="fireworks"/>
        <div style="font-weight:600; margin-top:6px">${msg}</div>
      </div>`;
    pop.addEventListener('click', ()=> pop.remove());
    document.body.appendChild(pop);
    setTimeout(()=> pop.remove(), 3500);
  }

  function fmtLeft(ms){
    if (ms <= 0) return "now";
    const s = Math.floor(ms/1000);
    const d = Math.floor(s/86400);
    const h = Math.floor((s%86400)/3600);
    const m = Math.floor((s%3600)/60);
    if (d>0) return `${d}d ${h}h`;
    if (h>0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function nextDue(pressISO, lastISO){
    // siguiente reminder = max(press_date, last_sent_at) + 24h
    const base = new Date(lastISO || pressISO || Date.now());
    return new Date(base.getTime() + 24*60*60*1000);
  }

  function paintCountdown(){
    if (!currentReminder) return;
    const press = currentReminder.press_date;
    const now = Date.now();

    const dueLar = nextDue(press, currentReminder.last_lar_sent_at);
    const dueJaz = nextDue(press, currentReminder.last_jaz_sent_at);
    // const dueAgs = nextDue(press, currentReminder.last_agus_sent_at);

    if (cdLar) cdLar.textContent = currentReminder.lar ? "Mission complete 🛸" : `Next reminder in ${fmtLeft(dueLar - now)}`;
    if (cdJaz) cdJaz.textContent = currentReminder.jaz ? "Mission complete 🛸" : `Next reminder in ${fmtLeft(dueJaz - now)}`;
    // El checkbox del AM solo aparece si le llega el recordatorio (am_applies lo decide el backend).
    if (rowAm) rowAm.style.display = currentReminder.am_applies ? '' : 'none';
    if (cdAm && currentReminder.am_applies){
      const dueAm = nextDue(press, currentReminder.last_am_sent_at);
      cdAm.textContent = currentReminder.am ? "Mission complete 🛸" : `Next reminder in ${fmtLeft(dueAm - now)}`;
    }
    // if (cdAgs) cdAgs.textContent = currentReminder.agus ? "Mission complete 🛸" : `Next reminder in ${fmtLeft(dueAgs - now)}`;
  }

  function startTicker(){
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(paintCountdown, 1000*30); // cada 30s es suficiente
    paintCountdown();
  }

async function loadReminder(){
  // 1) intenta cargar la fila actual
  let r = await fetch(`${API}/candidates/${cid}/hire_reminders`);
  let data = await r.json();

  // 2) si no existe, crea una (ensure) sin enviar mails
  if (!data || !data.reminder_id){
    const ens = await fetch(`${API}/candidates/${cid}/hire_reminders/ensure`, { method:'POST' });
    const out = await ens.json();
    // puede devolver created:false si ya existía
    data = (out && out.row) ? out.row : data;
  }

  currentReminder = data && data.reminder_id ? data : null;

  // 3) pinta UI
  if (!currentReminder){
    [cbLar, cbJaz, cbAm].forEach(cb=> cb && (cb.checked = false));
    [cdLar, cdJaz, cdAm].forEach(c=> c && (c.textContent = '—'));
    if (rowAm) rowAm.style.display = 'none';
    return;
  }
  cbLar && (cbLar.checked = !!currentReminder.lar);
  cbJaz && (cbJaz.checked = !!currentReminder.jaz);
  cbAm && (cbAm.checked = !!currentReminder.am);
  // cbAgs && (cbAgs.checked = !!currentReminder.agus);

  msgLar.textContent = currentReminder.lar ? "Congrats — no more reminders 😎" : "";
  msgJaz.textContent = currentReminder.jaz ? "Congrats — no more reminders 😎" : "";
  if (msgAm) msgAm.textContent = currentReminder.am ? "Congrats — no more reminders 😎" : "";
  // msgAgs.textContent = currentReminder.agus ? "Congrats — no more reminders 😎" : "";

  startTicker();
}

async function createAndSend(){
  if (!currentReminder || !currentReminder.reminder_id){
    // por robustez, intenta ensure de nuevo
    await fetch(`${API}/candidates/${cid}/hire_reminders/ensure`, { method:'POST' });
  }

  btn.disabled = true;
  btn.textContent = 'Sending...';
  try{
    const r = await fetch(`${API}/candidates/${cid}/hire_reminders/press`, {
      method:'POST',
      headers:{'Content-Type':'application/json'}
      // ya no enviamos opportunity_id aquí
    });
    const out = await r.json();
    if (!r.ok) throw new Error(out?.error || 'Failed');

    currentReminder = out.row;
    // Al “press”, los checks siguen como estén (no los reseteamos)
    [msgLar, msgJaz, msgAm].forEach(m=> m && (m.textContent = '')); // limpio mensajes
    startTicker();
    showFireworks("Kickoff sent — Vintti Hub on it! 🎉"); // feedback UX
  }catch(e){
    console.error(e);
    alert('Failed to send reminders');
  }finally{
    btn.disabled = false;
    btn.textContent = 'Information Complete — Send Reminders';
  }
}

  async function patchCheck(field, value){
    if (!currentReminder?.reminder_id) return;
    const r = await fetch(`${API}/hire_reminders/${currentReminder.reminder_id}`, {
      method:'PATCH', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ [field]: !!value })
    });
    const row = await r.json();
    currentReminder = row;
    // mensaje + fueguitos si quedó en true
    if (value){
      const who = field === 'lar' ? 'Lara' : field === 'am' ? 'Pilar' : 'Jazmin';
      const el = field === 'lar' ? msgLar : field === 'am' ? msgAm : msgJaz;
      if (el) el.textContent = "Congrats — no more reminders 😎";
      showFireworks(`Thanks ${who}! Vintti Hub loves completed checkboxes ✨`);
    }
    paintCountdown();
  }

  // wire
  btn && btn.addEventListener('click', createAndSend);
  cbLar && cbLar.addEventListener('change', ()=> patchCheck('lar', cbLar.checked));
  cbJaz && cbJaz.addEventListener('change', ()=> patchCheck('jaz', cbJaz.checked));
  cbAm && cbAm.addEventListener('change', ()=> patchCheck('am', cbAm.checked));
  // cbAgs && cbAgs.addEventListener('change', ()=> patchCheck('agus', cbAgs.checked));

  // primera carga
  loadReminder();

  // refresco suave cada 2 min (por si un reminder se envió desde el cron)
  setInterval(loadReminder, 120000);
})();

});
/* === Normalizador global de fechas → "dd mmm yyyy" (es) ================== */
// Mapea "Sep", "Sept", "Set" → 9, etc (acepta esp/eng abreviado)
const _MES_IDX = {
  ene:1, jan:1,
  feb:2,
  mar:3,
  abr:4, apr:4,
  may:5, may_:5, // por si acaso
  jun:6,
  jul:7,
  ago:8, aug:8,
  sep:9, set:9, sept:9, sep_:9,
  oct:10,
  nov:11,
  dic:12, dec:12
};
const _MES_ES = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];

function formatDateHumanES(isoLikeOrPretty){
  if (!isoLikeOrPretty) return '';
  const s = String(isoLikeOrPretty).trim();

  // 1) ISO: YYYY-MM-DD o YYYY-MM-DDTHH:mm...
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const y = +m[1], mm = +m[2], dd = +m[3];
    if (y && mm && dd) return `${String(dd).padStart(2,'0')} ${_MES_ES[mm-1]} ${y}`;
  }

  // 2) “Mon, 01 Sep 2025” | “Lun, 01 Sep 2025” | “Mon 01 Sep 2025” | “01 Sep 2025” | “01 Sep”
  m = s.match(/(?:[A-Za-zÀ-ÿ]{2,3},?\s*)?(\d{1,2})[\s\/\-\.]+([A-Za-zÀ-ÿ\.]{3,5})\.?(?:[\s\/\-\.]+(\d{4}))?/);
  if (m) {
    const dd = +m[1];
    const monKey = m[2].toLowerCase().replace(/\./g,'').slice(0,4); // 'sept' → 'sept'
    const mm = _MES_IDX[monKey] || _MES_IDX[monKey.slice(0,3)];
    const y  = m[3] ? +m[3] : new Date().getFullYear();
    if (dd && mm) return `${String(dd).padStart(2,'0')} ${_MES_ES[mm-1]} ${y}`;
  }

  // 3) Si viene algo como “01/09/2025”
  m = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
  if (m) {
    const dd = +m[1], mm = +m[2], y = +m[3];
    if (dd && mm && y) return `${String(dd).padStart(2,'0')} ${_MES_ES[mm-1]} ${y}`;
  }

  return s; // no se pudo parsear, deja tal cual
}

// Reemplaza texto en nodos que ya están pintados
function _replaceDateText(node){
  if (!node) return;
  const raw = (node.textContent || '').trim();
  const pretty = formatDateHumanES(raw);
  if (pretty && pretty !== raw) node.textContent = pretty;
}

// ➊ Normaliza las fechas de la lista de salary updates (3ra columna)
(function forceSalaryListDates(){
  const box = document.getElementById('salary-updates-box');
  if (!box) return;

  const run = () => {
    box.querySelectorAll('.salary-entry').forEach((row, i) => {
      if (i === 0) return; // header
      const dateCell = row.querySelector('span:nth-child(3)');
      if (dateCell) _replaceDateText(dateCell);
    });
  };

  // correr ahora y observar cambios futuros
  run();
  const mo = new MutationObserver(run);
  mo.observe(box, { childList:true, subtree:true });
})();

// ➋ Normaliza cualquier “campo Date” en el tab Hire con layout Label arriba / valor abajo
(function normalizeGenericHireDates(){
  const hire = document.getElementById('hire');
  if (!hire) return;

  const run = () => {
    hire.querySelectorAll('.field').forEach(f => {
      const lab = f.querySelector('label');
      if (!lab) return;
      const txt = (lab.textContent || '').trim().toLowerCase();
      if (txt === 'date' || txt === 'fecha') {
        // valor suele estar en el primer elemento no-label dentro del field (evitamos inputs)
        const val = Array.from(f.children).find(el => el !== lab && el.tagName !== 'INPUT' && el.tagName !== 'SELECT' && el.tagName !== 'TEXTAREA');
        if (val) _replaceDateText(val);
      }
    });
  };

  // correr ahora y observar cambios en todo el tab
  run();
  const mo = new MutationObserver(run);
  mo.observe(hire, { childList:true, subtree:true });
})();

// ===========================================================================
// CV Review — gate de sales lead antes de que el CV salga al cliente.
//
// Advisory a propósito: el pill "Client Version" sigue funcionando. Bloquearlo daría
// falsa seguridad, porque resume-readonly.html?id=N no tiene token, el id es un entero
// secuencial y cualquiera puede compartir el link o exportar el PDF antes de aprobar.
// Lo que sí hacemos es mostrar el estado al lado, para que nadie mande a ciegas.
//
// El estado va scopeado a (candidato, oportunidad), no al candidato: la tabla `resume`
// tiene UNA fila por candidato, así que el mismo CV se comparte entre vacantes.
// ===========================================================================
(function wireCvReview(){
  const API = candidatesApiBase();
  const cid = new URLSearchParams(location.search).get('id');
  if (!cid) return;

  const openBtn  = document.getElementById('send-to-review-btn');
  const chip     = document.getElementById('cv-review-chip');
  const popup    = document.getElementById('cv-review-popup');
  const closeBtn = popup?.querySelector('.cv-review-close');
  const sel      = document.getElementById('cv-review-opportunity');
  const noteEl   = document.getElementById('cv-review-note');
  const histEl   = document.getElementById('cv-review-history');
  const errEl    = document.getElementById('cv-review-error');
  const sendBtn  = document.getElementById('cv-review-submit');
  const liCard   = document.getElementById('cv-review-li-card');
  const liWhy    = document.getElementById('cv-review-li-why');
  const liText   = document.getElementById('cv-review-li-text');
  if (!openBtn || !chip || !popup || !sel || !sendBtn) return;

  const me = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '')
    .toLowerCase().trim();

  let reviews = [];        // todas las rondas del candidato, cualquier oportunidad
  let reasonLabels = {};   // code -> label, del backend

  const headers = () => ({ 'Content-Type': 'application/json', 'X-User-Email': me });

  // --- estado por oportunidad ---------------------------------------------
  // La ronda más alta de esa oportunidad es la que manda.
  function latestFor(oppId){
    const id = Number(oppId);
    if (!id) return null;
    return reviews
      .filter(r => Number(r.opportunity_id) === id && r.status !== 'cancelled')
      .sort((a, b) => b.round - a.round)[0] || null;
  }

  const CHIP = {
    pending:  { text: '⏳ In review',   cls: 'cv-review-chip--pending'  },
    approved: { text: '✅ Approved',    cls: 'cv-review-chip--approved' },
    rejected: { text: '❌ Rejected',    cls: 'cv-review-chip--rejected' },
  };

  function paintChip(){
    // Sin ambigüedad = una sola oportunidad con review. Con varias, mostramos la más
    // reciente y el detalle aclara de cuál se trata: es mejor que no mostrar nada.
    const live = reviews.filter(r => r.status !== 'cancelled');
    if (!live.length){ chip.classList.add('hidden'); return; }
    const latest = live.slice().sort((a, b) =>
      new Date(b.requested_at) - new Date(a.requested_at))[0];
    const meta = CHIP[latest.status];
    if (!meta){ chip.classList.add('hidden'); return; }

    // La pestaña la gobierna setActiveTab() escondiendo la fila entera; acá sólo
    // decidimos si el chip tiene algo que decir.
    chip.className = `pill cv-review-chip ${meta.cls}`;
    chip.textContent = meta.text + (latest.round > 1 ? ` · round ${latest.round}` : '');
    chip.title = 'Open the review detail';
    chip.dataset.reviewId = String(latest.review_id);
  }

  // Cobertura de la JD, del lado de la recruiter. Es lo mismo que ve el sales lead, pero
  // acá importa por otro motivo: le dice qué puede arreglar de verdad. Lo que el material
  // fuente no respalda NO es un arreglo pendiente — es el candidato, y "arreglarlo" sería
  // inventar experiencia.
  // Espejo de reqFace() en assets/js/cv-review.js — docs/ no tiene bundler, así que son dos
  // copias a mano. Si tocás una, tocá la otra: estuvieron desincronizadas y esta vista
  // mostraba etiquetas que la otra ya había reemplazado.
  function reqFace(r){
    if (!r.counts) {
      return {
        assumed:  { cls:'nocount', label:"Doesn't count — taken for granted", tag:'taken for granted' },
        language: { cls:'nocount', label:"Doesn't count — checked in the interview", tag:'language' },
        soft:     { cls:'nocount', label:"Doesn't count — soft skill", tag:'soft skill' },
      }[r.no_score_reason] || { cls:'nocount', label:"Doesn't count", tag:'' };
    }
    if (r.status === 'described')  return { cls:'described',   label:'Described in the experience' };
    if (r.status === 'listed_only') return { cls:'listed_only', label:'Only listed — no role describes it' };
    return { cls:'missing',
             label: r.in_source === 'yes' ? 'Missing — you can add it' : 'Not in the CV' };
  }

  function requirementsHtml(reqs, summary, open){
    if (!reqs || !reqs.length) return '';
    const s = summary || {};
    const rows = reqs.map(r => {
      const f = reqFace(r);
      return `<li class="cvr-req cvr-req--${f.cls}">
        <div class="cvr-req-main">
          <b>${escapeHtml(r.requirement)}</b>
          ${f.tag ? `<i class="cvr-req-tag">${escapeHtml(f.tag)}</i>` : ''}
          <span class="cvr-req-status">${escapeHtml(f.label)}</span>
        </div>
        ${r.evidence ? `<p class="cvr-req-ev">\u201c${escapeHtml(r.evidence)}\u201d</p>` : ''}
        ${r.note ? `<p class="cvr-req-note">${escapeHtml(r.note)}</p>` : ''}
      </li>`;
    }).join('');
    return `<details class="cvr-reqs cv-review-reqs"${open ? ' open' : ''}>
      <summary>What the JD asked for${s.scorable
        ? ` <span class="cvr-reqs-count">${s.described || 0} of ${s.scorable} shown ·
            ${s.fixable_gaps || 0} you can close</span>`
        : (s.technical ? ` <span class="cvr-reqs-count">${s.described || 0} described</span>` : '')}</summary>
      ${s.incomplete ? `<p class="cvr-reqs-warn">⚠️ The job posting lists ${s.expected}
        requirements and only ${s.listed} could be checked.</p>` : ''}
      <p class="cvr-reqs-lead">Every technical requirement this CV shows is a share of the
        score. Only the gaps your originals back up are on you — the rest is the candidate
        not being a fit, and writing experience they don't have is worse than a low number.</p>
      <ul>${rows}</ul>
    </details>`;
  }

  // Qué dice cada veredicto y cómo se titula su comentario. Antes el estado era un chip
  // chiquito arriba a la derecha y el comentario un recuadro gris sin título, con el mismo
  // peso que la cobertura de la JD — y el comentario es LO ÚNICO que la recruiter tiene
  // que accionar. Acá manda el veredicto, después lo que dijo la persona, y las métricas
  // bajan a un renglón gris al pie.
  const VERDICT = {
    approved:  { cls: 'ok',      icon: '✅', head: 'Approved',
                 sub: 'This CV can go to the client.', label: 'Note' },
    rejected:  { cls: 'bad',     icon: '❌', head: 'Rejected',
                 sub: 'This candidate is not going to the client for this opening. '
                    + 'There is no new round to send.', label: 'Why' },
    changes_requested: { cls: 'changes', icon: '✏️', head: 'Changes requested',
                 sub: 'The candidate is still in play — fix the CV and send it back.',
                 label: 'What to change' },
    pending:   { cls: 'wait',    icon: '⏳', head: 'Waiting for the sales lead',
                 sub: '', label: 'Note' },
    cancelled: { cls: 'off',     icon: '—',  head: 'Withdrawn',
                 sub: 'This round was pulled back before anyone decided.', label: 'Note' },
  };

  function reviewDetailHtml(r, isLatest){
    const v = VERDICT[r.status] || VERDICT.pending;
    const bits = [];
    bits.push(`<div class="cv-review-hist-head">
        <b>Round ${r.round}</b> · ${escapeHtml(r.opp_position_name || 'Opportunity')}
        ${r.client_name ? '· ' + escapeHtml(r.client_name) : ''}
      </div>`);

    bits.push(`<div class="cv-review-verdict cv-review-verdict--${v.cls}">
        <span class="cv-review-verdict-icon">${v.icon}</span>
        <div>
          <b>${escapeHtml(v.head)}</b>${r.reviewed_by
            ? ` <span class="cv-review-verdict-by">by ${escapeHtml(r.reviewed_by)}</span>` : ''}
          ${v.sub ? `<span class="cv-review-verdict-sub">${escapeHtml(v.sub)}</span>` : ''}
        </div>
      </div>`);

    // Las razones como chips y no como "Reasons: a, b, c": son etiquetas de una lista fija
    // y se leen de un vistazo, que es lo que hace falta cuando hay varias.
    if (r.reasons?.length || r.reject_other) {
      const chips = (r.reasons || [])
        .map(c => `<span class="cv-review-reason">${escapeHtml(reasonLabels[c] || c)}</span>`)
        .join('');
      const other = r.reject_other
        ? `<span class="cv-review-reason">${escapeHtml(r.reject_other)}</span>` : '';
      bits.push(`<div class="cv-review-reasons">${chips}${other}</div>`);
    }

    if (r.reviewer_comment) {
      bits.push(`<figure class="cv-review-hist-comment cv-review-hist-comment--${v.cls}">
          <figcaption>${escapeHtml(v.label)}</figcaption>
          <blockquote>${escapeHtml(r.reviewer_comment)}</blockquote>
        </figure>`);
    }

    if (r.resume_drift) {
      bits.push('<div class="cv-review-hist-drift">⚠️ The CV changed after this round was submitted.</div>');
    }

    // Las métricas van juntas en UN renglón al pie: son contexto, no la decisión.
    const meta = [];
    if (r.ai_score !== null && r.ai_score !== undefined) {
      const rs = r.requirements_summary || {};
      meta.push(`JD coverage <b>${r.ai_score}</b>/100${rs.scorable
        ? ` · ${rs.described || 0} of ${rs.scorable} shown` : ''}`);
    } else if (r.ai_pending) {
      meta.push('JD coverage: scoring…');
    } else if (r.ai_error === 'no_jd') {
      meta.push('no job description on that opportunity');
    } else if (r.ai_error) {
      meta.push('could not be scored');
    } else if (r.score_basis) {
      meta.push(r.score_basis === 'no_scorable_requirements'
        ? 'the posting asks for nothing technical'
        : 'no requirements could be read from that posting');
    }
    const jh = r.job_hopping;
    if (jh && jh.state) {
      const txt = {
        unexplained: `<b>${jh.unexplained}</b> short stint(s) unexplained &middot; <b>&minus;${jh.penalty}</b>`,
        explained: `${jh.short} short stint(s), explained`,
        clean: 'no job hopping',
        no_history: 'one employer only',
        unreadable: 'job hopping: dates unreadable',
      }[jh.state];
      if (txt) meta.push(txt);
    }
    if (meta.length) {
      bits.push(`<div class="cv-review-hist-meta">${meta.join(' &nbsp;·&nbsp; ')}</div>`);
    }
    const reqs = requirementsHtml(r.jd_requirements, r.requirements_summary, isLatest);
    if (reqs) bits.push(reqs);
    // La clase del veredicto también en la tarjeta: es lo que pinta el borde izquierdo, y
    // con varias rondas apiladas eso es lo que deja ver el desenlace de cada una sin leer.
    return `<article class="cv-review-hist-item cv-review-hist-item--${v.cls}">${bits.join('')}</article>`;
  }

  function escapeHtml(s){
    return String(s ?? '').replace(/[&<>"']/g, c =>
      ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  }

  function paintHistory(){
    if (!histEl) return;
    const oppId = Number(sel.value);
    const list = reviews
      .filter(r => !oppId || Number(r.opportunity_id) === oppId)
      .sort((a, b) => b.round - a.round);
    histEl.innerHTML = list.length
      ? `<h4 class="cv-review-hist-title">Previous rounds</h4>${
          list.map((r, i) => reviewDetailHtml(r, i === 0)).join('')}`
      : '';
  }

  function paintSendButton(){
    const current = latestFor(sel.value);
    if (!sel.value) {
      sendBtn.disabled = true;
      sendBtn.textContent = 'Pick a vacancy first';
    } else if (current?.status === 'pending') {
      sendBtn.disabled = true;
      sendBtn.textContent = 'Already waiting for review';
    } else if (current?.status === 'rejected') {
      // Un rechazo es terminal: el candidato no va a esta vacante. El backend además lo
      // bloquea, así que ofrecer "Re-send" acá era invitarla a un 409.
      sendBtn.disabled = true;
      sendBtn.textContent = 'Rejected for this vacancy';
    } else if (current?.status === 'changes_requested') {
      // El caso para el que existe el botón: el sales lead pidió correcciones y ESTO es lo
      // que tiene que hacer la recruiter. Caía en el else y decía "Send to review", como si
      // fuera un envío nuevo — que es justo lo que no es.
      sendBtn.disabled = false;
      sendBtn.textContent = `Send the fix · round ${current.round + 1}`;
    } else if (current?.status === 'approved') {
      sendBtn.disabled = false;
      sendBtn.textContent = `Send again · round ${current.round + 1}`;
    } else {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send to review';
    }
  }

  // --- carga --------------------------------------------------------------
  function loadReasons(){
    return fetch(`${API}/cv_review_reasons`, { headers: headers() })
      .then(r => r.ok ? r.json() : { reasons: [] })
      .then(d => { (d.reasons || []).forEach(x => { reasonLabels[x.code] = x.label; }); })
      .catch(() => {});
  }

  function loadReviews(){
    return fetch(`${API}/candidates/${cid}/cv_reviews`, { headers: headers() })
      .then(r => r.ok ? r.json() : { reviews: [] })
      .then(d => { reviews = Array.isArray(d.reviews) ? d.reviews : []; paintChip(); })
      .catch(err => { console.warn('⚠️ CV review: could not load reviews', err); });
  }

  let oppsLoaded = false;
  function populateOpportunities(){
    if (oppsLoaded) return Promise.resolve();
    return fetchCandidateOpportunities(cid)
      .then(list => {
        // fetchCandidateOpportunities ya deduplica: GET /candidates/<id>/opportunities
        // devuelve el mismo opportunity_id varias veces por los joins de batch.
        sel.innerHTML = '';
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = list.length ? 'Pick a vacancy…' : 'No opportunities linked yet';
        sel.appendChild(blank);
        list.forEach(opp => {
          const o = document.createElement('option');
          o.value = String(opp.opportunity_id);
          // El "#id" desambigua cuando el candidato está en dos procesos del mismo rol
          // y cliente — pasa, y si no se ve se elige la vacante equivocada.
          o.textContent = [
            (opp.opp_position_name || 'Untitled position').trim(),
            (opp.client_name || '').trim(),
          ].filter(Boolean).join(' · ') + ` (#${opp.opportunity_id})`;
          sel.appendChild(o);
        });
        // Preselección sólo cuando no hay ambigüedad, igual que el picker del AI Assistant.
        if (list.length === 1) sel.value = String(list[0].opportunity_id);
        oppsLoaded = true;
      })
      .catch(err => {
        sel.innerHTML = '<option value="">Could not load opportunities</option>';
        console.warn('⚠️ CV review: could not load opportunities', err);
      });
  }

  // --- LinkedIn al día antes de mandar -------------------------------------
  // El score compara el CV contra el LinkedIn, y lo que tenemos es la copia de Coresignal,
  // que puede tener meses. Con más de 90 días el chequeo sólo avisa y la sales lead recibe
  // un "not scored". Pedirlo acá, antes de mandar, es lo que evita la vuelta de "pegalo y
  // re-corré". No traba: si no lo pega, el segundo click manda igual.
  const LI_PASTE_URL = `${API}/candidates/${encodeURIComponent(cid)}/linkedin_paste`;
  let liNeeded = false;      // hay que pedirle el LinkedIn
  let liWarned = false;      // ya se le avisó una vez: el próximo click manda sin él
  const liAge = (iso) => (Date.now() - new Date(iso.length === 10 ? iso + 'T12:00:00' : iso)) / 864e5;
  const liFmt = (iso) => new Date(iso.length === 10 ? iso + 'T12:00:00' : iso)
    .toLocaleDateString('en-US', { month: 'short', year: 'numeric' });

  function checkLinkedin(){
    liNeeded = false;
    liWarned = false;
    if (liCard) liCard.hidden = true;
    return fetch(LI_PASTE_URL, { headers: headers() })
      .then(r => r.ok ? r.json() : null)
      .then(st => {
        if (!st || !liCard) return;
        const days = st.stale_days || 90;
        const newest = [st.pasted_at, st.coresignal_as_of].filter(Boolean)
          .map(d => d.slice(0, 10)).sort().pop();
        if (newest && liAge(newest) <= days) return;
        liNeeded = true;
        liWhy.textContent = newest
          ? `The LinkedIn we have is from ${liFmt(newest)} — over ${days} days old, and the `
            + `profile may have changed. Paste the current Experience section so the CV is `
            + `checked against today's LinkedIn.`
          : `We don't have this candidate's LinkedIn yet. Paste the Experience section so the `
            + `CV can be checked against it.`;
        liCard.hidden = false;
      })
      .catch(() => {});   // si falla, se manda como siempre
  }

  function saveLinkedin(text){
    return fetch(LI_PASTE_URL, {
      method: 'PUT', headers: headers(), body: JSON.stringify({ text }),
    }).then(async r => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(body.error || `HTTP ${r.status}`), { body });
      // Que el bloque de Overview se entere sin recargar.
      document.dispatchEvent(new CustomEvent('li-paste:changed', { detail: body }));
      liNeeded = false;
      liCard.hidden = true;
      liText.value = '';
    });
  }

  // --- popup --------------------------------------------------------------
  function openPopup(preselectOppId){
    if (errEl) errEl.textContent = '';
    popup.classList.remove('hidden');
    checkLinkedin();
    window.cvChecklistReload?.();
    Promise.all([populateOpportunities(), loadReviews()]).then(() => {
      if (preselectOppId) sel.value = String(preselectOppId);
      paintHistory();
      paintSendButton();
    });
  }

  openBtn.addEventListener('click', () => openPopup());
  chip.addEventListener('click', () => {
    const latest = reviews.find(r => String(r.review_id) === chip.dataset.reviewId);
    openPopup(latest?.opportunity_id);
  });
  closeBtn?.addEventListener('click', () => popup.classList.add('hidden'));
  popup.addEventListener('click', e => { if (e.target === popup) popup.classList.add('hidden'); });
  sel.addEventListener('change', () => { paintHistory(); paintSendButton(); });

  sendBtn.addEventListener('click', () => {
    const oppId = Number(sel.value);
    if (!oppId) return;
    if (errEl) errEl.textContent = '';
    const pasted = (liText?.value || '').trim();
    if (liNeeded && pasted) {
      // Primero se guarda el LinkedIn: el score corre en el backend apenas se crea la
      // ronda y lee el LinkedIn en ese momento.
      sendBtn.disabled = true;
      const label0 = sendBtn.textContent;
      sendBtn.textContent = 'Saving LinkedIn…';
      saveLinkedin(pasted)
        .then(() => { sendBtn.disabled = false; sendBtn.textContent = label0; sendBtn.click(); })
        .catch(err => {
          if (errEl) errEl.textContent = err.message || 'Could not save the LinkedIn.';
          sendBtn.disabled = false;
          sendBtn.textContent = label0;
        });
      return;
    }
    if (liNeeded && !liWarned) {
      liWarned = true;
      if (errEl) errEl.textContent = 'Paste the current LinkedIn above — or click again to '
        + 'send without it (the LinkedIn check will show as "not scored").';
      liText?.focus();
      return;
    }
    // CV checklist de la pestaña Resume: avisa lo que falta, pero no frena.
    const missing = window.cvChecklistMissing ? window.cvChecklistMissing() : [];
    if (missing.length && !confirm(
      `The CV checklist isn't complete. Missing:\n\n• ${missing.join('\n• ')}\n\nSend anyway?`
    )) return;
    sendBtn.disabled = true;
    const label = sendBtn.textContent;
    sendBtn.textContent = 'Sending…';

    // Timeout explícito. Sin esto, cualquier atasco (backend caído, instancia de App
    // Runner despertando, proxy que se come la respuesta) se ve como "Sending…" para
    // siempre y sin un solo mensaje — que es exactamente lo que no hay que hacerle a
    // quien está esperando.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 90000);

    fetch(`${API}/candidates/${cid}/cv_reviews`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ opportunity_id: oppId, note: (noteEl?.value || '').trim() }),
      signal: ctl.signal,
    })
      .then(async r => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) {
          // Un 404 acá casi siempre significa "el backend no tiene esta ruta todavía":
          // o no se deployó, o el proceso local hay que reiniciarlo. Decirlo así ahorra
          // media hora de mirar la pantalla.
          const msg = r.status === 404
            ? `${API} doesn't have this endpoint (404). The backend with CV Review `
              + `isn't deployed there yet — or, if it's running locally, restart it.`
            : (body.error || `HTTP ${r.status}`);
          throw Object.assign(new Error(msg), { body });
        }
        return body;
      })
      .then(body => {
        if (noteEl) noteEl.value = '';
        if (errEl) errEl.textContent = '';
        return loadReviews().then(() => {
          paintHistory();
          paintSendButton();
          alert(`Sent to review (round ${body.review.round}). The sales lead has been `
              + `notified. The AI quality score is still running — it shows up here and in `
              + `their queue in a minute or so.`);
          popup.classList.add('hidden');
          // El score llega por atrás (hilo en el backend). Un refresh diferido para que
          // el chip y el historial lo muestren sin que haya que recargar la página.
          setTimeout(() => {
            loadReviews().then(() => { paintHistory(); paintSendButton(); });
          }, 45000);
        });
      })
      .catch(err => {
        // Ni already_pending ni rejected son un error del usuario: son información sobre
        // el estado del perfil. Se refresca para que el botón se ponga al día solo.
        if (err.body?.code === 'rejected') loadReviews();
        if (err.body?.code === 'already_pending') {
          loadReviews().then(() => { paintHistory(); paintSendButton(); });
        }
        if (errEl) errEl.textContent = err.body?.error || err.message || 'Could not send it.';
        sendBtn.disabled = false;
        sendBtn.textContent = label;
      });
  });

  // La visibilidad por pestaña la maneja setActiveTab(), que esconde
  // .header-buttons-row completa. Acá NO hay que agregar otro listener de .tab: el mío
  // leía `.tab.active`, que setActiveTab todavía no había actualizado, así que iba una
  // pestaña atrasado y el botón aparecía en Opportunities.
  openBtn.classList.remove('hidden');

  Promise.all([loadReasons(), loadReviews()]).then(paintChip);
})();

// ===========================================================================
// Menú ⋯ de la fila de acciones del Resume.
//
// Los tres ítems (Client Version, Talent Drop, Send to Sales Review) siguen siendo los
// MISMOS elementos con los mismos IDs — sólo cambiaron de lugar en el DOM. Todo el
// cableado que ya existía (hrefs que asigna el JS, listeners por getElementById) sigue
// funcionando sin tocarse.
// ===========================================================================
(function wireHeaderMoreMenu(){
  const btn  = document.getElementById('hdr-more-btn');
  const menu = document.getElementById('hdr-menu');
  if (!btn || !menu) return;

  const isOpen = () => !menu.hidden;

  function close(){
    if (!isOpen()) return;
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }

  function open(){
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    // Al primer ítem VISIBLE: "Send to Sales Review" arranca oculto hasta que carga el
    // estado del review, y enfocar algo escondido no mueve el foco a ningún lado.
    menu.querySelector('.hdr-menu-item:not(.hidden)')?.focus();
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();   // que no lo cierre el listener de "click afuera" de abajo
    isOpen() ? close() : open();
  });

  // Elegir una opción cierra el menú. Los dos <a> abren en otra pestaña, así que si no
  // se cerrara quedaría abierto atrás para cuando volvés.
  menu.addEventListener('click', (e) => {
    if (e.target.closest('.hdr-menu-item')) close();
  });

  document.addEventListener('click', (e) => {
    if (isOpen() && !e.target.closest('.hdr-more')) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) { close(); btn.focus(); }
  });

  // Cambiar de pestaña esconde la fila entera; dejar el menú abierto haría que reaparezca
  // desplegado al volver a Resume.
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', close));
})();


// --- LinkedIn de hoy, pegado a mano (para el CV Review) ---------------------------
// El CV Review compara el CV contra el LinkedIn del candidato, pero lo que tenemos de
// LinkedIn es la copia de Coresignal, que ellos refrescan cuando quieren (la de la review
// 196 tenía un año). Pegar la sección Experiencia la reemplaza mientras sea la más nueva.
// Mismo corte de 90 días que LINKEDIN_STALE_DAYS en backend/utils/cv_review_ai.py.
(function liPaste() {
  const card = document.getElementById('li-paste-card');
  const id = new URLSearchParams(location.search).get('id');
  if (!card || !id) return;
  const $ = (x) => document.getElementById(x);
  const status = $('li-paste-status'), text = $('li-paste-text'), msg = $('li-paste-msg');
  const save = $('li-paste-save'), clear = $('li-paste-clear'), details = $('li-paste-details');
  const url = `${candidatesApiBase()}/candidates/${encodeURIComponent(id)}/linkedin_paste`;
  const fmt = (iso) => {
    const d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
    return isNaN(d) ? iso : d.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const ageDays = (iso) => (Date.now() - new Date(iso.length === 10 ? iso + 'T12:00:00' : iso)) / 864e5;

  function paint(st) {
    const days = st.stale_days || 90;
    status.classList.remove('is-stale', 'is-fresh');
    const pastedWins = st.pasted_at && (!st.coresignal_as_of || st.pasted_at.slice(0, 10) >= st.coresignal_as_of);
    if (pastedWins) {
      const old = ageDays(st.pasted_at) > days;
      status.textContent = `Pasted on ${fmt(st.pasted_at)} — CV Review uses this.`
        + (old ? ` Over ${days} days old: paste it again if the profile changed.` : '');
      status.classList.add(old ? 'is-stale' : 'is-fresh');
    } else if (st.coresignal_as_of) {
      const old = ageDays(st.coresignal_as_of) > days;
      status.textContent = `Using the Coresignal copy of LinkedIn from ${fmt(st.coresignal_as_of)}.`
        + (old ? ` Over ${days} days old — missing jobs won't be penalized until you paste the current profile.` : '');
      status.classList.add(old ? 'is-stale' : 'is-fresh');
      if (old) details.open = true;
    } else {
      status.textContent = 'No LinkedIn data yet. Paste the Experience section so CV Review can compare it.';
      details.open = true;
    }
    if (st.pasted_text && !text.value) text.value = st.pasted_text;
    clear.hidden = !st.pasted_at;
    const summary = details.querySelector('summary');
    if (summary) summary.textContent = st.pasted_at ? 'Update the pasted LinkedIn' : 'Paste the current LinkedIn';
  }

  function request(method, body) {
    return fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `Error ${r.status}`);
      return data;
    });
  }

  function put(value, btn) {
    btn.disabled = true;
    msg.className = 'li-paste-msg';
    msg.textContent = 'Saving…';
    request('PUT', { text: value })
      .then((st) => {
        msg.textContent = value ? 'Saved. Re-run the CV Review to use it.' : 'Removed.';
        if (!value) text.value = '';
        paint(st);
        if (value) details.open = false;   // guardado: se pliega, el estado ya lo dice arriba
      })
      .catch((e) => { msg.className = 'li-paste-msg is-error'; msg.textContent = e.message; })
      .finally(() => { btn.disabled = false; });
  }

  save.addEventListener('click', () => {
    const v = text.value.trim();
    if (!v) { msg.className = 'li-paste-msg is-error'; msg.textContent = 'Paste the Experience section first.'; return; }
    put(v, save);
  });
  clear.addEventListener('click', () => put('', clear));

  // Lo pegado desde el popup de Send to Sales Review también cuenta.
  document.addEventListener('li-paste:changed', (e) => { text.value = ''; paint(e.detail || {}); });

  request('GET')
    .then(paint)
    .catch(() => { status.textContent = 'Could not load the LinkedIn status.'; });
})();
