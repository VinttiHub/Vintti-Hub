let emailToChoices = null;
let emailCcChoices = null;
const OPPORTUNITY_RICH_COMMENT_HANDLES = {
  overview: null,
  clientAbout: null,
  firstMeeting: null,
};
// Set Up Fee / Final Fee segun HubSpot (opportunity.hubspot_setup_fee y
// hubspot_final_fee). Son informativos: no los lee ningun dataset del dashboard
// ni las comisiones de AE, y por eso los inputs son readonly y no se persisten.
function renderHubspotMirrorFees(data){
  // 'money' se formatea como USD; 'text' va tal cual (Role Hired es texto libre y
  // MKT Collab es un multi-select que el sync guarda normalizado como "a; b").
  const fields = [
    ['hubspot-setup-fee-group',    'hubspot-setup-fee-input',    data?.hubspot_setup_fee,    'money'],
    ['hubspot-final-fee-group',    'hubspot-final-fee-input',    data?.hubspot_final_fee,    'money'],
    ['hubspot-final-salary-group', 'hubspot-final-salary-input', data?.hubspot_final_salary, 'money'],
    ['hubspot-role-hired-group',   'hubspot-role-hired-input',   data?.hubspot_role_hired,   'text'],
    ['hubspot-mkt-collab-group',   'hubspot-mkt-collab-input',   data?.hubspot_mkt_collab,   'text'],
  ];
  for (const [groupId, inputId, raw, kind] of fields) {
    const group = document.getElementById(groupId);
    const input = document.getElementById(inputId);
    if (!group || !input) continue;
    const vacio = (raw === null || raw === undefined || String(raw).trim() === '');
    if (vacio) {
      input.value = '';
      group.hidden = true;
      continue;
    }
    if (kind === 'money') {
      const value = Number(raw);
      if (Number.isNaN(value)) { input.value = ''; group.hidden = true; continue; }
      input.value = value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    } else {
      input.value = String(raw).trim();
    }
    group.hidden = false;
  }
}

// === MODEL helpers (normaliza, setea UI y guarda consistente) ===
const MODEL = {
  normalize(v){
    const s = (v ?? '').toString().trim().toLowerCase();
    if (!s) return '';
    if (s.startsWith('staff')) return 'staffing';
    if (s.startsWith('recr'))  return 'recruiting';
    // Llega desde HubSpot (propiedad Model del deal). Sin esta rama normalize()
    // devuelve '' y el change del select persiste un modelo equivocado.
    if (s.startsWith('project')) return 'project-based';
    return '';
  },
  toTitle(norm){           // 'staffing' -> 'Staffing'
    if (!norm) return '';
    if (norm === 'staffing') return 'Staffing';
    if (norm === 'project-based') return 'Project-Based';
    return 'Recruiting';
  },
  setUI(raw){
    const norm  = MODEL.normalize(raw);
    const title = MODEL.toTitle(norm);

    const d = document.getElementById('details-model'); // opciones: 'staffing' | 'recruiting'
    const m = document.getElementById('model-select');  // opciones: 'Staffing' | 'Recruiting'

    if (d) d.value = norm || '';
    if (m) m.value = title || '';

    // Actualiza visibilidad de fees si existe el helper
    if (typeof __fee_apply === 'function') __fee_apply();
  }
};

// === Date-only utils (sin TZ) ===
// === Fee visibility based on model ===
function hideRow(el, hidden=true){
  if (!el) return;
  const row = el.closest('.input-group') || el;    // hide whole row/group if possible
  row.style.display = hidden ? 'none' : '';
}

function applyFeeVisibility(modelValue){
  const isRecruiting = String(modelValue || '').toLowerCase() === 'recruiting';

  // IDs you already have on the page:
  const expectedFeeInput = document.getElementById('expected-fee-input');
  // If your "setup fee" is actually the plain fee field, leave this as 'fee-input'.
  // If you have a distinct setup-fee input, the next line will catch it too.
  const setupFeeInput    = document.getElementById('setup-fee-input') || document.getElementById('fee-input');

  hideRow(expectedFeeInput, isRecruiting);
  hideRow(setupFeeInput,    isRecruiting);
}

// Wire: whenever model changes (you already have both selects on the page)
['model-select','details-model'].forEach(id => {
  const sel = document.getElementById(id);
  if (sel) {
    sel.addEventListener('change', (e) => applyFeeVisibility(e.target.value));
  }
});

// Call once on load after you paint the data
function _applyFeeVisibilityFromData(d){
  // prefer exact field you fill during load
  const model = (d && d.opp_model) 
             || document.getElementById('details-model')?.value
             || document.getElementById('model-select')?.value
             || '';
  applyFeeVisibility(model);
}

function isYMD(s){ return /^\d{4}-\d{2}-\d{2}$/.test(String(s||'')); }
function pad2(n){ return String(n).padStart(2,'0'); }

// Convierte cualquier valor a 'YYYY-MM-DD' sin desfasar.
// - Si ya es 'YYYY-MM-DD' lo devuelve igual.
// - Si viene ISO con hora, usa *UTC* para extraer año/mes/día.
function toYMD(val){
  if (!val) return '';
  const s = String(val).trim();
  if (isYMD(s)) return s;

  const d = new Date(s);
  if (isNaN(d)) return '';
  const y = d.getUTCFullYear();
  const m = pad2(d.getUTCMonth()+1);
  const day = pad2(d.getUTCDate());
  return `${y}-${m}-${day}`;
}

// Diferencia de días entre "hoy" y un 'YYYY-MM-DD' (todo en UTC, sin TZ)
function daysSinceYMD(ymd){
  if (!ymd || !isYMD(ymd)) return '—';
  const [Y,M,D] = ymd.split('-').map(Number);
  const today = new Date();
  const utcToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const utcThat  = Date.UTC(Y, (M-1), D);
  const diff = Math.floor((utcToday - utcThat) / 86400000);
  return Number.isFinite(diff) ? String(diff) : '—';
}

// === Emoji Picker boot + helpers ===
async function ensureEmojiPickerLoaded() {
  if (customElements.get('emoji-picker')) return;
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.type = 'module';
    s.src = 'https://unpkg.com/emoji-picker-element@^1/dist/index.js';
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}
(function syncBottomWithPublish(){
  const publishBtn  = document.getElementById('publish-career-btn');
  const headerWrap  = document.getElementById('header-actions');
  if (!publishBtn || !headerWrap) return;

  function applyWidth(){
    const w = publishBtn.getBoundingClientRect().width;
    if (w > 0) headerWrap.style.setProperty('--publish-w', `${w}px`);
  }
  // inicial
  applyWidth();
  // recalcula si cambia el tamaño de la ventana o fuentes
  window.addEventListener('resize', applyWidth);
  // por si hay fuentes web/estilos que cargan asíncrono
  setTimeout(applyWidth, 250);
})();

// Cierra pickers al hacer click fuera o con ESC
document.addEventListener('click', (e) => {
  document.querySelectorAll('.popup-emoji').forEach(p => {
    if (!p.closest('.emoji-anchor')?.contains(e.target)) p.style.display = 'none';
  });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.popup-emoji').forEach(p => p.style.display = 'none');
  }
});

const CAREER_TOOLS = [
  { label: "Problem Solving",      value: "problem-solving" },
  { label: "Teamwork",             value: "teamwork" },
  { label: "Time Management",      value: "time-management" },
  { label: "Adaptability",         value: "adaptability" },
  { label: "Critical Thinking",    value: "critical-thinking" },
  { label: "Leadership",           value: "leadership" },
  { label: "Creativity",           value: "creativity" },
  { label: "Technical Skills",     value: "technical-skills" },
  { label: "Interpersonal Skills", value: "interpersonal-skills" },
  { label: "Communication Skills", value: "communication-skills" }
];

// Helpers de normalización
const _toKey = s => (s||'').toString().trim().toLowerCase().replace(/\s+/g,'-').replace(/[^a-z0-9-]/g,'');
const LABEL_BY_SLUG = CAREER_TOOLS.reduce((m,o)=> (m[o.value]=o.label, m), {});
const SLUG_BY_LABEL = CAREER_TOOLS.reduce((m,o)=> (m[_toKey(o.label)]=o.value, m), {});

// Convierte entrada diversa → slug del Sheet
function toToolSlug(v){
  if (!v) return '';
  const s = String(v).trim();
  const asIs = LABEL_BY_SLUG[s] ? s : null;              // ya es slug válido
  if (asIs) return s;
  // ¿vino con label bonito?
  const fromLabel = SLUG_BY_LABEL[_toKey(s)];
  if (fromLabel) return fromLabel;
  // ¿vino algo libre? lo “slugificamos” para no romper:
  return _toKey(s);
}

// Prefill tolerante: acepta ['Problem Solving','problem-solving', ...]
function normalizeToolsArray(arr){
  if (!arr) return [];
  const raw = Array.isArray(arr) ? arr : parseToolsValue(arr);
  const slugs = raw.map(toToolSlug).filter(Boolean);
  // quita duplicados conservando orden
  return [...new Set(slugs)];
}

// --- HTML cleaner para Webflow (mantiene: ul/ol/li/p/br/b/strong/i/em/a) ---
function cleanHtmlForWebflow(raw) {
  if (!raw) return '';
  let s = String(raw);

  // normaliza NBSP
  s = s.replace(/\u00A0|&nbsp;/g, ' ');

  // quita spans y sus estilos inline
  s = s.replace(/<\s*span[^>]*>/gi, '').replace(/<\s*\/\s*span\s*>/gi, '');

  // elimina TODOS los atributos style="..."
  s = s.replace(/\sstyle="[^"]*"/gi, '');

  // elimina atributos event-handler (onClick, onMouseOver, etc) por seguridad
  s = s.replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '');

  // permite solo tags whitelisted, removiendo otras etiquetas pero dejando su contenido
  // (whitelist simple: ul,ol,li,p,br,b,strong,i,em,a)
  s = s.replace(/<(?!\/?(ul|ol|li|p|br|b|strong|i|em|a)(\s|>|\/))/gi, '&lt;');

  // limpia anchors peligrosos (javascript:) y deja solo href seguros
  s = s.replace(/<a([^>]+)>/gi, (m, attrs) => {
    // extrae href
    const hrefMatch = attrs.match(/\shref="([^"]*)"/i);
    const href = hrefMatch ? hrefMatch[1] : '';
    if (!href || /^javascript:/i.test(href)) {
      return '<a>';
    }
    // elimina todo atributo que no sea href/target/rel
    const safeAttrs = [];
    const hrefAttr   = ` href="${href}"`;
    const targetAttr = /\starget="/i.test(attrs) ? attrs.match(/\starget="[^"]*"/i)[0] : ' target="_blank"';
    const relAttr    = /\srel="/i.test(attrs) ? attrs.match(/\srel="[^"]*"/i)[0] : ' rel="noopener"';
    safeAttrs.push(hrefAttr, targetAttr, relAttr);
    return `<a${safeAttrs.join('')}>`;
  });

  // colapsa espacios múltiples
  s = s.replace(/[ \t]{2,}/g, ' ').trim();

  // micro-limpiezas de listas (opcional)
  s = s.replace(/<li>\s+/g, '<li>').replace(/\s+<\/li>/g, '</li>');

  return s;
}

// Monta Choices en #career-tools SIN permitir crear valores nuevos
function mountToolsDropdown(selected = []) {
  const sel = document.getElementById('career-tools');
  if (!sel) return;

  // opciones (value = slug, texto = label)
  sel.innerHTML = CAREER_TOOLS.map(o => `<option value="${o.value}">${o.label}</option>`).join('');

  if (window.toolsChoices) {
    try { window.toolsChoices.destroy(); } catch {}
  }

  window.toolsChoices = new Choices(sel, {
    removeItemButton: true,
    shouldSort: false,
    searchEnabled: true,
    allowHTML: true,
    duplicateItemsAllowed: false
  });

  // preselección (normaliza a slugs)
  normalizeToolsArray(selected).forEach(slug => {
    try { window.toolsChoices.setChoiceByValue(slug); } catch {}
  });

  // autosave siempre en SLUGS
  sel.addEventListener('change', () => {
    const slugs = window.toolsChoices.getValue(true); // ya son slugs (values del <option>)
    saveCareerField('career_tools', slugs);
    logOpportunityDetailTrack('opp-details-dropdown-career-tools');
  }, { signal: (window.__publishCareerAC || {}).signal });
}


async function refreshOpportunityData() {
  const oppId = getOpportunityId();
  if (!oppId) return null;
  try {
    const res = await fetch(`${API_BASE}/opportunities/${oppId}`, { cache: 'no-store' });
    const fresh = await res.json();
    window.currentOpportunityData = fresh || {};
    return fresh;
  } catch (e) {
    console.warn('⚠️ Could not refresh opportunity data before opening popup', e);
    return window.currentOpportunityData || {};
  }
}

function getOpportunityId() {
  const el = document.getElementById('opportunity-id-text');
  const fromDataset = (el?.getAttribute('data-id') || '').trim();
  if (fromDataset && fromDataset !== '—') return fromDataset;

  const fromQS = new URLSearchParams(location.search).get('id');
  if (fromQS) return fromQS;

  const fromText = (el?.textContent || '').trim();
  if (fromText && fromText !== '—') return fromText;

  return '';
}

/* ===========================================================
   Loading overlay
   El overlay ya viene visible desde el HTML, así que el usuario nunca ve la
   Opp vacía. Lo escondemos apenas terminamos de pintar el payload principal
   (/opportunities/<id>); todo lo secundario (hire, leads, traffic light) sigue
   hidratando por detrás. Si algo falla o tarda demasiado mostramos un estado
   de error con botón "Try again", así nadie necesita hacer refresh a mano.
   =========================================================== */
const OPP_LOADING_TIMEOUT_MS = 30000;

const __oppLoading = {
  el: null,
  watchdog: null,
  done: false,

  _refs() {
    if (!this.el) this.el = document.getElementById('opp-loading-overlay');
    return {
      overlay: this.el,
      title: document.getElementById('opp-loading-title'),
      sub: document.getElementById('opp-loading-sub'),
      retry: document.getElementById('opp-loading-retry'),
    };
  },

  start() {
    const { overlay, title, sub, retry } = this._refs();
    if (!overlay) return;
    this.done = false;
    overlay.classList.remove('is-hidden', 'is-error');
    if (title) title.textContent = 'Loading opportunity…';
    if (sub) sub.textContent = 'Bringing the latest data from the server.';
    if (retry) retry.classList.add('hidden');

    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      // Si el backend no respondió (cold start de App Runner, red, etc.) no
      // dejamos al usuario mirando un spinner infinito.
      this.fail('This is taking longer than usual. The server may be waking up.');
    }, OPP_LOADING_TIMEOUT_MS);
  },

  hide() {
    const { overlay } = this._refs();
    this.done = true;
    clearTimeout(this.watchdog);
    if (overlay) overlay.classList.add('is-hidden');
  },

  fail(message) {
    if (this.done) return;
    const { overlay, title, sub, retry } = this._refs();
    clearTimeout(this.watchdog);
    if (!overlay) return;
    overlay.classList.remove('is-hidden');
    overlay.classList.add('is-error');
    if (title) title.textContent = "We couldn't load this opportunity";
    if (sub) sub.textContent = message || 'Something went wrong while fetching the data.';
    if (retry) retry.classList.remove('hidden');
  },
};

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('opp-loading-retry')?.addEventListener('click', () => {
    __oppLoading.start();
    loadOpportunityData();
  });

  // Red de seguridad: si un error de JS impidió que loadOpportunityData()
  // arrancara, el overlay quedaría girando para siempre. Este timer garantiza
  // que el usuario siempre termine con un botón "Try again" a mano.
  setTimeout(() => {
    if (!__oppLoading.done && !__oppLoading.watchdog) {
      __oppLoading.fail('Something interrupted the page while loading.');
    }
  }, OPP_LOADING_TIMEOUT_MS);
});

function setCareerTrafficLight(state) {
  const el = document.getElementById('career-traffic-light');
  if (!el) return;
  const status = state.status || 'off';
  const tooltip = state.tooltip || '';
  el.classList.remove('status-published', 'status-archived', 'status-deleted', 'status-off');
  el.classList.add(`status-${status}`);
  if (tooltip) {
    el.setAttribute('data-tooltip', tooltip);
    el.setAttribute('aria-label', tooltip);
  }
}

function normalizeSheetActionValue(val) {
  return String(val || '').trim().toLowerCase();
}

function mapSheetActionToStage(actionValue) {
  const normalized = normalizeSheetActionValue(actionValue);
  if (normalized === 'archived') {
    return { status: 'archived', label: 'Archived' };
  }
  if (normalized === 'borrar') {
    return { status: 'deleted', label: 'Deleted' };
  }
  if (normalized === 'published' || !normalized) {
    return { status: 'published', label: 'Published' };
  }
  return { status: 'published', label: actionValue };
}

async function updateCareerSheetTrafficLight() {
  const oppId = getOpportunityId();
  if (!oppId) return;

  try {
    const res = await fetch(`${API_BASE}/careers/${encodeURIComponent(oppId)}/sheet_action`, {
      method: 'GET'
    });

    if (res.status === 404) {
      setCareerTrafficLight({
        status: 'off',
        tooltip: 'This opportunity is not published in the career site.'
      });
      return;
    }

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Sheet status lookup failed');

    const stage = mapSheetActionToStage(data.action);
    setCareerTrafficLight({
      status: stage.status,
      tooltip: stage.label
    });
  } catch (err) {
    console.warn('⚠️ Unable to load sheet status', err);
  }
}

window.hireCandidateId = null;
function stripHtmlToText(html) {
  if (!html) return '';
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const text = tmp.textContent || tmp.innerText || '';
  return text.replace(/\s+/g, ' ').trim();
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeHtmlEntities(value) {
  if (typeof document === 'undefined') {
    return String(value ?? '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'");
  }
  const textarea = document.createElement('textarea');
  textarea.innerHTML = String(value ?? '');
  return textarea.value;
}

function markdownizeInlineHtml(value) {
  return decodeHtmlEntities(
    String(value ?? '')
      .replace(/\u00A0|&nbsp;/g, ' ')
      .replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi, (_, content) => {
        const text = String(content).replace(/<[^>]+>/g, '').trim();
        return text ? `**${text}**` : '';
      })
      .replace(/<b\b[^>]*>([\s\S]*?)<\/b>/gi, (_, content) => {
        const text = String(content).replace(/<[^>]+>/g, '').trim();
        return text ? `**${text}**` : '';
      })
      .replace(/<em\b[^>]*>([\s\S]*?)<\/em>/gi, (_, content) => {
        const text = String(content).replace(/<[^>]+>/g, '').trim();
        return text ? `*${text}*` : '';
      })
      .replace(/<i\b[^>]*>([\s\S]*?)<\/i>/gi, (_, content) => {
        const text = String(content).replace(/<[^>]+>/g, '').trim();
        return text ? `*${text}*` : '';
      })
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<\/li>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(p|div|section|article|h[1-6])[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  );
}

function formatJobDescriptionForHtml(raw) {
  if (!raw) return '';
  const source = String(raw).trim();
  if (!source) return '';

  const headings = [
    'Job Title',
    'Role Summary',
    'Summary',
    'Overview',
    'About the Role',
    'Main Responsibilities',
    'Key Responsibilities',
    'Core Responsibilities',
    'Primary Responsibilities',
    'General Responsibilities',
    'Job Responsibilities',
    'Role Responsibilities',
    'Responsibilities',
    'Main Requirements',
    'Key Requirements',
    'Requirements',
    'Main Qualifications',
    'Key Qualifications',
    'Qualifications',
    'Skills',
    'Required Skills',
    'Nice to Haves',
    'Nice-to-Haves',
    'Nice to Have',
    'Nice-to-Have',
    'Must Haves',
    'Must-Haves',
    'Must Have',
    'Must-Have',
    'Preferred Qualifications',
    'Additional Information',
    "What you'll do",
    'What you’ll do',
    "What we're looking for",
    'What we’re looking for',
    'Who you are',
    'Who you’ll work with',
    'What you bring',
    'Your Qualifications',
    'Your Requirements',
    'Your Responsibilities',
    'Benefits',
    'Compensation',
    'Salary',
    'Budget',
    'Pay Range',
    'Rate',
    'Schedule',
    'Working Hours',
    'Work Hours',
    'Working Days',
    'Work Days',
    'Days Off',
    'Equipment Requirement',
    'Equipment Requirements',
    'Tools',
    'Location',
    'Details'
  ];
  const headingPrefixes = [
    'Main',
    'Key',
    'Core',
    'Primary',
    'General',
    'Job',
    'Role',
    'Required',
    'Preferred',
    'Additional',
    'Nice to',
    'Nice-to',
    'Must',
    'What you',
    "What you'll",
    'What you’ll',
    'What we',
    "What we're",
    'What we’re',
    'Who you',
    'Your'
  ];
  const scalarHeadings = [
    'Salary',
    'Budget',
    'Pay Range',
    'Rate',
    'Working Hours',
    'Work Hours',
    'Working Days',
    'Work Days',
    'Days Off',
    'Equipment Requirement',
    'Equipment Requirements'
  ];
  const headingPattern = headings.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const headingPrefixPattern = headingPrefixes.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const scalarHeadingPattern = scalarHeadings.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const standaloneMarkerPattern = String.raw`(?:[\p{Extended_Pictographic}\uFE0F\u200D]|\p{Emoji_Modifier})+`;
  const standaloneMarkerRe = new RegExp(`^${standaloneMarkerPattern}$`, 'u');
  const headingWithMarkerRe = new RegExp(`^(?:(${standaloneMarkerPattern})\\s+)?(${headingPattern})\\s*[:\\-]?\\s*(.*)$`, 'iu');
  const scalarHeadingOnlyRe = new RegExp(`^(?:${standaloneMarkerPattern}\\s+)?(?:${scalarHeadingPattern})\\s*:?$`, 'iu');
  const headingPrefixOnlyRe = new RegExp(`^(?:${standaloneMarkerPattern}\\s+)?(?:${headingPrefixPattern})\\s*:?$`, 'iu');
  const splitHeadingContinuationRe = /^(?:responsibilities|requirements|qualifications|skills|duties|tasks|overview|summary|information|haves?|to haves?|do|bring|are|looking for|work with)\s*:?$/i;
  const completeSplitHeadingRe = new RegExp(`^(?:${standaloneMarkerPattern}\\s+)?(?:${headingPattern})\\s*:?$`, 'iu');

  let text = markdownizeInlineHtml(source)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .replace(/\s+(\*\*[^*]{2,90}\*\*)\s*[-:]\s*/g, '\n$1: ')
    .replace(/^\s*(#{1,6})\s+/gm, '')
    .replace(/^\s*(\d+)[.)]\s+/gm, '- ')
    .replace(/(^|\n)\s*[-–—]\s+/g, '$1- ')
    .replace(/\s+•\s+/g, '\n- ')
    .trim();

  if (!/\*\*[^*]+\*\*/.test(text)) {
    text = text.replace(new RegExp(`\\b(${headingPattern})\\s+\\(([^)\\n]{2,50})\\)([ \\t]*:)?`, 'gi'), (match, heading, parenthetical, colon) => {
      if (!colon && heading.charAt(0) !== heading.charAt(0).toUpperCase()) return match;
      return `\n${heading} (${parenthetical}):`;
    });
    text = text.replace(new RegExp(`\\b(${headingPattern})\\b([ \\t]*:)?`, 'gi'), (match, heading, colon, offset, fullText) => {
      const before = fullText.slice(Math.max(0, offset - 2), offset);
      const after = fullText.slice(offset + match.length).trimStart();
      if (before.includes('(') || after.startsWith('(')) return match;
      if (!colon && heading.charAt(0) !== heading.charAt(0).toUpperCase()) return match;
      return `\n${heading}:`;
    });
  }

  const rawLines = text.split('\n')
    .map(line => line.trim().replace(/^\.\s+/, ''))
    .filter(line => line && !/^[-–—]\s*$/.test(line) && !/^[.,;:]+$/.test(line));
  const lines = [];
  const falseRangeBulletContextRe = /\b(working\s+hours?|schedule|salary|budget|pay\s+range|rate|compensation)\b\s*:/i;
  const timeTokenRe = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i;
  const moneyOrNumberTokenRe = /(?:[$€£]\s*)?\b\d[\d,]*(?:\.\d+)?\s*(?:usd|us\$|k|m|per\s+(?:month|hour|year|week))?/i;
  const startsLikeRangeContinuation = (value) => {
    const clean = String(value || '').trim();
    return timeTokenRe.test(clean) ||
      /^(?:[$€£]\s*)?\d[\d,]*(?:\.\d+)?\s*(?:usd|us\$|k|m|per\s+(?:month|hour|year|week))?\b/i.test(clean);
  };
  const shouldMergeFalseRangeBullet = (previous, bulletText) => {
    const prev = String(previous || '').trim();
    if (!prev || !startsLikeRangeContinuation(bulletText)) return false;
    return falseRangeBulletContextRe.test(prev) ||
      timeTokenRe.test(prev) ||
      moneyOrNumberTokenRe.test(prev);
  };
  const stripInlineMarkdown = (value) => String(value || '')
    .trim()
    .replace(/^\*\*([\s\S]+?)\*\*(\s*:)?$/, '$1$2')
    .replace(/^\*([\s\S]+?)\*(\s*:)?$/, '$1$2')
    .trim();
  const stripTrailingColon = (value) => stripInlineMarkdown(value).replace(/\s*:$/, '');
  const isLikelyHeadingFragment = (value) => {
    const clean = stripTrailingColon(value).replace(new RegExp(`^${standaloneMarkerPattern}\\s+`, 'u'), '');
    if (!clean || clean.length > 35) return false;
    if (/[.!?;,]$/.test(clean)) return false;
    return headingPrefixOnlyRe.test(value) || /^[A-Z][A-Za-z'’/&-]*(?:\s+[A-Z][A-Za-z'’/&-]*){0,2}$/.test(clean);
  };
  const shouldMergeSplitHeading = (previous, current) => {
    const prev = stripTrailingColon(previous);
    const curr = stripTrailingColon(current);
    if (!prev || !curr || !isLikelyHeadingFragment(prev)) return false;
    const combined = `${prev} ${curr}`;
    return completeSplitHeadingRe.test(combined) ||
      (headingPrefixOnlyRe.test(prev) && splitHeadingContinuationRe.test(curr));
  };
  const splitHeadingContinuationWithRestRe = /^(\*\*)?(responsibilities|requirements|qualifications|skills|duties|tasks|overview|summary|information|haves?|to haves?|do|bring|are|looking for|work with)\1\s*[:\-]?\s*(.*)$/i;
  const mergeSplitHeadingWithRest = (previous, current) => {
    const prev = stripTrailingColon(previous);
    if (!prev || !isLikelyHeadingFragment(prev)) return null;
    const match = String(current || '').trim().match(splitHeadingContinuationWithRestRe);
    if (!match) return null;
    const continuation = stripTrailingColon(match[2]);
    const rest = String(match[3] || '').trim();
    const combinedHeading = `${prev} ${continuation}`;
    if (!completeSplitHeadingRe.test(combinedHeading) &&
        !(headingPrefixOnlyRe.test(prev) && splitHeadingContinuationRe.test(continuation))) {
      return null;
    }
    return rest ? `${combinedHeading} ${rest}` : combinedHeading;
  };
  function isListHeading(value) {
    const lower = String(value || '').toLowerCase();
    return lower.includes('responsibilities') ||
      lower.includes('requirements') ||
      lower.includes('qualifications') ||
      lower.includes('required skills') ||
      /must[-\s]?have/.test(lower) ||
      /nice[-\s]?to[-\s]?have/.test(lower) ||
      lower.includes('what you') ||
      lower.includes('what we') ||
      lower.includes('who you') ||
      lower.includes('what you bring') ||
      lower.includes('benefits') ||
      lower.includes('compensation') ||
      lower.includes('schedule') ||
      lower.includes('tools') ||
      lower.includes('location') ||
      lower.includes('details');
  }
  const isCompleteHeadingOnlyLine = (value) => completeSplitHeadingRe.test(stripTrailingColon(value));
  const getHeadingTextFromLine = (value) => {
    const clean = stripTrailingColon(value).replace(new RegExp(`^${standaloneMarkerPattern}\\s+`, 'u'), '');
    return headings.find(h => h.toLowerCase() === clean.toLowerCase()) || clean;
  };
  const bulletLineRe = /^[-*•–—]\s+(.+)$/;
  const shouldContinuePreviousBullet = (previous, current) => {
    const prevMatch = String(previous || '').match(bulletLineRe);
    const currentText = String(current || '').trim();
    const currentPlain = stripInlineMarkdown(currentText);
    if (!prevMatch || !currentText) return false;
    if (bulletLineRe.test(currentText)) return false;
    if (standaloneMarkerRe.test(currentPlain)) return false;
    if (isCompleteHeadingOnlyLine(currentPlain) || scalarHeadingOnlyRe.test(currentPlain)) return false;
    if (mergeSplitHeadingWithRest(stripTrailingColon(previous), currentPlain)) return false;

    const prevText = prevMatch[1].trim();
    const prevLooksOpen = !/[.!?;:]$/.test(prevText) ||
      /\b(?:and|or|with|including|such as|like|in|of|for|to|from|between|using|across|plus)$/i.test(prevText);
    const currentLooksLikeContinuation = /^[a-z0-9(]/.test(currentPlain) ||
      /^[A-Z][A-Za-z0-9+/#.&-]*(?:,|\s+(?:and|or)\b|\s+[a-z])/.test(currentPlain);

    return prevLooksOpen && currentLooksLikeContinuation;
  };
  const looksLikeStructuralLine = (value) => {
    const clean = stripInlineMarkdown(value);
    return bulletLineRe.test(clean) ||
      standaloneMarkerRe.test(clean) ||
      isCompleteHeadingOnlyLine(clean) ||
      scalarHeadingOnlyRe.test(clean);
  };
  const lineLooksOpen = (value) => {
    const clean = stripInlineMarkdown(value).trim();
    if (!clean) return false;
    return !/[.!?;:]$/.test(clean) ||
      /\b(?:and|or|with|including|such as|like|in|of|for|to|from|between|using|across|plus|via|through|within|without|by|as|on|at)$/i.test(clean);
  };
  const lineLooksLikeContinuation = (value) => {
    const clean = stripInlineMarkdown(value).trim();
    if (!clean || looksLikeStructuralLine(clean)) return false;
    if (mergeSplitHeadingWithRest('', clean)) return false;
    return /^[a-z0-9(]/.test(clean) ||
      /^(?:and|or|with|including|such as|like|plus|via|through|within|without|by|as|on|at)\b/i.test(clean) ||
      /^[A-Z][A-Za-z0-9+/#.&-]*(?:,|\s+(?:and|or|with)\b|\s+[a-z])/.test(clean);
  };
  const shouldContinuePreviousLine = (previous, current) => {
    const prev = String(previous || '').trim();
    const curr = String(current || '').trim();
    if (!prev || !curr) return false;
    if (looksLikeStructuralLine(curr)) return false;
    if (isCompleteHeadingOnlyLine(prev) || scalarHeadingOnlyRe.test(prev)) return false;
    if (shouldMergeSplitHeading(prev, curr)) return false;
    return lineLooksOpen(prev) && lineLooksLikeContinuation(curr);
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const next = rawLines[i + 1];
    const cleanLine = stripInlineMarkdown(line);
    const cleanNext = stripInlineMarkdown(next);
    if (standaloneMarkerRe.test(cleanLine) && cleanNext && !/^[-–—]\s*$/.test(cleanNext)) {
      lines.push(`${cleanLine} ${cleanNext}`);
      i += 1;
      continue;
    }
    if (lines.length && scalarHeadingOnlyRe.test(lines[lines.length - 1]) && !/^[-*•–—]\s+/.test(line)) {
      lines[lines.length - 1] = `${lines[lines.length - 1].replace(/\s*:?\s*$/, ':')} ${line}`;
      continue;
    }
    if (lines.length) {
      const mergedSplitHeading = mergeSplitHeadingWithRest(lines[lines.length - 1], line);
      if (mergedSplitHeading) {
        lines[lines.length - 1] = mergedSplitHeading;
        continue;
      }
    }
    if (lines.length && shouldMergeSplitHeading(lines[lines.length - 1], line)) {
      lines[lines.length - 1] = `${stripTrailingColon(lines[lines.length - 1])} ${stripTrailingColon(line)}`;
      continue;
    }
    if (lines.length &&
        isCompleteHeadingOnlyLine(lines[lines.length - 1]) &&
        isListHeading(getHeadingTextFromLine(lines[lines.length - 1])) &&
        !isCompleteHeadingOnlyLine(line) &&
        !/^[-*•–—]\s+/.test(line)) {
      lines[lines.length - 1] = `${stripTrailingColon(lines[lines.length - 1])} ${line}`;
      continue;
    }
    if (lines.length && shouldContinuePreviousBullet(lines[lines.length - 1], line)) {
      lines[lines.length - 1] = `${lines[lines.length - 1]} ${stripInlineMarkdown(line)}`;
      continue;
    }
    if (lines.length && shouldContinuePreviousLine(lines[lines.length - 1], line)) {
      lines[lines.length - 1] = `${lines[lines.length - 1]} ${stripInlineMarkdown(line)}`;
      continue;
    }
    const bulletContinuation = line.match(bulletLineRe);
    if (bulletContinuation && lines.length) {
      const previous = lines[lines.length - 1];
      const continuation = bulletContinuation[1].trim();
      if (scalarHeadingOnlyRe.test(previous) && startsLikeRangeContinuation(continuation)) {
        lines[lines.length - 1] = `${previous.replace(/\s*:?\s*$/, ':')} ${continuation}`;
        continue;
      }
      if (shouldMergeFalseRangeBullet(previous, continuation)) {
        lines[lines.length - 1] = `${previous} - ${continuation}`;
        continue;
      }
    }
    lines.push(line);
  }
  const html = [];
  let inList = false;
  let lastListItemText = '';

  const closeList = () => {
    if (inList) {
      html.push('</ul>');
      inList = false;
      lastListItemText = '';
    }
  };

  const inline = (value) => escapeHtml(value)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1');
  const openList = () => {
    if (!inList) {
      html.push('<ul>');
      inList = true;
    }
  };

  lines.forEach((line) => {
    const bullet = line.match(/^[-*•–—]\s+(.+)$/);
    if (bullet) {
      const item = bullet[1].replace(/^[-*•–—]\s+/, '');
      openList();
      html.push(`<li>${inline(item)}</li>`);
      lastListItemText = item;
      return;
    }

    if (inList && lastListItemText && shouldContinuePreviousBullet(`- ${lastListItemText}`, line)) {
      lastListItemText = `${lastListItemText} ${stripInlineMarkdown(line)}`;
      html[html.length - 1] = `<li>${inline(lastListItemText)}</li>`;
      return;
    }

    closeList();

    const markerParentheticalHeadingMatch = line.match(new RegExp(`^(?:(${standaloneMarkerPattern})\\s+)?(${headingPattern})\\s+\\(([^)\\n]{2,50})\\)\\s*[:\\-]?\\s*(.*)$`, 'iu'));
    const markerBoldParentheticalHeadingMatch = markerParentheticalHeadingMatch ? null : line.match(new RegExp(`^(?:(${standaloneMarkerPattern})\\s+)?\\*\\*(${headingPattern})\\s+\\(([^)\\n]{2,50})\\)\\*\\*\\s*[:\\-]?\\s*(.*)$`, 'iu'));
    const markerBoldHeadingMatch = markerParentheticalHeadingMatch || markerBoldParentheticalHeadingMatch ? null : line.match(new RegExp(`^(?:(${standaloneMarkerPattern})\\s+)?\\*\\*(${headingPattern})\\*\\*\\s*[:\\-]?\\s*(.*)$`, 'iu'));
    const boldHeadingMatch = markerParentheticalHeadingMatch || markerBoldParentheticalHeadingMatch || markerBoldHeadingMatch ? null : line.match(/^\*\*([^*]+)\*\*\s*[:\-]?\s*(.*)$/);
    const boldHeadingWithMarkerMatch = boldHeadingMatch
      ? boldHeadingMatch[1].match(new RegExp(`^(?:(${standaloneMarkerPattern})\\s+)?(${headingPattern})$`, 'iu'))
      : null;
    const headingMatch = markerParentheticalHeadingMatch || markerBoldParentheticalHeadingMatch || markerBoldHeadingMatch || boldHeadingWithMarkerMatch || boldHeadingMatch || line.match(headingWithMarkerRe);
    if (headingMatch) {
      const headingText = markerParentheticalHeadingMatch
        ? markerParentheticalHeadingMatch[2]
        : markerBoldParentheticalHeadingMatch
        ? markerBoldParentheticalHeadingMatch[2]
        : markerBoldHeadingMatch
        ? markerBoldHeadingMatch[2]
        : boldHeadingWithMarkerMatch
        ? boldHeadingWithMarkerMatch[2]
        : (boldHeadingMatch ? headingMatch[1] : headingMatch[2]);
      const marker = markerParentheticalHeadingMatch
        ? (markerParentheticalHeadingMatch[1] || '')
        : markerBoldParentheticalHeadingMatch
        ? (markerBoldParentheticalHeadingMatch[1] || '')
        : markerBoldHeadingMatch
        ? (markerBoldHeadingMatch[1] || '')
        : boldHeadingWithMarkerMatch
        ? (boldHeadingWithMarkerMatch[1] || '')
        : (boldHeadingMatch ? '' : (headingMatch[1] || ''));
      const canonicalHeading = headings.find(h => h.toLowerCase() === headingText.toLowerCase()) || headingText;
      const parenthetical = markerParentheticalHeadingMatch
        ? markerParentheticalHeadingMatch[3]
        : markerBoldParentheticalHeadingMatch
        ? markerBoldParentheticalHeadingMatch[3]
        : '';
      const headingLabel = escapeHtml(`${marker ? `${marker} ` : ''}${canonicalHeading}${parenthetical ? ` (${parenthetical})` : ''}`);
      const restText = markerParentheticalHeadingMatch
        ? markerParentheticalHeadingMatch[4]
        : markerBoldParentheticalHeadingMatch
        ? markerBoldParentheticalHeadingMatch[4]
        : markerBoldHeadingMatch
        ? markerBoldHeadingMatch[3]
        : boldHeadingWithMarkerMatch
        ? boldHeadingMatch[2]
        : (boldHeadingMatch ? headingMatch[2] : headingMatch[3]);
      const rest = restText ? inline(restText) : '';

      if (rest && isListHeading(canonicalHeading)) {
        html.push(`<p><strong>${headingLabel}</strong></p>`);
        openList();
        html.push(`<li>${rest}</li>`);
        lastListItemText = restText;
        return;
      }

      const needsColon = canonicalHeading === 'Job Title' ||
        scalarHeadings.some(h => h.toLowerCase() === canonicalHeading.toLowerCase());
      html.push(`<p><strong>${headingLabel}${needsColon ? ':' : ''}</strong>${rest ? ` ${rest}` : ''}</p>`);
      return;
    }

    html.push(`<p>${inline(line)}</p>`);
  });

  closeList();
  return html.join('');
}

function parseToolsValue(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.filter(Boolean).map(String);

  if (typeof val === 'string') {
    let s = val.trim();

    // Caso JSON: '["book","node"]'
    if (s.startsWith('[')) {
      try {
        const arr = JSON.parse(s);
        return Array.isArray(arr) ? arr.filter(Boolean).map(v => String(v).trim()) : [];
      } catch { /* fall through */ }
    }

    // Caso Postgres text[]: '{book,"react,js",node}'
    if (s.startsWith('{') && s.endsWith('}')) s = s.slice(1, -1);

    // Split simple por comas + quitar comillas externas
    return s
      .split(',')
      .map(t => t.replace(/^"(.*)"$/,'$1').replace(/\\"/g, '"').trim())
      .filter(Boolean);
  }

  return [];
}

function toggleActiveButton(command, button) {
  document.execCommand(command, false, '');
  button.classList.toggle('active');
}
// --- SPEED UPS: caché + prewarm de candidatos para búsquedas instantáneas ---
const API_BASE =
  (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    ? 'http://127.0.0.1:5000'
    : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';
const TRACK_PAGE = 'opp details';
const DELETE_OPPORTUNITY_ALLOWED_EMAILS = new Set([
  'pgonzales@vintti.com',
  'agustin@vintti.con',
  'lara@vintti.com'
]);
const APPLICANT_LINK_ALLOWED_EMAILS = new Set([
  'agustin@vintti.com',
  'agostina@vintti.com',
  'agustina@vintti.com',
  'pgonzales@vintti.com',
  'lara@vintti.com',
  'paz@vintti.com',
  'constanza@vintti.com',
  'valentina@vintti.com',
  'pilar@vintti.com',
  'julieta@vintti.com',
  'benjamin@vintti.com'
]);
const HIDDEN_HR_EMAILS = new Set([
  'agustina.barbero@vintti.com',
  'pilar.fernandez@vintti.com'
]);
let __recruiterEmails = null;
let __recruiterEmailsInFlight = null;

const quickDebounce = (fn, ms = 120) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');

async function getCurrentUserIdSafe() {
  if (typeof window.getCurrentUserId === 'function') {
    try {
      return await window.getCurrentUserId();
    } catch {}
  }
  const raw = window.localStorage?.getItem('user_id') || window.sessionStorage?.getItem('user_id');
  const id = raw != null ? Number(raw) : null;
  return Number.isFinite(id) ? id : null;
}

async function logOpportunityDetailTrack(buttonId) {
  if (!buttonId) return;
  try {
    const userId = await getCurrentUserIdSafe();
    if (userId == null) return;
    await fetch(`${API_BASE}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, button: String(buttonId), page: TRACK_PAGE }),
      credentials: 'include'
    });
  } catch (err) {
    console.debug('Track log failed:', err);
  }
}
// ===== AUTOSAVE infra para Career fields =====
const AUTOSAVE_MS = 350; // debounce
const _autosaveAbort = new Map(); // por-campo -> AbortController

const saveCareerField = quickDebounce(async (field, value) => {
  const oppId = getOpportunityId();
  if (!oppId) return;

  // Cancela petición previa del mismo campo
  try { _autosaveAbort.get(field)?.abort(); } catch {}
  const ac = new AbortController();
  _autosaveAbort.set(field, ac);

  const payload = { [field]: value };
  try {
    const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal
    });
    if (!res.ok) {
      const t = await res.text();
      console.warn(`❌ Autosave ${field} failed:`, t);
      showTinyToast('⚠️ error saving');
      return;
    }
    // keep local cache fresh
    window.currentOpportunityData = window.currentOpportunityData || {};
    window.currentOpportunityData[field] = value;
    showTinyToast('✅ saved');
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error(`❌ Autosave ${field}:`, err);
      showTinyToast('⚠️ network error');
    }
  }
}, AUTOSAVE_MS);
// 💾 Guardado inmediato (sin debounce) de múltiples campos career_*
async function saveCareerFieldsNow(patchObj) {
  const oppId = getOpportunityId();
  if (!oppId) throw new Error('Invalid Opportunity ID');

  const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patchObj)
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t || 'Failed to save career fields');
  }

  // Mantén el cache local coherente
  window.currentOpportunityData = Object.assign({}, window.currentOpportunityData || {}, patchObj);
}

// Mini toast sutil (esquina inferior)
function showTinyToast(msg){
  const el = document.createElement('div');
  el.textContent = msg;
  el.style.cssText = `
    position: fixed; left: 16px; bottom: 16px; z-index: 99999;
    background: #f6e9ff; color:#6b21a8; border:1px solid #e9d5ff;
    padding:8px 12px; border-radius:14px; font:600 12px/1.1 Inter, sans-serif;
    box-shadow:0 4px 12px rgba(0,0,0,.08); opacity:.98; transform: translateY(0);
    transition: all .25s ease;
  `;
  document.body.appendChild(el);
  setTimeout(()=>{ el.style.opacity=.0; el.style.transform='translateY(6px)'; setTimeout(()=>el.remove(), 220); }, 900);
}

// ===== Turbo =====
let turvoGameInterval = null;
let turvoGameScore = 0;
let turvoRefreshPromise = null;
let turvoAutoRefreshStarted = false;

function formatTurvoDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function setTurvoLastRefresh(value, rows) {
  const label = document.getElementById('turvo-last-refresh');
  if (!label) return;

  let lastValue = value;
  if (!lastValue && Array.isArray(rows) && rows.length) {
    lastValue = rows.reduce((latest, row) => {
      const candidate = row.last_refresh_date;
      if (!candidate) return latest;
      if (!latest) return candidate;
      return new Date(candidate) > new Date(latest) ? candidate : latest;
    }, '');
  }

  label.textContent = lastValue ? `Last refresh: ${formatTurvoDate(lastValue)}` : 'Last refresh: —';
}

function renderTurvoTable(rows) {
  const tbody = document.getElementById('turvo-table-body');
  if (!tbody) return;
  tbody.innerHTML = '';

  if (!Array.isArray(rows) || rows.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'turvo-empty';
    tr.innerHTML = '<td colspan="3">No Turbo meetings found yet.</td>';
    tbody.appendChild(tr);
    return;
  }

  const sorted = [...rows].sort((a, b) => {
    const aDate = new Date(a.meeting_date || 0).getTime();
    const bDate = new Date(b.meeting_date || 0).getTime();
    return bDate - aDate;
  });

  sorted.forEach((row) => {
    const tr = document.createElement('tr');

    const hrLeadTd = document.createElement('td');
    hrLeadTd.textContent = row.hr_lead || '—';

    const dateTd = document.createElement('td');
    dateTd.textContent = formatTurvoDate(row.meeting_date);

    const candidatesTd = document.createElement('td');
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.step = '1';
    input.value = row.candidates != null ? row.candidates : '';
    input.addEventListener('change', async () => {
      const value = input.value === '' ? 0 : Number(input.value);
      if (!Number.isFinite(value) || value < 0) {
        showTinyToast('⚠️ enter a valid number');
        input.value = row.candidates != null ? row.candidates : '';
        return;
      }
      input.disabled = true;
      try {
        const res = await fetch(`${API_BASE}/turvo/${row.turvo_id}/candidates`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ candidates: value }),
          credentials: 'include'
        });
        if (!res.ok) {
          const err = await res.text();
          throw new Error(err || 'Update failed');
        }
        row.candidates = value;
        showTinyToast('✅ saved');
      } catch (err) {
        console.error('Failed to update candidates:', err);
        showTinyToast('⚠️ could not save');
        input.value = row.candidates != null ? row.candidates : '';
      } finally {
        input.disabled = false;
      }
    });
    candidatesTd.appendChild(input);

    tr.appendChild(hrLeadTd);
    tr.appendChild(dateTd);
    tr.appendChild(candidatesTd);
    tbody.appendChild(tr);
  });
}

async function loadTurvoMeetings() {
  const opportunityId = getOpportunityId();
  if (!opportunityId) return;
  try {
    const res = await fetch(`${API_BASE}/turvo?opportunity_id=${encodeURIComponent(opportunityId)}`, {
      credentials: 'include'
    });
    const rows = await res.json();
    if (!res.ok) {
      throw new Error(rows?.error || 'Failed to load Turbo meetings');
    }
    renderTurvoTable(rows);
    setTurvoLastRefresh(null, rows);
  } catch (err) {
    console.error('Failed to load Turbo meetings:', err);
    renderTurvoTable([]);
  }
}

function syncTurvoMeetingsOnce() {
  const opportunityId = getOpportunityId();
  if (!opportunityId) return null;
  if (turvoAutoRefreshStarted) return turvoRefreshPromise;
  turvoAutoRefreshStarted = true;
  return refreshTurvoMeetings({ silent: true });
}

function startTurvoGame() {
  const arena = document.getElementById('turvo-game-arena');
  const target = document.getElementById('turvo-game-target');
  const scoreEl = document.getElementById('turvo-score');
  if (!arena || !target || !scoreEl) return;

  if (!target.dataset.bound) {
    target.addEventListener('click', () => {
      turvoGameScore += 1;
      scoreEl.textContent = String(turvoGameScore);
      moveTurvoTarget();
    });
    target.dataset.bound = 'true';
  }

  function moveTurvoTarget() {
    const maxX = Math.max(0, arena.clientWidth - target.offsetWidth);
    const maxY = Math.max(0, arena.clientHeight - target.offsetHeight);
    const x = Math.random() * maxX;
    const y = Math.random() * maxY;
    target.style.left = `${x}px`;
    target.style.top = `${y}px`;
  }

  moveTurvoTarget();
  turvoGameInterval = setInterval(moveTurvoTarget, 700);
}

function openTurvoRefreshModal() {
  const modal = document.getElementById('turvoRefreshModal');
  if (!modal) return;
  turvoGameScore = 0;
  const scoreEl = document.getElementById('turvo-score');
  if (scoreEl) scoreEl.textContent = '0';
  modal.classList.remove('hidden');
  clearInterval(turvoGameInterval);
  setTimeout(startTurvoGame, 50);
}

function closeTurvoRefreshModal() {
  const modal = document.getElementById('turvoRefreshModal');
  if (!modal) return;
  modal.classList.add('hidden');
  clearInterval(turvoGameInterval);
  turvoGameInterval = null;
}

async function refreshTurvoMeetings(options = {}) {
  const opportunityId = getOpportunityId();
  if (!opportunityId) return;
  if (turvoRefreshPromise) return turvoRefreshPromise;

  const silent = Boolean(options && options.silent);
  if (!silent) openTurvoRefreshModal();

  turvoRefreshPromise = (async () => {
  try {
    const res = await fetch(`${API_BASE}/turvo/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opportunity_id: opportunityId }),
      credentials: 'include'
    });
    const payload = await res.json();
    if (!res.ok) {
      throw new Error(payload?.error || 'Refresh failed');
    }
    const rows = payload.rows || [];
    renderTurvoTable(rows);
    setTurvoLastRefresh(payload.last_refresh_date, rows);
  } catch (err) {
    console.error('Failed to refresh Turbo meetings:', err);
    if (!silent) showTinyToast('⚠️ refresh failed');
  } finally {
    if (!silent) closeTurvoRefreshModal();
    turvoRefreshPromise = null;
  }
  })();

  return turvoRefreshPromise;
}

function getStoredUserEmail(){
  const stores = [window.localStorage, window.sessionStorage];
  for (const store of stores) {
    if (!store) continue;
    try {
      const raw = store.getItem('user_email');
      if (raw) return raw.toLowerCase().trim();
    } catch {}
  }
  return '';
}

async function getRecruiterEmailSet() {
  if (__recruiterEmails) return __recruiterEmails;
  if (__recruiterEmailsInFlight) return __recruiterEmailsInFlight;

  __recruiterEmailsInFlight = fetch(`${API_BASE}/users`, { credentials: 'include' })
    .then(res => res.json())
    .then(data => {
      const emails = new Set();
      if (Array.isArray(data)) {
        data.forEach(item => {
          const role = String(item?.role || '').toLowerCase().trim();
          if (!role.includes('recruiter')) return;
          const email = (item?.email_vintti || '').toLowerCase().trim();
          if (email && !HIDDEN_HR_EMAILS.has(email)) emails.add(email);
        });
      }
      __recruiterEmails = emails;
      return emails;
    })
    .catch(err => {
      console.warn('Failed to load recruiter directory:', err);
      __recruiterEmails = new Set();
      return __recruiterEmails;
    })
    .finally(() => { __recruiterEmailsInFlight = null; });

  return __recruiterEmailsInFlight;
}

function getCandidateIdFromPayload(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const raw = candidate.candidate_id ?? candidate.id ?? candidate.candidateId ?? null;
  if (raw == null) return null;
  const id = String(raw).trim();
  return id ? id : null;
}

function setupDeleteOpportunityControls(){
  const btn = document.getElementById('delete-opportunity-btn');
  const modal = document.getElementById('deleteOpportunityModal');
  if (!btn || !modal) return;

  const email = getStoredUserEmail();
  if (!DELETE_OPPORTUNITY_ALLOWED_EMAILS.has(email)) {
    btn.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');

  const cancelBtn = modal.querySelector('.delete-cancel-btn');
  const confirmBtn = modal.querySelector('.delete-confirm-btn');

  const closeModal = () => {
    modal.classList.add('hidden');
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Yes, delete';
    }
  };

  const openModal = () => {
    modal.classList.remove('hidden');
  };

  btn.addEventListener('click', openModal);
  cancelBtn?.addEventListener('click', closeModal);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal();
  });

  confirmBtn?.addEventListener('click', async () => {
    const opportunityId = getOpportunityIdStrict();
    if (!opportunityId) {
      alert('Invalid opportunity ID.');
      return;
    }

    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Deleting...';

    try {
      const res = await fetch(`${API_BASE}/opportunities/${opportunityId}`, {
        method: 'DELETE',
        credentials: 'include'
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(payload.error || 'Delete failed');
      }

      const fallback = document.getElementById('goBackButton')?.getAttribute('data-fallback') || '/opportunities.html';
      window.location.assign(fallback);
    } catch (err) {
      console.error('Delete opportunity failed:', err);
      alert('Unable to delete this opportunity. Please try again.');
      closeModal();
    }
  });
}

async function setupApplicantLinkButton(){
  const btn = document.getElementById('create-applicant-link-btn');
  if (!btn) return;

  const email = getStoredUserEmail();
  let isAllowed = APPLICANT_LINK_ALLOWED_EMAILS.has(email);
  if (!isAllowed) {
    const recruiterEmails = await getRecruiterEmailSet();
    isAllowed = recruiterEmails.has(email);
  }
  if (!isAllowed) {
    btn.classList.add('hidden');
    return;
  }

  btn.classList.remove('hidden');
  btn.addEventListener('click', () => {
    openApplicantLinkPopup();
  });
}

function buildApplicantFormUrl(position, opportunityId) {
  const url = new URL('applicant-form.html', window.location.href);
  if (position) {
    url.searchParams.set('role_position', position);
    url.searchParams.set('area', position);
  }
  if (opportunityId) {
    url.searchParams.set('opportunity_id', opportunityId);
  }
  return url.toString();
}

function setApplicantLinkStatus(message, tone) {
  const statusEl = document.getElementById('applicantLinkStatus');
  if (!statusEl) return;
  statusEl.textContent = message || '';
  statusEl.classList.remove('error', 'success');
  if (tone) statusEl.classList.add(tone);
}

function createOptionRow(value = '') {
  const row = document.createElement('div');
  row.className = 'dropdown-option-row';

  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Option text';
  input.value = value;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'remove-option-btn';
  removeBtn.textContent = 'Remove';
  removeBtn.addEventListener('click', () => row.remove());

  row.appendChild(input);
  row.appendChild(removeBtn);
  return row;
}

function resetApplicantLinkPopup() {
  const popup = document.getElementById('applicantLinkPopup');
  if (!popup) return;
  popup.querySelectorAll('.applicant-question').forEach(block => {
    const typeSelect = block.querySelector('.question-type');
    const titleInput = block.querySelector('.question-title');
    const optionsWrap = block.querySelector('.dropdown-options');
    const optionsList = block.querySelector('.options-list');
    if (typeSelect) typeSelect.value = '';
    if (titleInput) titleInput.value = '';
    if (optionsWrap) optionsWrap.classList.add('hidden');
    if (optionsList) optionsList.innerHTML = '';
    block.classList.remove('has-error');
    const errorEl = block.querySelector('.question-error');
    if (errorEl) errorEl.textContent = '';
  });
  const result = document.getElementById('applicantLinkResult');
  const linkInput = document.getElementById('applicantLinkUrl');
  if (result) result.classList.add('hidden');
  if (linkInput) linkInput.value = '';
  setApplicantLinkStatus('', '');
}

function setupApplicantLinkPopupInteractions() {
  const popup = document.getElementById('applicantLinkPopup');
  if (!popup || popup.dataset.ready === 'true') return;
  popup.dataset.ready = 'true';

  popup.querySelectorAll('.applicant-question').forEach(block => {
    const typeSelect = block.querySelector('.question-type');
    const optionsWrap = block.querySelector('.dropdown-options');
    const optionsList = block.querySelector('.options-list');
    const addBtn = block.querySelector('.add-option-btn');
    const titleInput = block.querySelector('.question-title');
    const ensureErrorEl = () => {
      let errorEl = block.querySelector('.question-error');
      if (!errorEl) {
        errorEl = document.createElement('div');
        errorEl.className = 'question-error';
        block.appendChild(errorEl);
      }
      return errorEl;
    };

    typeSelect?.addEventListener('change', () => {
      const isDropdown = typeSelect.value === 'dropdown';
      if (!optionsWrap || !optionsList) return;
      if (isDropdown) {
        optionsWrap.classList.remove('hidden');
        if (!optionsList.children.length) {
          optionsList.appendChild(createOptionRow());
        }
      } else {
        optionsWrap.classList.add('hidden');
      }
      if (!typeSelect.value) {
        block.classList.remove('has-error');
        const errorEl = block.querySelector('.question-error');
        if (errorEl) errorEl.textContent = '';
      }
    });

    titleInput?.addEventListener('input', () => {
      if (!typeSelect?.value) return;
      if (titleInput.value.trim()) {
        block.classList.remove('has-error');
        const errorEl = block.querySelector('.question-error');
        if (errorEl) errorEl.textContent = '';
      } else {
        const errorEl = ensureErrorEl();
        block.classList.add('has-error');
        errorEl.textContent = 'Please complete the question title.';
      }
    });

    addBtn?.addEventListener('click', () => {
      if (!optionsList) return;
      optionsList.appendChild(createOptionRow());
    });
  });

  const closeBtn = document.getElementById('closeApplicantLinkPopup');
  closeBtn?.addEventListener('click', () => popup.classList.add('hidden'));
  popup.addEventListener('click', (e) => {
    if (e.target === popup) popup.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !popup.classList.contains('hidden')) {
      popup.classList.add('hidden');
    }
  });

  const copyBtn = document.getElementById('copyApplicantLinkBtn');
  copyBtn?.addEventListener('click', async () => {
    const linkInput = document.getElementById('applicantLinkUrl');
    const value = (linkInput?.value || '').trim();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setApplicantLinkStatus('Link copied to clipboard.', 'success');
    } catch {
      linkInput?.select();
      document.execCommand('copy');
      setApplicantLinkStatus('Link copied to clipboard.', 'success');
    }
  });

  const saveBtn = document.getElementById('saveApplicantLinkBtn');
  saveBtn?.addEventListener('click', async () => {
    const opportunityId = getOpportunityIdStrict();
    if (!opportunityId) {
      setApplicantLinkStatus('Invalid opportunity ID.', 'error');
      return;
    }

    const blocks = Array.from(popup.querySelectorAll('.applicant-question'));
    const payload = {
      opportunity_id: Number(opportunityId),
      question_1: null,
      question_2: null,
      question_3: null,
      answer_question_1: null,
      answer_question_2: null,
      answer_question_3: null
    };

    let hasDropdownError = false;
    let hasTitleError = false;
    blocks.forEach((block, index) => {
      const title = (block.querySelector('.question-title')?.value || '').trim();
      const type = block.querySelector('.question-type')?.value || '';
      const optionsList = block.querySelectorAll('.options-list input');
      const options = Array.from(optionsList)
        .map(input => (input.value || '').trim())
        .filter(Boolean);

      if (type && !title) {
        hasTitleError = true;
        block.classList.add('has-error');
        let errorEl = block.querySelector('.question-error');
        if (!errorEl) {
          errorEl = document.createElement('div');
          errorEl.className = 'question-error';
          block.appendChild(errorEl);
        }
        errorEl.textContent = 'Please complete the question title.';
        return;
      }

      if (!title) return;

      const qKey = `question_${index + 1}`;
      const aKey = `answer_question_${index + 1}`;

      payload[qKey] = title;

      if (type === 'dropdown') {
        if (!options.length) {
          hasDropdownError = true;
          return;
        }
        payload[aKey] = JSON.stringify(options);
      } else {
        payload[aKey] = null;
      }
    });

    if (hasDropdownError) {
      setApplicantLinkStatus('Dropdown questions need at least one option.', 'error');
      return;
    }
    if (hasTitleError) {
      setApplicantLinkStatus('Add a title for every selected question type.', 'error');
      return;
    }

    saveBtn.disabled = true;
    setApplicantLinkStatus('Saving questions...', '');

    try {
      const res = await fetch(`${API_BASE}/linkedin_hub`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Unable to save applicant form.');
      }

      const position = (document.getElementById('details-opportunity-name')?.value || '').trim();
      const link = buildApplicantFormUrl(position, opportunityId);
      const linkInput = document.getElementById('applicantLinkUrl');
      const result = document.getElementById('applicantLinkResult');
      if (linkInput) linkInput.value = link;
      if (result) result.classList.remove('hidden');

      setApplicantLinkStatus('All set! Share this link with the applicant.', 'success');
    } catch (err) {
      console.error('Failed to save applicant link data:', err);
      setApplicantLinkStatus('Unable to save. Please try again.', 'error');
    } finally {
      saveBtn.disabled = false;
    }
  });
}

function openApplicantLinkPopup() {
  const popup = document.getElementById('applicantLinkPopup');
  if (!popup) return;
  setupApplicantLinkPopupInteractions();
  resetApplicantLinkPopup();
  popup.classList.remove('hidden');
}

// ⛔️ Acá vivían buildIndex/fetchAllCandidates/getCandidatesCached, más un
// "precalentamiento" que corría en cada carga de la página.
// Medido contra producción, GET /candidates devuelve ~258 MB y tarda ~20 s: el
// SELECT hace `c.*`, que arrastra `coresignal_scrapper` (~43 KB de JSON
// scrapeado por candidato). Encima nadie consumía el resultado en esta página
// —el buscador del pipeline pega contra /candidates/search?q=— y el
// localStorage.setItem() reventaba por cuota en silencio. Todo eliminado.
// Ojo: /candidates sigue siendo enorme para quien sí lo llama (main.js).
document.addEventListener('DOMContentLoaded', setupDeleteOpportunityControls);
document.addEventListener('DOMContentLoaded', setupApplicantLinkButton);

function getOpportunityIdStrict(){
  // tu helper ya hace esto, pero dejo versión corta que se apoya en el mismo <span>
  return (document.getElementById('opportunity-id-text')?.getAttribute('data-id') || '').trim();
}

async function setSheetActionForOpportunity(actionValue){
  const oppId = getOpportunityIdStrict();
  if (!oppId) { alert('❌ Invalid Opportunity ID'); return; }

  const isArchive = actionValue === 'Archived';
  const btnText = isArchive ? 'Archiving…' : 'Deleting…';
  const okText  = isArchive ? '✅ Archived on Sheet' : '✅ Marked as Borrar';
  const overlay = document.getElementById('email-overlay');
  const overlayMsg = document.getElementById('email-overlay-message');

  try{
    if (overlay && overlayMsg){
      overlayMsg.textContent = btnText;
      overlay.classList.remove('hidden');
    }

    // 1) Actualiza el Sheet
    const res = await fetch(`${API_BASE}/careers/${encodeURIComponent(oppId)}/sheet_action`, {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action: actionValue })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Sheet update failed');

    const stage = mapSheetActionToStage(actionValue);
    setCareerTrafficLight({ status: stage.status, tooltip: stage.label });

    // 2) Envía email a Angie
    const accionHumana = isArchive ? 'archivar' : 'borrar';
    const who = (localStorage.getItem('nickname') || 'Vintti HUB').trim();

    const subject = `Estado actualizado en el Sheet — Job ID ${oppId}`;
    const body = `
      <p>Hola Cami 😊</p>
      <p>La oportunidad con <strong>Job ID ${oppId}</strong> se cambió de estado a <strong>${accionHumana}</strong> en el sheet.</p>
      <p>¿Podrías revisarla y actualizarlo en el career site si aplica? ¡Gracias! 🙏</p>
      <p style="color:#666;font-size:12px;margin-top:12px;">Enviado automáticamente por ${who}</p>
    `;

    try {
      const mailRes = await fetch(`${API_BASE}/send_email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: ['camila@vintti.com'],
          cc: [],
          subject,
          body
        })
      });
      if (!mailRes.ok) {
        const err = await mailRes.text().catch(()=> '');
        console.warn('⚠️ Email send failed:', err);
        showFriendlyPopup(`${okText} — ⚠️ email no enviado`);
      } else {
        showFriendlyPopup(`${okText} — ✉️ email enviado a Cami`);
      }
    } catch (e) {
      console.warn('⚠️ Email send error:', e);
      showFriendlyPopup(`${okText} — ⚠️ email no enviado`);
    }
  }catch(err){
    console.error(err);
    alert('❌ Error updating Google Sheet: ' + (err.message || 'Unknown'));
  }finally{
    if (overlay) overlay.classList.add('hidden');
  }
}

// wire buttons
document.getElementById('pause-career-btn')?.addEventListener('click', () => {
  setSheetActionForOpportunity('Archived');
});
document.getElementById('delete-career-btn')?.addEventListener('click', () => {
  // si quieres confirmación adicional:
  if (confirm('⚠️ Set Action = “Borrar” for all rows with this Job ID?')) {
    setSheetActionForOpportunity('Borrar');
  }
});

// 🔹 Agregar candidato existente al pipeline
document.getElementById('popupAddExistingBtn').addEventListener('click', async () => {
  const input = document.getElementById('candidate-name');
  const candidateId = input.getAttribute('data-candidate-id');
  const name = input.value;
  const opportunityId = getOpportunityId();
  if (!candidateId || !opportunityId) return alert('❌ Select a candidate first');

  // Crear en tabla intermedia
  await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/opportunities/${opportunityId}/candidates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidate_id: candidateId })
  });

  // Mostrar tarjeta en el pipeline
  const cardTemplate = document.getElementById('candidate-card-template');
  const newCard = cardTemplate.content.cloneNode(true);
  newCard.querySelectorAll('.candidate-name').forEach(el => el.textContent = name);
  newCard.querySelector('.candidate-email').textContent = ''; // puedes mejorar esto si tienes el email
  newCard.querySelector('.candidate-img').src = `https://randomuser.me/api/portraits/lego/${candidateId % 10}.jpg`;
  newCard.querySelector('.candidate-status-dropdown')?.remove();
  document.querySelector('#contacted').appendChild(newCard); // agregar a columna inicial

  document.getElementById('candidatePopup').classList.add('hidden');
});
  const tabs = document.querySelectorAll('.nav-item');
  const sections = document.querySelectorAll('.detail-section');
  const indicator = document.querySelector('.nav-indicator');

  function activateTab(index) {
    tabs.forEach((t, i) => {
      t.classList.toggle('active', i === index);
      t.setAttribute('aria-selected', i === index ? 'true' : 'false');
      sections[i].classList.toggle('hidden', i !== index);
    });

    const tab = tabs[index];
    indicator.style.left = `${tab.offsetLeft}px`;
    indicator.style.width = `${tab.offsetWidth}px`;
  }

    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => {
        activateTab(index);

        // Si la pestaña es "Pipeline", cargar los candidatos
        if (tab.textContent.trim() === 'Pipeline') {
          loadPipelineCandidates();
        }
        if (tab.textContent.trim() === 'Turbo') {
          loadTurvoMeetings();
          syncTurvoMeetingsOnce();
        }
      });
    });

  activateTab(0);
  document.getElementById('turvo-refresh-btn')?.addEventListener('click', refreshTurvoMeetings);

  // ✅ Card toggle
  document.querySelectorAll('.card-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.overview-card');
      card.classList.toggle('open');
    });
  });

  // ✅ Copy button
  document.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.parentElement.querySelector('span').innerText;
      navigator.clipboard.writeText(id).then(() => {
        btn.title = "Copied!";
        setTimeout(() => btn.title = "Copy to clipboard", 2000);
      });
    });
  });

  // ✅ Cargar datos reales de la oportunidad
  loadOpportunityData();
  // Turbo ya se carga al hacer click en su pestaña; dispararlo también en el
  // load inicial sólo competía con el fetch principal (y syncTurvoMeetingsOnce
  // pega contra la API de Turvo, que es lenta).
  console.log('🔎 hireCandidateId after load:', window.hireCandidateId);

  document.querySelector('.job-header-right .header-btn').addEventListener('click', async () => {
  document.getElementById('emailPopup').classList.remove('hidden');

  const clientName = document.getElementById('client-name-input').value || '—';
  const positionName = document.getElementById('details-opportunity-name').value || '—';

  // 📩 Mensaje
  const jdHtml = formatJobDescriptionForHtml(document.getElementById('job-description-textarea').innerHTML) || '—';
  const message = `Hi<br><br>Job description ready, please review:<br><br>${jdHtml}`;
  document.getElementById('email-message').innerHTML = message;

  // 📝 Asunto
  const subject = `${clientName} - ${positionName} - Job Description`;
  document.getElementById('email-subject').value = subject;


  const toSelect = document.getElementById('email-to');
  const ccSelect = document.getElementById('email-cc');
  toSelect.innerHTML = '';
  ccSelect.innerHTML = '';

  const res = await fetch('https://7m6mw95m8y.us-east-2.awsapprunner.com/users');
  const users = await res.json();

  users.forEach(user => {
    const optionTo = document.createElement('option');
    optionTo.value = user.email_vintti;
    optionTo.textContent = user.user_name;
    toSelect.appendChild(optionTo);

    const optionCc = optionTo.cloneNode(true);
    ccSelect.appendChild(optionCc);
  });

if (emailToChoices) emailToChoices.destroy();
if (emailCcChoices) emailCcChoices.destroy();

emailToChoices = new Choices(toSelect, {
  removeItemButton: true,
  placeholder: true,
  shouldSort: false
});
emailCcChoices = new Choices(ccSelect, {
  removeItemButton: true,
  placeholder: true,
  shouldSort: false
});

// 🔹 Forzar clase visual compacta para que no colapse
document.querySelectorAll('.choices').forEach(el => {
  el.classList.add('compact-choices');
});


});

document.getElementById('closeEmailPopup').addEventListener('click', () => {
  document.getElementById('emailPopup').classList.add('hidden');
  
  // Limpiar campos del formulario
  if (emailToChoices) emailToChoices.clearStore();
  if (emailCcChoices) emailCcChoices.clearStore();
  document.getElementById('email-subject').value = '';
  document.getElementById('email-message').value = '';
});

const overlay = document.getElementById('email-overlay');
const overlayText = document.getElementById('email-overlay-message');

document.getElementById('sendEmailBtn').addEventListener('click', async () => {
  const btn = document.getElementById('sendEmailBtn');
  const toChoices = emailToChoices.getValue().map(o => o.value);
  const ccChoices = emailCcChoices.getValue().map(o => o.value);
  const subject = document.getElementById('email-subject').value;
  const message = document.getElementById('email-message').innerHTML;

  if (!toChoices.length || !subject || !message) {
    alert("❌ Fill in all required fields (To, Subject, Message)");
    return;
  }


  btn.disabled = true;
  overlayText.textContent = "Sending email...";
  overlay.classList.remove('hidden');

  try {
    const res = await fetch('https://7m6mw95m8y.us-east-2.awsapprunner.com/send_email', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ to: toChoices, cc: ccChoices, subject, body: message })
    });

    const result = await res.json();
    if (res.ok) {
      overlayText.textContent = "✅ Email sent successfully";
      setTimeout(() => {
        overlay.classList.add('hidden');
        document.getElementById('emailPopup').classList.add('hidden');
        
        // Limpiar campos del formulario
        if (emailToChoices) emailToChoices.clearStore();
        if (emailCcChoices) emailCcChoices.clearStore();
        document.getElementById('email-subject').value = '';
        document.getElementById('email-message').value = '';

        btn.disabled = false;
      }, 2000);
    } else {
      overlay.classList.add('hidden');
      alert("❌ Error sending email: " + (result.error || 'Unknown error'));
      btn.disabled = false;
    }
  } catch (err) {
    overlay.classList.add('hidden');
    console.error("❌ Error:", err);
    alert("❌ Failed to send email");
    btn.disabled = false;
  }
});
const richCommentsEnabled = window.RichComments && typeof window.RichComments.enhance === 'function';
const overviewCommentsTextarea = document.getElementById('comments-overview-textarea');
if (richCommentsEnabled && overviewCommentsTextarea) {
  OPPORTUNITY_RICH_COMMENT_HANDLES.overview = window.RichComments.enhance('comments-overview-textarea', {
    placeholder: 'Write internal comments here...',
    onBlur: (html) => {
      updateOpportunityField('comments', html);
      logOpportunityDetailTrack('opp-details-comment-overview');
    }
  });
} else if (overviewCommentsTextarea) {
  overviewCommentsTextarea.addEventListener('blur', async (e) => {
    await updateOpportunityField('comments', e.target.value);
    logOpportunityDetailTrack('opp-details-comment-overview');
  });
}

const clientAboutTextarea = document.getElementById('client-about-textarea');
if (richCommentsEnabled && clientAboutTextarea) {
  OPPORTUNITY_RICH_COMMENT_HANDLES.clientAbout = window.RichComments.enhance('client-about-textarea', {
    placeholder: 'Client background, culture, values...',
    onBlur: (html) => {
      updateAccountField('comments', html);
      logOpportunityDetailTrack('opp-details-comment-client');
    }
  });
} else if (clientAboutTextarea) {
  clientAboutTextarea.addEventListener('blur', async (e) => {
    await updateAccountField('comments', e.target.value);
    logOpportunityDetailTrack('opp-details-comment-client');
  });
}

const firstMeetingTextarea = document.getElementById('comments-firstmeeting-textarea');
if (richCommentsEnabled && firstMeetingTextarea) {
  OPPORTUNITY_RICH_COMMENT_HANDLES.firstMeeting = window.RichComments.enhance('comments-firstmeeting-textarea', {
    onBlur: (html) => {
      updateOpportunityField('opp_comments', html);
      logOpportunityDetailTrack('opp-details-comment-firstmeeting');
    }
  });
} else if (firstMeetingTextarea) {
  firstMeetingTextarea.addEventListener('blur', (e) => {
    updateOpportunityField('opp_comments', e.target.value);
    logOpportunityDetailTrack('opp-details-comment-firstmeeting');
  });
}

document.getElementById('interviewing-process-editor').addEventListener('blur', e => {
  updateOpportunityField('client_interviewing_process', e.target.innerHTML);
});

document.getElementById('start-date-input').addEventListener('blur', async (e) => {
  await updateOpportunityField('nda_signature_or_start_date', e.target.value);
});
document.getElementById('job-description-textarea').addEventListener('blur', e => {
  const cleanJobDescription = formatJobDescriptionForHtml(e.target.innerHTML);
  e.target.innerHTML = cleanJobDescription;
  updateOpportunityField('hr_job_description', cleanJobDescription);
  logOpportunityDetailTrack('opp-details-jd-save');
});

document.getElementById('close-date-input').addEventListener('blur', async (e) => {
  await updateOpportunityField('opp_close_date', e.target.value);
});

// CLIENT
document.getElementById('client-name-input').addEventListener('blur', async (e) => {
  await updateAccountField('client_name', e.target.value);
  updateJobDescriptionSummary();
});

document.getElementById('client-size-input').addEventListener('blur', async (e) => {
  await updateAccountField('size', e.target.value);
});

document.getElementById('client-state-input').addEventListener('blur', async (e) => {
  await updateAccountField('state', e.target.value);
});

document.getElementById('client-linkedin-input').addEventListener('blur', async (e) => {
  await updateAccountField('linkedin', e.target.value);
});

document.getElementById('client-website-input').addEventListener('blur', async (e) => {
  await updateAccountField('website', e.target.value);
});

document.getElementById('client-mail-input').addEventListener('blur', async (e) => {
  await updateAccountField('mail', e.target.value);
});

// DETAILS
document.getElementById('details-opportunity-name').addEventListener('blur', async (e) => {
  await updateOpportunityField('opp_position_name', e.target.value);
  updateJobDescriptionSummary();
});
document.getElementById('min-budget-input').addEventListener('blur', e =>
  updateOpportunityField('min_budget', e.target.value));

document.getElementById('max-budget-input').addEventListener('blur', e =>
  updateOpportunityField('max_budget', e.target.value));

document.getElementById('min-salary-input').addEventListener('blur', e =>
  updateOpportunityField('min_salary', e.target.value));

document.getElementById('max-salary-input').addEventListener('blur', e =>
  updateOpportunityField('max_salary', e.target.value));

document.getElementById('model-select').addEventListener('change', async (e) => {
  const norm  = MODEL.normalize(e.target.value);   // viene en Title Case del select
  const title = MODEL.toTitle(norm);
  // sincroniza el otro select sin disparar su change
  const other = document.getElementById('details-model');
  if (other) other.value = norm;
  if (typeof __fee_apply === 'function') __fee_apply();
  await updateOpportunityField('opp_model', title);
  updateJobDescriptionSummary();
  logOpportunityDetailTrack('opp-details-dropdown-model');
});

document.getElementById('years-experience-input').addEventListener('blur', e => {
  updateOpportunityField('years_experience', e.target.value);
  updateJobDescriptionSummary();
});

document.getElementById('fee-input').addEventListener('blur', e =>
  updateOpportunityField('fee', e.target.value));

document.getElementById('recording-input').addEventListener('blur', e =>
  updateOpportunityField('first_meeting_recording', e.target.value));
document.getElementById('deepdive-recording-input').addEventListener('blur', e =>
  updateOpportunityField('deepdive_recording', e.target.value));

document.getElementById('timezone-input').addEventListener('blur', e => {
  updateAccountField('timezone', e.target.value);
  updateJobDescriptionSummary();
});
function toNumOrNull(v){
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[, ]/g,'').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

document.getElementById('expected-fee-input').addEventListener('blur', e => {
  const val = toNumOrNull(e.target.value);
  // refleja normalizado en el input (opcional)
  e.target.value = (val ?? '') === '' ? '' : String(val);
  updateOpportunityField('expected_fee', val);
});

document.getElementById('expected-revenue-input').addEventListener('blur', e => {
  const val = toNumOrNull(e.target.value);
  e.target.value = (val ?? '') === '' ? '' : String(val);
  updateOpportunityField('expected_revenue', val);
});
// El contador "Number of interviewed candidates" se maneja íntegramente en
// pipeline.js (prefill + guardado en la columna correcta `cantidad_entrevistados`
// + integración Alex AI). Aquí se eliminó un handler duplicado que registraba un
// listener por cada blur de expected-revenue y guardaba en la columna equivocada.

document.getElementById('details-sales-lead').addEventListener('change', async (e) => {
  const emailValue = e.target.value; // el value es el email
  console.log('🟡 Sales Lead changed:', emailValue);

  await updateOpportunityField('opp_sales_lead', emailValue);
  logOpportunityDetailTrack('opp-details-dropdown-sales-lead');
});

document.getElementById('details-hr-lead').addEventListener('change', async (e) => {
  const emailValue = String(e.target.value || '').trim().toLowerCase();
  const valueToSend = emailValue || null;
  console.log('🟡 HR Lead changed:', emailValue);

  await updateOpportunityField('opp_hr_lead', valueToSend);
  logOpportunityDetailTrack('opp-details-dropdown-hr-lead');

  // ✅ Si se asigna, eliminar la alerta si existe
  const alertBox = document.getElementById('hr-alert');
  if (alertBox && valueToSend) alertBox.remove();
});


document.getElementById('details-model').addEventListener('change', async (e) => {
  const norm  = MODEL.normalize(e.target.value);   // viene en lowercase del select
  const title = MODEL.toTitle(norm);               // guardamos siempre 'Staffing'/'Recruiting'
  // sincroniza el otro select sin disparar su change
  const other = document.getElementById('model-select');
  if (other) other.value = title;
  if (typeof __fee_apply === 'function') __fee_apply();
  await updateOpportunityField('opp_model', title);
  updateJobDescriptionSummary();
  logOpportunityDetailTrack('opp-details-dropdown-model');
});
// AI Assistant logic
const AI_API_BASE =
  (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    ? 'http://127.0.0.1:5000'
    : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';

const aiBtn = document.getElementById('ai-assistant-btn');
const aiPopup = document.getElementById('ai-assistant-popup');
const aiClose = document.getElementById('ai-assistant-close');
const aiGo = document.getElementById('ai-assistant-go');

// Mostrar solo en pestaña "Job Description"
function showAIAssistantButton(tabName) {
  if (tabName === 'Job Description') {
    aiBtn.style.display = 'block';
  } else {
    aiBtn.style.display = 'none';
  }
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => {
    activateTab(index);

    const tabName = tab.textContent.trim();
    showAIAssistantButton(tabName);

    if (tabName === 'Pipeline') loadPipelineCandidates();
if (tabName === 'Candidates') {
  const opportunityId = getOpportunityId();
  if (opportunityId && opportunityId !== '—') {
    logOpportunityDetailTrack('opp-details-tab-batches');
    loadBatchesForOpportunity(opportunityId);
    loadPresentationTable(opportunityId);
  } else {
    console.error('Opportunity ID is invalid:', opportunityId);
  }
}
  });
});

// Deep-link de pestaña: ?tab=candidates abre esa solapa en vez de Overview. Lo usa el mail
// del client process check para dejar a la recruiter parada donde están sus batches, en vez
// de hacerla entrar por Overview y buscar la pestaña.
//
// Va con .click() y NO llamando a activateTab(): cada pestaña tiene efectos de carga
// colgados del listener (batches, pipeline, turbos) y hay DOS listeners distintos sobre los
// mismos .nav-item. Reimplementar eso acá los duplicaría y se desincronizaría al primer
// cambio. Además tiene que correr después de que los dos listeners estén registrados y
// después del activateTab(0) de arriba, que si no lo pisa.
(function openTabFromQuery() {
  const wanted = (new URLSearchParams(location.search).get('tab') || '').trim().toLowerCase();
  if (!wanted) return;
  const tab = Array.from(tabs).find(t => t.textContent.trim().toLowerCase() === wanted);
  if (tab) tab.click();
})();

// Botón abre popup
aiBtn.addEventListener('click', () => {
  // Precarga los links de Grain que ya tiene la opp (Overview → First Meeting / Deep Dive
  // Recording). Sin esto la recruiter los pegaba a mano y el JD Review, que lee esas
  // columnas, a veces no tenía contra qué comparar. Sólo si el campo del popup está vacío.
  [['ai-intro-link', 'recording-input'], ['ai-deep-dive-link', 'deepdive-recording-input']]
    .forEach(([popupId, oppId]) => {
      const popupEl = document.getElementById(popupId);
      const saved = (document.getElementById(oppId)?.value || '').trim();
      if (popupEl && !popupEl.value.trim() && /^https?:\/\//i.test(saved)) popupEl.value = saved;
    });
  aiPopup.classList.remove('hidden');
});

// Botón Close
aiClose.addEventListener('click', () => {
  aiPopup.classList.add('hidden');
});

async function requestJobDescription(payload, attempt = 1) {
  try {
    const res = await fetch(`${AI_API_BASE}/ai/generate_jd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(errText || 'Error generating job description');
    }

    return await res.json();
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    const isTransientNetworkError =
      err instanceof TypeError ||
      msg.includes('load failed') ||
      msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('timed out');

    if (attempt < 2 && isTransientNetworkError) {
      console.warn(`⚠️ AI Assistant transient error on attempt ${attempt}, retrying once...`, err);
      await new Promise(resolve => setTimeout(resolve, 1200));
      return requestJobDescription(payload, attempt + 1);
    }

    throw err;
  }
}

aiGo.addEventListener('click', async () => {
  const introLink = (document.getElementById('ai-intro-link')?.value || '').trim();
  const intro = (document.getElementById('ai-intro-transcript')?.value || '').trim();
  const deepDiveLink = (document.getElementById('ai-deep-dive-link')?.value || '').trim();
  const deepDive = (document.getElementById('ai-deep-dive-transcript')?.value || '').trim();
  const notes = (document.getElementById('ai-notes')?.value || '').trim();

  console.log("📤 Enviando a AI Assistant:", { introLink, intro, deepDiveLink, deepDive, notes });

  if (!introLink && !intro && !deepDiveLink && !deepDive && !notes) {
    alert("❌ Please fill at least one field");
    return;
  }

  aiGo.textContent = '⏳ Generating...';
  aiGo.disabled = true;

  try {
    const data = await requestJobDescription({
      intro_link: introLink,
      intro,
      deep_dive_link: deepDiveLink,
      deepDive,
      notes
    });
    console.log("📥 Respuesta de AI Assistant:", data);

    if (data.job_description) {
      const jd = formatJobDescriptionForHtml(data.job_description);

      // Mostrar y guardar en textarea
      document.getElementById('job-description-textarea').innerHTML = jd;

      // Guardar en la base de datos
      await updateOpportunityField('hr_job_description', jd);
      logOpportunityDetailTrack('opp-details-jd-ai-save');

      // Si la opp no tenía los links guardados, se quedan los que se usaron para generar:
      // el JD Review lee esas columnas para contrastar la JD con las reuniones. Nunca pisa
      // un link que ya estaba (el blur guarda '' y no NULL, por eso se mira el valor).
      [['recording-input', 'first_meeting_recording', introLink],
       ['deepdive-recording-input', 'deepdive_recording', deepDiveLink]]
        .forEach(([inputId, field, link]) => {
          const input = document.getElementById(inputId);
          if (!link || !input || input.value.trim()) return;
          input.value = link;
          updateOpportunityField(field, link);
        });
      console.log("✅ Job description saved in DB");

      alert("✅ Job description generated!");
    } else {
      alert(data?.error || "⚠️ Unexpected response from AI");
    }
  } catch (err) {
    console.error("❌ AI Assistant error:", err);
    alert(err?.message || "❌ Error generating job description");
  } finally {
    aiGo.textContent = "Let's Go 🚀";
    aiGo.disabled = false;
    aiPopup.classList.add('hidden');
  }
});

    // Cerrar popup
    document.getElementById("closeBatchPopup").addEventListener("click", () => {
      document.getElementById("batchCandidatePopup").classList.add("hidden");
    });
    // Cargar batches si estamos ya en la pestaña "Candidates"
    const activeTab = document.querySelector(".nav-item.active");
    if (activeTab && activeTab.textContent.trim() === "Candidates") {
      const opportunityId = getOpportunityId();
      if (opportunityId && opportunityId !== '—') {
        loadBatchesForOpportunity(opportunityId);
      }
    }

    // El sign off ya no se manda desde acá. El botón "Sign off" y su popup se
    // eliminaron: ahora lo dispara el toggle de cada card, en pipeline.js
    // (helpers buildSignoffSubject / buildSignoffMessage incluidos).
document.getElementById('closeApprovalEmailPopup').addEventListener('click', () => {
  document.getElementById('approvalEmailPopup').classList.add('hidden');
});

document.getElementById('sendApprovalEmailBtn').addEventListener('click', async () => {
  const btn = document.getElementById('sendApprovalEmailBtn');
  const to = approvalToChoices.getValue().map(o => o.value);
  const cc = approvalCcChoices.getValue().map(o => o.value);
  const subject = document.getElementById('approval-subject').value;
  const body = document.getElementById('approval-message').innerHTML;
  const ctx = window.__approvalCtx || {};

  if (!to.length) {
    alert('❌ Pick at least one recipient');
    return;
  }

  // LinkedIn viejo: primero se guarda lo pegado (el score corre apenas se crean los
  // reviews y lee el LinkedIn en ese momento).
  if (approvalMode() === 'review') {
    btn.disabled = true;
    const ok = await approvalLinkedinGate().catch(() => true);
    btn.disabled = false;
    setApprovalSendLabel();
    if (!ok) return;
  }

  // CV checklist de cada candidato (pestaña Resume): avisa lo que falta, no frena.
  btn.disabled = true;
  const checklistOk = await approvalCvChecklistOk(ctx.candidates || []).catch(() => true);
  btn.disabled = false;
  if (!checklistOk) return;

  // Antes el botón no se deshabilitaba y sólo usaba alert(): doble click = doble envío.
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Sending…';
  // El mensaje se muestra recién al final, con el botón ya restablecido.
  let outcome = '';

  try {
    if (approvalMode() === 'review') {
      // Modo review: el backend crea los N reviews del batch, corre la AI y manda UN mail.
      // Va a API_BASE (no a prod) porque los reviews se crean donde corre el backend; el
      // mail lo manda el backend, que ya relaya a prod por su cuenta.
      if (!ctx.batchId) {
        outcome = '❌ Could not tell which batch this is. Reopen the popup.';
      } else {
        const note = (document.getElementById('approval-note')?.value || '').trim();
        const res = await fetch(`${API_BASE}/batches/${ctx.batchId}/cv_reviews`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-User-Email': currentUserEmail() },
          // El borrador al cliente viaja adjunto: el sales lead lo copia y lo pega para
          // mandárselo al cliente cuando aprueba. Los campos están ocultos en modo review
          // pero conservan lo que se pintó al abrir el popup, así que `body` ya lo tiene;
          // el fallback cubre el caso de que alguien los haya vaciado.
          body: JSON.stringify({
            recipients: to,
            cc,
            note,
            client_subject: subject || ctx.clientSubject || '',
            client_body: body && body.trim() ? body : (ctx.clientBody || ''),
          }),
        });
        const out = await res.json().catch(() => ({}));

        if (!res.ok) {
          // 422 none_eligible trae la lista de motivos: mostrarla es lo único útil acá.
          const why = (out.skipped || []).map(s => `• ${s.name}: ${s.reason}`).join('\n');
          outcome = `❌ ${out.error || 'Could not send for review'}${why ? '\n\n' + why : ''}`;
        } else {
          const n = (out.created || []).length;
          const skipped = out.skipped || [];
          // "Quedó afuera" no siempre es un problema. Al reenviar un batch donde sólo se
          // corrigió un CV, los ya aprobados se saltean a propósito — y avisarlo con ⚠️
          // hacía parecer que algo falló justo cuando todo salió bien. Los benignos van
          // como nota informativa; el ⚠️ queda para lo que sí hay que ir a resolver.
          const BENIGN = ['already_approved', 'already_pending', 'unchanged'];
          const fine = skipped.filter(s => BENIGN.includes(s.code));
          const problems = skipped.filter(s => !BENIGN.includes(s.code));

          outcome = out.code === 'nothing_new'
            ? `✅ ${out.message || 'Nothing new to send — this batch is already with sales.'}`
            : `✅ ${n} CV${n === 1 ? '' : 's'} sent for review.\n`
              + `The AI is scoring ${n === 1 ? 'it' : 'them'} now; the email lands in a minute or two.`;

          if (fine.length) {
            outcome += `\n\nℹ️ ${fine.length} not re-sent (already with sales):\n`
                     + fine.map(s => `• ${s.name}: ${s.reason}`).join('\n');
          }
          if (problems.length) {
            outcome += `\n\n⚠️ ${problems.length} left out:\n`
                     + problems.map(s => `• ${s.name}: ${s.reason}`).join('\n');
          }
          document.getElementById('approvalEmailPopup').classList.add('hidden');
        }
      }
    } else if (!subject || !body) {
      outcome = '❌ Please fill all required fields';
    } else {
      // A PRODUCCIÓN a propósito, no a API_BASE. /send_email es un relay puro a SendGrid,
      // sin auth y sin base, y el backend corriendo local NO puede alcanzar SendGrid: el
      // interceptor TLS de la máquina lo corta con CERTIFICATE_VERIFY_FAILED. El propio
      // backend hace lo mismo — public_reference_feedback_routes._send_email postea a esta
      // misma URL fija — así que los mails siempre salen por prod.
      const res = await fetch('https://7m6mw95m8y.us-east-2.awsapprunner.com/send_email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to, cc, subject, body })
      });
      if (res.ok) {
        outcome = '✅ Email sent!';
        document.getElementById('approvalEmailPopup').classList.add('hidden');
      } else {
        const detail = await res.json().catch(() => ({}));
        outcome = `❌ Error sending email${detail.detail ? '\n\n' + detail.detail : ''}`;
      }
    }
  } catch (err) {
    outcome = `❌ Failed to send email\n\n${err.message || err}`;
  } finally {
    // El botón se restablece ANTES del alert: si no, el diálogo queda arriba con el botón
    // congelado en "Sending…" y parece que todavía está mandando.
    btn.disabled = false;
    btn.textContent = label;
  }
  if (outcome) alert(outcome);
});
let presentationTableRequestId = 0;
async function loadPresentationTable(opportunityId) {
  const tableBody = document.getElementById("presentation-batch-table-body");
  if (!tableBody) return;
  const requestId = ++presentationTableRequestId;
  tableBody.innerHTML = '';

  try {
    const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/batches`);
    const batches = await res.json();
    if (requestId !== presentationTableRequestId) return;

    // dd/mm/yyyy, igual que el date picker de la columna de al lado.
    const fmtDMY = (ymd) => {
      if (!isYMD(ymd)) return '';
      const [y, m, d] = ymd.split('-');
      return `${d}/${m}/${y}`;
    };

    batches
      .filter(b => b.presentation_date)
      .forEach(batch => {
        const tr = document.createElement("tr");

        // Batch #
        const tdBatch = document.createElement("td");
        tdBatch.className = "col-narrow";
        tdBatch.textContent = `#${batch.batch_number}`;

        // Sourcing started: la última vez que la opp entró a Sourcing antes de este
        // batch (Start Date o una vuelta a Sourcing). La calcula el backend.
        const tdSourcing = document.createElement("td");
        tdSourcing.className = "sourcing-col";
        const sourcingYmd = toYMD(batch.sourcing_date);
        if (isYMD(sourcingYmd)) {
          const dateEl = document.createElement("span");
          dateEl.className = "sourcing-date";
          dateEl.textContent = fmtDMY(sourcingYmd);
          const tag = document.createElement("span");
          const isBack = batch.sourcing_source === 'sourcing';
          tag.className = `sourcing-tag ${isBack ? 'sourcing-tag--back' : 'sourcing-tag--start'}`;
          tag.textContent = isBack ? 'Back to Sourcing' : 'Start date';
          tag.title = isBack
            ? 'The opportunity went back to Sourcing on this date'
            : 'Start Date of the opportunity (first time in Sourcing)';
          tdSourcing.append(dateEl, tag);
        } else {
          tdSourcing.textContent = '—';
          tdSourcing.classList.add('is-missing');
          tdSourcing.title = 'No sourcing date before this batch — check the Start Date';
        }

        // Presentation Date
        const tdDate = document.createElement("td");
        const inputDate = document.createElement("input");
        inputDate.type = "date";
        inputDate.value = toYMD(batch.presentation_date);
        inputDate.addEventListener("blur", async () => {
          if (toYMD(inputDate.value) === toYMD(batch.presentation_date)) return;
          const updated = { presentation_date: inputDate.value || null };
          await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/batches/${batch.batch_id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updated)
          });
          logOpportunityDetailTrack('opp-details-batch-date-change');
          // La fecha de sourcing que le toca puede cambiar: recalcular toda la tabla.
          loadPresentationTable(opportunityId);
        });
        tdDate.appendChild(inputDate);

        // Days to deliver: sourcing started → presentation date.
        const tdDeliver = document.createElement("td");
        tdDeliver.className = "deliver-col";
        const deliverDays = batch.days_to_deliver;
        if (deliverDays == null || !Number.isFinite(Number(deliverDays))) {
          tdDeliver.textContent = '—';
          tdDeliver.title = 'No sourcing date before this batch — check the Start Date';
        } else {
          const n = Number(deliverDays);
          tdDeliver.textContent = `${n} ${n === 1 ? 'day' : 'days'}`;
          tdDeliver.title = `${n} ${n === 1 ? 'day' : 'days'} from Sourcing (${fmtDMY(sourcingYmd)}) to this batch`;
        }

        // Days since sent: presentation date → hoy (sube solo cada día).
        const tdTime = document.createElement("td");
        tdTime.className = "time-col";
        const since = daysSinceYMD(toYMD(batch.presentation_date));
        tdTime.textContent = since === '—' ? since : `${since} ${since === '1' ? 'day' : 'days'} ago`;

        tr.appendChild(tdBatch);
        tr.appendChild(tdSourcing);
        tr.appendChild(tdDate);
        tr.appendChild(tdDeliver);
        tr.appendChild(tdTime);
        tableBody.appendChild(tr);
      });

    // Contador en el summary del <details>: se ve cuántos hay sin abrir la tabla.
    const countEl = document.getElementById('batch-table-count');
    if (countEl) {
      const n = tableBody.children.length;
      countEl.textContent = n ? `· ${n} batch${n === 1 ? '' : 'es'}` : '';
    }

  } catch (err) {
    console.error("❌ Error loading batches for presentation table:", err);
  }

  function calcDaysSince(iso) {
    if (!iso) return '—';
    const now = new Date();                   // 👈 FIX: “hoy” dentro de la función
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    const diffMs = now.getTime() - d.getTime();
    const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    return Number.isFinite(days) ? String(days) : '—';
  }
}



// Marcar activo si el estilo está aplicado al soltar selección
document.getElementById('job-description-textarea').addEventListener('mouseup', () => {
  document.querySelectorAll('.toolbar button').forEach(btn => {
    const command = btn.getAttribute('data-command');
    if (!command) return;

    const isActive = document.queryCommandState(command);
    btn.classList.toggle('active', isActive);
  });
});

const picker = document.getElementById('emoji-picker');
const trigger = document.getElementById('emoji-trigger');
const editor = document.getElementById('job-description-textarea');

trigger.addEventListener('click', () => {
  picker.style.display = picker.style.display === 'block' ? 'none' : 'block';
});

picker.addEventListener('emoji-click', event => {
  const emoji = event.detail.unicode; 
  editor.focus();
  document.execCommand('insertText', false, emoji);
  picker.style.display = 'none';
});
// Botón de Go Back
const goBackButton = document.getElementById('goBackButton');
if (goBackButton) {
  goBackButton.addEventListener('click', (e) => {
    e.preventDefault();

    // 1) permite pasar la URL de retorno por querystring: ?from=/opportunities.html
    const fromParam = new URLSearchParams(location.search).get('from');
    if (fromParam) {
      location.assign(fromParam);
      return;
    }

    // 2) referrer (sirve aunque se haya abierto en otra pestaña)
    if (document.referrer) {
      location.assign(document.referrer);
      return;
    }

    // 3) última URL conocida de la tabla (si la guardas en sessionStorage)
    const lastOpps = sessionStorage.getItem('last_opps_url');
    if (lastOpps) {
      location.assign(lastOpps);
      return;
    }

    // 4) fallback fijo (ajústalo si tu ruta es distinta)
    const fallback = goBackButton.dataset.fallback || '/opportunities.html';
    location.assign(fallback);
  });
}
// 🔗 Redirección robusta al perfil del hire
document.addEventListener('click', (e) => {
  const el = e.target.closest('#hire-display');
  if (!el) return;

  const id = (window.hireCandidateId || el.dataset.candidateId || el.getAttribute('data-candidate-id') || '').trim();

  if (!id) {
    alert('❌ No hired candidate linked yet');
    return;
  }
  window.location.href = `/candidate-details.html?id=${encodeURIComponent(id)}`;
});
// ====== Career publish – setup ======
let countryChoices = null;
let cityChoices = null;
let toolsChoices = null;

const CAREER_COUNTRIES = [
  "Europe",
  "USA",
  "Argentina",
  "Bolivia",
  "Brazil",
  "Chile",
  "Colombia",
  "Costa Rica",
  "Cuba",
  "Ecuador",
  "El Salvador",
  "Guatemala",
  "Honduras",
  "Mexico",
  "United States",
  "Canada",
  "Nicaragua",
  "Panama",
  "Paraguay",
  "Peru",
  "Puerto Rico",
  "Dominican Republic",
  "Uruguay",
  "Venezuela"
];

const OPD_US_STATE_MAP = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri',
  MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
  OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
  SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  DC: 'District of Columbia'
};
const OPD_USA_STATE_REGEX = /^USA\s+([A-Z]{2})$/i;


const EUROPE_COUNTRIES = [
  "España",
  "Inglaterra",
  "Francia",
  "Alemania",
  "Italia",
  "Portugal",
  "Países Bajos",
  "Irlanda",
  "Bélgica",
  "Suecia",
  "Suiza",
  "Dinamarca"
];
const USA_STATES = Object.values(OPD_US_STATE_MAP);
const CITY_ALL_LABELS = {
  Europe: "All Europe",
  USA: "All USA"
};
const CITIES_BY_COUNTRY = {
  Europe: EUROPE_COUNTRIES,
  USA: USA_STATES
};
function normalizeCountryKey(country){
  const value = (country || '').trim();
  if (!value) return '';
  const match = OPD_USA_STATE_REGEX.exec(value);
  if (match) return 'United States';
  if (value.toUpperCase() === 'USA') return 'United States';
  return value;
}

function extractUsStateCode(country){
  const match = OPD_USA_STATE_REGEX.exec(country || '');
  return match ? match[1].toUpperCase() : '';
}

function formatCountryDisplay(country){
  if (!country) return '—';
  const code = extractUsStateCode(country);
  if (code) {
    const name = OPD_US_STATE_MAP[code] || code;
    return `USA · ${name} (${code})`;
  }
  return country;
}
function toArray(val){
  if (Array.isArray(val)) return val;
  if (val == null) return [];
  const s = String(val).trim();
  if (!s) return [];
  // Permite que si quedó en la DB como "Argentina, Mexico"
  if (s.startsWith('[')) { try { const a = JSON.parse(s); return Array.isArray(a)? a: []; } catch{} }
  return s.split(',').map(x=>x.trim()).filter(Boolean);
}

function arraysEqualShallow(a,b){
  if (a.length !== b.length) return false;
  const A = [...a].sort(), B=[...b].sort();
  return A.every((v,i)=>v===B[i]);
}

async function openPublishCareerPopup() {
  const pop = document.getElementById('publishCareerPopup');
  pop.classList.remove('hidden');

  // 🔄 Trae datos frescos del server
  const data = await refreshOpportunityData();

  // ✅ Toma referencias ANTES de usarlas
  const countryEl = document.getElementById('career-country');
  const cityEl    = document.getElementById('career-city');
  if (!countryEl || !cityEl) {
    console.error('❌ career-country or career-city not found in DOM');
    return;
  }

  // Prefills desde la página / DB
  const oppId    = getOpportunityId();
  const jobTitle = document.getElementById('details-opportunity-name').value || '';

  const desc = data.career_description || data.hr_job_description || '';
  const reqs = data.career_requirements || '';
  const addi = data.career_additional_info || '';

  const savedCountry = data.career_country || '';
  const savedCity    = data.career_city || '';
  const savedTools   = parseToolsValue(data.career_tools);
// --- Helpers de selección tolerante ---
const _normKey = s => (s || '')
  .toString()
  .toLowerCase()
  .normalize('NFD')
  .replace(/\p{Diacritic}/gu, '')
  .replace(/[\s\-_]/g, ''); // quita espacios/guiones

function setSelectByApproxValue(selectEl, rawValue, { synonyms = {} } = {}) {
  if (!selectEl) return;
  const valRaw = (rawValue ?? '').toString().trim();
  if (!valRaw) { selectEl.value = ''; return; }

  const key = _normKey(valRaw);

  // 1) sinónimos (normalizados)
  const synHit = Object.entries(synonyms).find(([from]) => _normKey(from) === key);
  const desired = synHit ? synonyms[synHit[0]] : valRaw;

  // 2) intentos de match por value/text normalizados
  const opts = Array.from(selectEl.options);
  const desiredKey = _normKey(desired);

  // 2a) match estricto por value normalizado
  let opt = opts.find(o => _normKey(o.value) === desiredKey);
  if (!opt) {
    // 2b) match por label/texto mostrado
    opt = opts.find(o => _normKey(o.textContent || '') === desiredKey);
  }
  if (opt) {
    opt.selected = true;
    selectEl.value = opt.value; // asegura .value correcto
    return;
  }

  // 3) si no existe esa opción, la creamos para reflejar lo que hay en BD
  const created = document.createElement('option');
  created.value = desired;
  created.textContent = desired;
  selectEl.appendChild(created);
  selectEl.value = desired;
}

// Mapas de sinónimos útiles
const SYN_JOB_TYPE = {
  'Full time': 'Full-time',
  'Fulltime': 'Full-time',
  'Part time': 'Part-time',
  'Parttime': 'Part-time'
};
const SYN_MODALITY = {
  'On site': 'On-site',
  'Onsite': 'On-site',
  'Remote only': 'Remote',
  'Hybrid/remote': 'Hybrid'
};
const SYN_SENIORITY = {
  'Semi senior': 'Semi-senior',
  'Semisenior': 'Semi-senior',
  'Mid': 'Semi-senior',
  'Manager/Senior': 'Manager'
};
const SYN_EXP_LEVEL = {
  'Entry level': 'Entry level job',
  'Entry-level': 'Entry level job',
  'Experienced': 'Experienced'
};
const SYN_FIELD = {
  'IT': 'it',
  'I.T.': 'it',
  'Marketing & Sales': 'marketing',
  'Virtual Assistant': 'virtual assistant',
  'Legal Dept': 'legal'
};

  // Campos base
  document.getElementById('career-jobid').value        = oppId;
  document.getElementById('career-job').value          = data.career_job || jobTitle || '';
  document.getElementById('career-description').value  = desc;
  document.getElementById('career-requirements').value = reqs;
  document.getElementById('career-additional').value   = addi;

  // Selects varios
setSelectByApproxValue(document.getElementById('career-jobtype'),   data.career_job_type,        { synonyms: SYN_JOB_TYPE });
setSelectByApproxValue(document.getElementById('career-seniority'), data.career_seniority,       { synonyms: SYN_SENIORITY });
setSelectByApproxValue(document.getElementById('career-exp-level'), data.career_experience_level,{ synonyms: SYN_EXP_LEVEL });
setSelectByApproxValue(document.getElementById('career-field'),     data.career_field,           { synonyms: SYN_FIELD });
setSelectByApproxValue(document.getElementById('career-modality'),  data.career_modality,        { synonyms: SYN_MODALITY });

  document.getElementById('career-years').value     = data.career_years_experience || '';

// ===== Country (Choices MULTI) =====
countryEl.innerHTML =
  CAREER_COUNTRIES.map(c => `<option value="${c}">${c}</option>`).join('');

// Lee lo guardado (string, json o array) y normaliza
const savedCountries = toArray(data.career_country);

// Si hay países guardados que no están en la lista base, los agregamos
savedCountries.forEach(c=>{
  if (!CAREER_COUNTRIES.includes(c)) {
    countryEl.insertAdjacentHTML('beforeend', `<option value="${c}">${c}</option>`);
  }
});

if (window.countryChoices) window.countryChoices.destroy();
window.countryChoices = new Choices(countryEl, {
  removeItemButton: true,
  searchEnabled: true,
  shouldSort: true,
  searchPlaceholderValue: 'Search country…',
  duplicateItemsAllowed: false
});

// Preselección
savedCountries.forEach(c=>{
  try { window.countryChoices.setChoiceByValue(c); } catch{}
});

// === City builder según países seleccionados ===
const cityGroupEl = document.getElementById('career-city')?.closest('.input-group');

const buildCityChoices = (countries, presetCity='') => {
  const cityEl = document.getElementById('career-city');

  // limpia instancia previa
  if (window.cityChoices) window.cityChoices.destroy();

  // ✅ 2 o más países: City visible, vacío y deshabilitado
  if (countries.length >= 2) {
    if (cityGroupEl) cityGroupEl.style.display = '';   // siempre visible
    cityEl.disabled = true;
    cityEl.innerHTML = `<option value="">—</option>`;   // muestra vacío
    window.cityChoices = new Choices(cityEl, { searchEnabled:false, shouldSort:false });
    try { window.cityChoices.setChoiceByValue(''); } catch {}
    // guarda vacío
    saveCareerField('career_city', '');
    window.currentOpportunityData = window.currentOpportunityData || {};
    window.currentOpportunityData.career_city = '';
    return;
  }

  // 0 países: visible, hint y deshabilitado
  if (countries.length === 0) {
    if (cityGroupEl) cityGroupEl.style.display = '';
    cityEl.disabled = true;
    cityEl.innerHTML = `<option value="">Select a country first</option>`;
    window.cityChoices = new Choices(cityEl, { searchEnabled:true, shouldSort:true });
    window.cityChoices.disable();
    saveCareerField('career_city', '');
    window.currentOpportunityData = window.currentOpportunityData || {};
    window.currentOpportunityData.career_city = '';
    return;
  }

  // 1 país
  if (cityGroupEl) cityGroupEl.style.display = '';
  const country = countries[0];

  const cities = CITIES_BY_COUNTRY[country] || [];
  cityEl.innerHTML = '';
  if (cities.length) {
    cityEl.disabled = false;
    const list = [...cities];
    const allLabel = CITY_ALL_LABELS[country];
    if (allLabel && !list.includes(allLabel)) list.unshift(allLabel);
    if (presetCity && !list.includes(presetCity)) list.unshift(presetCity);

    cityEl.insertAdjacentHTML('beforeend',
      `<option value="">Select city…</option>` +
      list.map(ct => `<option value="${ct}">${ct}</option>`).join('')
    );

    window.cityChoices = new Choices(cityEl, {
      searchEnabled: true,
      shouldSort: true,
      removeItemButton: false,
      searchPlaceholderValue: 'Search city…'
    });

    try { window.cityChoices.setChoiceByValue(presetCity || ''); } catch {}
  } else {
    cityEl.disabled = true;
    cityEl.insertAdjacentHTML('beforeend', `<option value="">Select a country first</option>`);
    window.cityChoices = new Choices(cityEl, { searchEnabled:true, shouldSort:true });
    window.cityChoices.disable();
  }
};

// construir con lo guardado
buildCityChoices(savedCountries, savedCity);

// on change → reconstruir y guardar
countryEl.addEventListener('change', () => {
  const countries = window.countryChoices ? window.countryChoices.getValue(true) : [];
  if (!arraysEqualShallow(countries, toArray(window.currentOpportunityData?.career_country))) {
    saveCareerField('career_country', countries);
    window.currentOpportunityData = window.currentOpportunityData || {};
    window.currentOpportunityData.career_country = countries;
  }
  buildCityChoices(countries, '');
}, { signal: (window.__publishCareerAC || {}).signal });


  // ===== Tools & Skills con chips =====
  mountToolsDropdown(savedTools);

  // === AUTOSAVE bindings for Publish Career popup ===
  if (window.__publishCareerAC) {
    try { window.__publishCareerAC.abort(); } catch {}
  }
  window.__publishCareerAC = new AbortController();
  const SIG = { signal: window.__publishCareerAC.signal };
// ⚙️ Upgradear los 3 textareas a rich editors con autosave HTML
const descEditor = createRichEditor('career-description', 'career_description', SIG.signal);
const reqsEditor = createRichEditor('career-requirements', 'career_requirements', SIG.signal);
const addiEditor = createRichEditor('career-additional', 'career_additional_info', SIG.signal);

// pero si quieres forzar contenido de la última carga:
const cleanCareerDescription = formatJobDescriptionForHtml(data.career_description || data.hr_job_description || '');
const cleanCareerRequirements = formatJobDescriptionForHtml(data.career_requirements || '');
const cleanCareerAdditional = formatJobDescriptionForHtml(data.career_additional_info || '');
if (descEditor) descEditor.innerHTML = cleanCareerDescription;
if (reqsEditor) reqsEditor.innerHTML = cleanCareerRequirements;
if (addiEditor) addiEditor.innerHTML = cleanCareerAdditional;
if ((data.career_description || data.hr_job_description || '') && cleanCareerDescription !== (data.career_description || data.hr_job_description || '')) {
  saveCareerField('career_description', cleanCareerDescription);
}
if ((data.career_requirements || '') && cleanCareerRequirements !== (data.career_requirements || '')) {
  saveCareerField('career_requirements', cleanCareerRequirements);
}
if ((data.career_additional_info || '') && cleanCareerAdditional !== (data.career_additional_info || '')) {
  saveCareerField('career_additional_info', cleanCareerAdditional);
}
// 👉 Enganche del botón ⭐ dentro de openPublishCareerPopup()
const aiStarBtn   = document.getElementById('career-ai-btn');
const aiStarStatus = document.getElementById('career-ai-status');

if (aiStarBtn) {
  aiStarBtn.onclick = async () => {
    const oppId = getOpportunityId();
    if (!oppId) return alert('❌ Invalid Opportunity ID');

    // Fuente del JD: editor visible de la página (preferido), o BD.
    const jdFromPage = document.getElementById('job-description-textarea')?.innerHTML || '';
    const jd = stripHtmlToText(jdFromPage).length ? jdFromPage : (window.currentOpportunityData?.hr_job_description || '');

    if (!stripHtmlToText(jd).length) {
      return alert('❌ No Job Description to use');
    }

    // UI feedback
    aiStarBtn.disabled = true;
    const _orig = aiStarBtn.innerHTML;
    aiStarBtn.innerHTML = '⭐ Generating…';
    if (aiStarStatus) { aiStarStatus.style.display = 'inline-block'; aiStarStatus.textContent = '⏳ Generating…'; }

    try {
      // Llamada directa al endpoint de AI (evitamos runJDClassifierAndPersist porque rellena <textarea> ocultos)
      const r = await fetch(`${API_BASE}/ai/jd_to_career_fields`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_description: jd })
      });
      if (!r.ok) {
        const t = await r.text();
        throw new Error(t || 'AI error');
      }
      const out = await r.json();

      // 🔮 Rellenar los 3 editores ricos
    const descEditor = document.getElementById('career-description')?.previousElementSibling?.querySelector('.job-description-editor');
    const reqsEditor = document.getElementById('career-requirements')?.previousElementSibling?.querySelector('.job-description-editor');
    const addiEditor = document.getElementById('career-additional')?.previousElementSibling?.querySelector('.job-description-editor');

    const cleanDescription = formatJobDescriptionForHtml(out.career_description || '');
    const cleanRequirements = formatJobDescriptionForHtml(out.career_requirements || '');
    const cleanAdditional = formatJobDescriptionForHtml(out.career_additional_info || '');
    if (descEditor) descEditor.innerHTML = cleanDescription;
    if (reqsEditor) reqsEditor.innerHTML = cleanRequirements;
    if (addiEditor) addiEditor.innerHTML = cleanAdditional;

    // (opcional) sincroniza los <textarea> ocultos para evitar inconsistencias visuales
    const descTA = document.getElementById('career-description');
    const reqsTA = document.getElementById('career-requirements');
    const addiTA = document.getElementById('career-additional');
    if (descTA) descTA.value = descEditor?.innerHTML || '';
    if (reqsTA) reqsTA.value = reqsEditor?.innerHTML || '';
    if (addiTA) addiTA.value = addiEditor?.innerHTML || '';

    // 💾 Guarda inmediatamente en una sola llamada (sin debounce)
    await saveCareerFieldsNow({
      career_description: cleanDescription,
      career_requirements: cleanRequirements,
      career_additional_info: cleanAdditional
    });

    // feedback UI
    if (aiStarStatus) aiStarStatus.textContent = '✅ Ready';
    setTimeout(() => { if (aiStarStatus) aiStarStatus.style.display = 'none'; }, 900);
    alert('✅ Campos generados y guardados');

    } catch (err) {
      console.error('❌ Error generating career fields:', err);
      if (aiStarStatus) { aiStarStatus.textContent = '❌ Error'; setTimeout(()=> aiStarStatus.style.display='none', 1200); }
      alert('❌ Error generando los campos');
    } finally {
      aiStarBtn.disabled = false;
      aiStarBtn.innerHTML = _orig;
    }
  };
}

  const bind = (selector, field, evt = 'input', xform = v => v) => {
    const el = document.querySelector(selector);
    if (!el) return;
    el.addEventListener(evt, () => {
      const raw = (el.type === 'checkbox') ? el.checked : (el.value ?? '');
      saveCareerField(field, xform(raw));
      if (el.tagName === 'SELECT') {
        logOpportunityDetailTrack(`opp-details-dropdown-${field}`);
      }
    }, SIG);
  };

  // Text inputs / selects
  bind('#career-job',               'career_job', 'input');
  bind('#career-country',           'career_country', 'change');
  bind('#career-city',              'career_city', 'change');
  bind('#career-jobtype',           'career_job_type', 'change');
  bind('#career-seniority',         'career_seniority', 'change');
  bind('#career-years',             'career_years_experience', 'input');
  bind('#career-exp-level',         'career_experience_level', 'change');
  bind('#career-field',             'career_field', 'change');
  bind('#career-modality',          'career_modality', 'change');

  // Si cambia el país, limpia city en DB (además de la UI)
  countryEl.addEventListener('change', () => {
    saveCareerField('career_city', '');
  }, SIG);
  // 👉 mover el bloque de acciones justo arriba de Description
const grid = document.querySelector('#publishCareerPopup .overview-grid');
const actions = document.getElementById('career-ai-btn')?.closest('.career-actions');
const descAnchor = grid.querySelector('.field-desc');
if (grid && actions && descAnchor && actions.nextElementSibling !== descAnchor) {
  grid.insertBefore(actions, descAnchor);
  actions.style.gridColumn = '1 / -1';
  actions.style.margin = '6px 0 2px';
}

}
// 🧠 Memoria de selección cross-browser para editores contentEditable
function wireSelectionMemory(editorEl, toolbarEl, acSignal){
  let savedRange = null;

  const within = (n) => n && (n === editorEl || editorEl.contains(n));

  const save = () => {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    if (!within(sel.anchorNode) || !within(sel.focusNode)) return;
    // Safari: usa cloneRange() para evitar ranges "stale"
    savedRange = sel.getRangeAt(0).cloneRange();
  };

  // Guardar cada vez que cambia la selección
  document.addEventListener('selectionchange', save, { signal: acSignal });
  editorEl.addEventListener('keyup',  save, { signal: acSignal, passive:true });
  editorEl.addEventListener('mouseup',save, { signal: acSignal, passive:true });
  editorEl.addEventListener('blur',   save, { signal: acSignal, passive:true });

  const restore = () => {
    editorEl.focus();
    if (savedRange) {
      const sel = document.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedRange);
    }
  };

  // Evita que la toolbar robe el foco y restaura ANTES del click
  const downOpts = { signal: acSignal, capture: true };
  toolbarEl.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('button')) return;
    e.preventDefault(); // no muevas el foco
    restore();
  }, downOpts);

  // Fallback para navegadores viejos sin Pointer Events
  toolbarEl.addEventListener('mousedown', (e) => {
    if (!e.target.closest('button')) return;
    e.preventDefault();
    restore();
  }, downOpts);

  return { restore };
}

// 🧰 Crea un editor rico desde un <textarea> existente
function createRichEditor(textareaId, fieldName, acSignal) {
  const ta = document.getElementById(textareaId);
  if (!ta) return;

  // ✅ Si ya se “enhanced”, reutiliza el editor existente
  if (ta.dataset.enhanced === '1') {
    const existing = ta.previousElementSibling?.classList?.contains('rich-wrap')
      ? ta.previousElementSibling.querySelector('.job-description-editor')
      : null;
    return existing || null;
  }

  // contenedor
  const wrap = document.createElement('div');
  wrap.className = 'rich-wrap';
  ta.parentNode.insertBefore(wrap, ta);
  ta.style.display = 'none';
  ta.dataset.enhanced = '1'; // ← marca como convertido

  // toolbar (compacta)
  const bar = document.createElement('div');
  bar.className = 'toolbar small-toolbar';
  bar.style.marginBottom = '6px';
  bar.innerHTML = `
    <button type="button" data-cmd="bold"><b>B</b></button>
    <button type="button" data-cmd="italic"><i>I</i></button>
    <button type="button" data-cmd="ul">• List</button>

    <div class="emoji-anchor" style="display:inline-block; position:relative;">
      <button type="button" data-emoji id="emoji-toggle-btn" aria-label="Insert emoji">😊</button>
      <emoji-picker class="popup-emoji" style="
        display:none; position:absolute; z-index:100000;
        top:0; right:calc(100% + 8px); /* 👈 abre hacia la IZQUIERDA del botón */
        width:320px; max-height:340px; overflow:auto; background:#fff; border:1px solid #e2e8f0; border-radius:12px; box-shadow:0 10px 30px rgba(0,0,0,.12);
      "></emoji-picker>
    </div>
  `;


  // editor
  const ed = document.createElement('div');
  ed.className = 'job-description-editor';
  ed.contentEditable = 'true';
  ed.style.minHeight = '120px';
  ed.style.border = '1px solid #e2e8f0';
  ed.style.borderRadius = '10px';
  ed.style.padding = '10px';
  ed.style.background = '#fff';
  ed.innerHTML = formatJobDescriptionForHtml(ta.value || '');
const selMem = wireSelectionMemory(ed, bar, acSignal);

const IS_SAFARI = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

bar.addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;

  const cmd = btn.dataset.cmd; // 'bold' | 'italic' | 'ul'
  if (cmd) {
    // Asegura foco + selección restaurada
    selMem.restore();

    const run = () => {
      document.execCommand(cmd === 'ul' ? 'insertUnorderedList' : cmd, false, null);
      btn.classList.toggle('active');
    };

    // Safari a veces necesita un tick para aplicar tras restaurar selección
    IS_SAFARI ? requestAnimationFrame(run) : run();
    return;
  }

  // Emoji
  if (btn.hasAttribute('data-emoji')) {
    try { await ensureEmojiPickerLoaded(); } catch {}
    const picker = bar.querySelector('.popup-emoji');
    document.querySelectorAll('.popup-emoji').forEach(p => p.style.display = 'none');
    picker.style.display = (picker.style.display === 'block') ? 'none' : 'block';
  }
}, { signal: acSignal });

// Calidad de vida
ed.style.whiteSpace = 'pre-wrap';


  // 🎯 Inserción del emoji dentro del editor rico (una sola vez)
  const picker = bar.querySelector('emoji-picker');
  picker.addEventListener('emoji-click', (ev) => {
    ed.focus();
    document.execCommand('insertText', false, ev.detail.unicode);
    picker.style.display = 'none';
  }, { signal: acSignal });

  // autosave HTML
  const onInput = () => saveCareerField(fieldName, ed.innerHTML);
  const onBlur = () => {
    const clean = formatJobDescriptionForHtml(ed.innerHTML);
    ed.innerHTML = clean;
    ta.value = clean;
    saveCareerField(fieldName, clean);
  };
  ed.addEventListener('input', onInput, { signal: acSignal });
  ed.addEventListener('blur', onBlur, { signal: acSignal });

  // montar
  wrap.appendChild(bar);
  wrap.appendChild(ed);
  return ed;
}
function getRichEditor(textareaId) {
  const ta = document.getElementById(textareaId);
  if (!ta) return null;
  // cuando createRichEditor corre, inserta .rich-wrap ANTES del textarea
  const wrap = ta.previousElementSibling;
  if (wrap && wrap.classList && wrap.classList.contains('rich-wrap')) {
    return wrap.querySelector('.job-description-editor');
  }
  return null;
}


function closePublishCareerPopup() {
  if (window.__publishCareerAC) {
    try { window.__publishCareerAC.abort(); } catch {}
    window.__publishCareerAC = null;
  }
  document.getElementById('publishCareerPopup').classList.add('hidden');
}

// 🔧 Evita doble submit en Publish (deja SOLO uno)
const publishBtn = document.getElementById('publishCareerBtn');
publishBtn.replaceWith(publishBtn.cloneNode(true));


function mountToolsChips(initial=[]) {
  const holder = document.querySelector('#publishCareerPopup .field-tools');
  if (!holder) return;

  // limpia y vuelve a construir (no rompemos el <label>)
  const label = holder.querySelector('label');
  const hints = holder.querySelector('small');
  holder.querySelectorAll('.tools-chips, .tools-input').forEach(n => n.remove());

  const chips = document.createElement('div');
  chips.className = 'tools-chips';
  chips.style.display = 'flex';
  chips.style.flexWrap = 'wrap';
  chips.style.gap = '8px';
  chips.style.padding = '8px 10px';
  chips.style.border = '1px solid #e2e8f0';
  chips.style.borderRadius = '12px';
  chips.style.background = '#fff';

  const input = document.createElement('input');
  input.className = 'tools-input';
  input.type = 'text';
  input.placeholder = 'Type a tool and press Enter';
  input.style.border = 'none';
  input.style.outline = 'none';
  input.style.flex = '1';
  input.style.minWidth = '160px';
  input.style.padding = '6px 4px';
  input.autocomplete = 'off';

  // estado en memoria
  window.__careerTools = Array.isArray(initial) ? [...initial] : [];

  const render = () => {
    // borra chips existentes (menos el input)
    chips.querySelectorAll('.chip').forEach(n => n.remove());
    window.__careerTools.forEach((t, idx) => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = t;
      chip.style.padding = '6px 10px';
      chip.style.borderRadius = '16px';
      chip.style.background = '#dce9f8';
      chip.style.color = '#0a1f44';
      chip.style.fontSize = '12px';
      chip.style.display = 'inline-flex';
      chip.style.alignItems = 'center';
      chip.style.gap = '8px';

      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '✕';
      x.style.border = 'none';
      x.style.background = 'transparent';
      x.style.cursor = 'pointer';
      x.style.fontSize = '12px';
      x.onclick = () => {
        window.__careerTools.splice(idx, 1);
        render();
        saveCareerField('career_tools', [...window.__careerTools]);
      };

      chip.appendChild(x);
      // Insertar chip antes del input
      chips.insertBefore(chip, input);
    });
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      if (!window.__careerTools.includes(val)) {
        window.__careerTools.push(val);
        render();
        saveCareerField('career_tools', [...window.__careerTools]);
      }
      input.value = '';
    }
  });

  // Ensambla
  chips.appendChild(input);
  // Recolocar dentro del holder
  if (hints) holder.insertBefore(chips, hints);
  else holder.appendChild(chips);

  render();
}

function closePublishCareerPopup() {
  // ❌ corta todos los listeners de esta sesión de popup
  if (window.__publishCareerAC) {
    try { window.__publishCareerAC.abort(); } catch {}
    window.__publishCareerAC = null;
  }
  document.getElementById('publishCareerPopup').classList.add('hidden');
}

// Abrir / Cerrar
document.getElementById('publish-career-btn').addEventListener('click', openPublishCareerPopup);
document.getElementById('closePublishCareerPopup').addEventListener('click', closePublishCareerPopup);

async function saveCareerPayload(publish = false) {
  const oppId = getOpportunityId();
  if (!oppId) return alert('❌ Invalid Opportunity ID');

  const toolsFromChips   = (window.__careerTools || []).filter(Boolean);
  const toolsFromChoices = (window.toolsChoices ? window.toolsChoices.getValue(true) : []).filter(Boolean);
  // Siempre envía slugs exactos para que el Sheet pinte chips
const finalTools = normalizeToolsArray(
  window.toolsChoices ? window.toolsChoices.getValue(true) : []
);

const descEditorEl = getRichEditor('career-description');
const reqsEditorEl = getRichEditor('career-requirements');
const addiEditorEl = getRichEditor('career-additional');
const countries = window.countryChoices ? window.countryChoices.getValue(true) : toArray(document.getElementById('career-country')?.value);
const oneCountry = countries.length === 1 && !countries.includes('Latin America');

const payload = {
  career_job_id: document.getElementById('career-jobid').value || '',
  career_job: document.getElementById('career-job').value || '',
  career_country: countries,                                     // ← ahora array
  career_city: oneCountry ? (document.getElementById('career-city').value || '') : 'Any Country',
  career_job_type: document.getElementById('career-jobtype').value || '',
  career_seniority: document.getElementById('career-seniority').value || '',
  career_years_experience: document.getElementById('career-years').value || '',
  career_experience_level: document.getElementById('career-exp-level').value || '',
  career_field: fieldLabel, 
  career_modality: document.getElementById('career-modality').value || '',
  career_tools: finalTools,
  career_description: (descEditorEl?.innerHTML ?? document.getElementById('career-description').value ?? ''),
  career_requirements: (reqsEditorEl?.innerHTML ?? document.getElementById('career-requirements').value ?? ''),
  career_additional_info: (addiEditorEl?.innerHTML ?? document.getElementById('career-additional').value ?? '')
};
if (publish) payload.career_published = true;

  try {
    const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(t || 'Failed to save');
    }

    // 🟢 **IMPORTANTE**: sincroniza cache local para que openPublishCareerPopup use los valores nuevos
    window.currentOpportunityData = Object.assign({}, window.currentOpportunityData || {}, payload);

    showFriendlyPopup(publish ? '✅ Published to Career Site (saved in DB)' : '💾 Draft saved');
    closePublishCareerPopup();
  } catch (err) {
    console.error(err);
    alert('❌ Error saving career data');
  }
}


document.getElementById('saveDraftCareerBtn').addEventListener('click', () => saveCareerPayload(false));

document.getElementById('publishCareerBtn').addEventListener('click', () => publishCareerNow());
function toCSV(v){
  if (!v) return '';
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean).join(', ');
  return String(v).trim();
}

async function publishCareerNow() {
  const oppId = getOpportunityId();
  if (!oppId) return alert('❌ Invalid Opportunity ID');

  const descHTML = getRichEditor('career-description')?.innerHTML
                ?? document.getElementById('career-description').value ?? '';
  const reqsHTML = getRichEditor('career-requirements')?.innerHTML
                ?? document.getElementById('career-requirements').value ?? '';
  const addiHTML = getRichEditor('career-additional')?.innerHTML
                ?? document.getElementById('career-additional').value ?? '';

  const descHTML_CLEAN = cleanHtmlForWebflow(descHTML);
  const reqsHTML_CLEAN = cleanHtmlForWebflow(reqsHTML);
  const addiHTML_CLEAN = cleanHtmlForWebflow(addiHTML);

  // 👉 recoge arrays desde Choices (o fallback)
  const countriesArr = window.countryChoices ? window.countryChoices.getValue(true)
                     : toArray(document.getElementById('career-country')?.value);
  const oneCountry   = countriesArr.length === 1 && !countriesArr.includes('Latin America');

  const toolsArr = window.toolsChoices ? window.toolsChoices.getValue(true) : [];

  // 👉 convierte SOLO para publicar
  const countriesCSV = toCSV(countriesArr);
  const toolsCSV     = toCSV(toolsArr);
  // === Tomar la ETIQUETA visible del dropdown Field (no el value) ===
  const fieldSel = document.getElementById('career-field');
  const fieldLabel = fieldSel?.selectedOptions?.[0]?.textContent?.trim() || '';

  const payload = {
    publish_mode: 'sheet_only',
    career_job_id: document.getElementById('career-jobid').value || oppId,
    career_job: document.getElementById('career-job').value || '',
    career_country: countriesCSV,                                   // ✅ CSV
    career_city: oneCountry ? (document.getElementById('career-city').value || '') : 'Any Country',
    career_job_type: document.getElementById('career-jobtype').value || '',
    career_seniority: document.getElementById('career-seniority').value || '',
    career_years_experience: document.getElementById('career-years').value || '',
    career_experience_level: document.getElementById('career-exp-level').value || '',
    career_field: fieldLabel,  
    career_modality: document.getElementById('career-modality').value || '',
    career_tools: toolsCSV,                                         // ✅ CSV
    sheet_description_html: descHTML_CLEAN,
    sheet_requirements_html: reqsHTML_CLEAN,
    sheet_additional_html: addiHTML_CLEAN
  };

  const btn = document.getElementById('publishCareerBtn');
  btn.disabled = true;
  btn.textContent = 'Publishing…';

  try {
    const res = await fetch(`${API_BASE}/careers/${oppId}/publish`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Publish failed');

    showFriendlyPopup(`✅ Published! Item ID: ${data.career_id}`);
    setCareerTrafficLight({ status: 'published', tooltip: 'Published' });
    window.currentOpportunityData = Object.assign({}, window.currentOpportunityData || {}, {
      career_id: data.career_id, career_published: true
    });
    closePublishCareerPopup();
  } catch (err) {
    console.error(err);
    alert('❌ Error publishing to Sheet');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Publish';
  }
}

async function loadOpportunityData() {
  const params = new URLSearchParams(window.location.search);
  const opportunityId = params.get('id');
  if (!opportunityId) {
    __oppLoading.fail('No opportunity id in the URL.');
    return;
  }

  __oppLoading.start();

  try {
    const res = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/opportunities/${opportunityId}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || data.error) throw new Error(data?.error || 'Empty payload');
    window.currentOpportunityData = data;
    // Overview section
    document.getElementById('opportunity-id-text').textContent = data.opportunity_id || '—';
    document.getElementById('opportunity-id-text').setAttribute('data-id', data.opportunity_id);
    document.getElementById('start-date-input').value = toYMD(data.nda_signature_or_start_date);
    document.getElementById('close-date-input').value = toYMD(data.opp_close_date);
    if (OPPORTUNITY_RICH_COMMENT_HANDLES.overview) {
      OPPORTUNITY_RICH_COMMENT_HANDLES.overview.setHTML(data.comments || '');
    } else {
      const overviewTa = document.getElementById('comments-overview-textarea');
      if (overviewTa) overviewTa.value = data.comments || '';
    }

    // Client section
    document.getElementById('client-name-input').value = data.account_name || '';
    document.getElementById('client-size-input').value = data.account_size || '';
    document.getElementById('client-state-input').value = data.account_state || '';
    document.getElementById('client-linkedin-input').value = data.account_linkedin || '';
    document.getElementById('client-website-input').value = data.account_website || '';
    document.getElementById('client-mail-input').value = data.account_mail || '';
    if (OPPORTUNITY_RICH_COMMENT_HANDLES.clientAbout) {
      OPPORTUNITY_RICH_COMMENT_HANDLES.clientAbout.setHTML(data.account_about || '');
    } else {
      const aboutTa = document.getElementById('client-about-textarea');
      if (aboutTa) aboutTa.value = data.account_about || '';
    }

    // DETAILS
    document.getElementById('details-opportunity-name').value = data.opp_position_name || '';
    document.getElementById('details-account-name').value = data.account_name || '';
    MODEL.setUI(data.opp_model);
    _applyFeeVisibilityFromData(data);
    // JOB DESCRIPTION
    const originalJobDescription = data.hr_job_description || '';
    const formattedJobDescription = formatJobDescriptionForHtml(originalJobDescription);
    document.getElementById('job-description-textarea').innerHTML = formattedJobDescription;
    if (originalJobDescription && formattedJobDescription && formattedJobDescription !== originalJobDescription) {
      window.currentOpportunityData.hr_job_description = formattedJobDescription;
      updateOpportunityField('hr_job_description', formattedJobDescription);
    }
    updateJobDescriptionSummary();

    // FIRST MEETING INFO
    document.getElementById('min-budget-input').value = data.min_budget || '';
    document.getElementById('max-budget-input').value = data.max_budget || '';
    document.getElementById('min-salary-input').value = data.min_salary || '';
    document.getElementById('max-salary-input').value = data.max_salary || '';
    document.getElementById('model-select').value = data.opp_model || '';
    document.getElementById('years-experience-input').value = data.years_experience || '';
    document.getElementById('fee-input').value = data.fee || '';
    // Espejo de solo lectura de lo que dice HubSpot al cerrar el deal. Solo se
    // muestran si el sync trajo un valor: en una opp cargada a mano no aparecen.
    renderHubspotMirrorFees(data);
    document.getElementById('timezone-input').value = data.account_timezone || '';
    if (OPPORTUNITY_RICH_COMMENT_HANDLES.firstMeeting) {
      OPPORTUNITY_RICH_COMMENT_HANDLES.firstMeeting.setHTML(data.opp_comments || '');
    } else {
      const meetingTa = document.getElementById('comments-firstmeeting-textarea');
      if (meetingTa) meetingTa.value = data.opp_comments || '';
    }
    document.getElementById('recording-input').value = data.first_meeting_recording || '';
    document.getElementById('deepdive-recording-input').value = data.deepdive_recording || '';
    document.getElementById('interviewing-process-editor').innerHTML = data.client_interviewing_process || '';

    // Signed: si tienes un campo de fecha de firma, calcula días
    if (data.nda_signature_or_start_date) {
      const signedDays = calculateDaysAgo(data.nda_signature_or_start_date);
      document.getElementById('signed-tag').textContent = `${signedDays} days ago`;
    } else {
      document.getElementById('signed-tag').textContent = '—';
    }

    // Expected fee / revenue e "interviewed candidates": van acá (y no al final)
    // para que queden pintados antes de esconder el overlay.
    document.getElementById('expected-fee-input').value = data.expected_fee ?? '';
    document.getElementById('expected-revenue-input').value = data.expected_revenue ?? '';
    const interviewedCountInput = document.getElementById('interviewed-count-input');
    if (interviewedCountInput) {
      interviewedCountInput.value = data.cantidad_entrevistados ?? '';
    }

    // Stage: sale del mismo payload (el SELECT hace `o.*`), así evitamos el
    // fetch a /opportunities/light que traía TODAS las opportunities.
    paintOpportunityStage(data.opp_stage);

    // ✅ Ya está todo lo visible del payload principal: sacamos el overlay.
    // Lo que queda (hire, leads, traffic light) hidrata por detrás.
    __oppLoading.hide();

    // 🔹 Mostrar el HIRE y guardar id en dataset + variable global (con fallback)
    try {
      const hireDisplay = document.getElementById('hire-display');
      const hiredId = Number(data.candidato_contratado) || null;

      if (hireDisplay) {
        // limpia estado
        hireDisplay.removeAttribute('data-candidate-id');
        hireDisplay.dataset.candidateId = '';
        if ('value' in hireDisplay) hireDisplay.value = '—';
        hireDisplay.textContent = '—';
      }

      if (hireDisplay && hiredId) {
        const r = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/candidates/${hiredId}`);
        if (r.ok) {
          const cand = await r.json();
          console.log('👤 Candidate API payload:', cand);

          // pinta nombre (sirve si hireDisplay es input o span/div)
          if ('value' in hireDisplay) hireDisplay.value = cand.name || '—';
          hireDisplay.textContent = cand.name || '—';

          // ⚠️ toma id con fallback por si el payload no trae candidate_id
          const cidRaw = (cand.candidate_id ?? cand.id ?? cand.candidateId ?? hiredId);
          const cid = String(cidRaw);

          // guarda en dataset, atributo y variable global
          hireDisplay.dataset.candidateId = cid;
          hireDisplay.setAttribute('data-candidate-id', cid);
          window.hireCandidateId = cid;

          console.log('👤 Hired candidate set:', cid, '-', cand.name);
        } else {
          window.hireCandidateId = null;
        }
      } else {
        window.hireCandidateId = null;
      }
    } catch (error) {
      console.error('Error loading hire candidate:', error);
      window.hireCandidateId = null;
    }
      window.currentAccountId = data.account_id;
        try {
          const [recruitersRes, salesRes] = await Promise.all([
            fetch(`${API_BASE}/users/recruiters`, { credentials: 'include' }),
            fetch(`${API_BASE}/users/sales-leads`, { credentials: 'include' })
          ]);
          const [recruiters, salesLeads] = await Promise.all([recruitersRes.json(), salesRes.json()]);

          const normalizeList = (list) => {
            const seen = new Set();
            return (Array.isArray(list) ? list : [])
              .map(person => {
                const email = String(
                  person.email_vintti ||
                  person.email ||
                  person.emailVintti ||
                  person.email_work ||
                  person.emailWork ||
                  ''
                ).trim().toLowerCase();
                const name = person.user_name
                  || person.name
                  || person.full_name
                  || person.email_vintti
                  || person.email
                  || email;
                return { email, name };
              })
              .filter(person => person.email && !HIDDEN_HR_EMAILS.has(person.email) && !seen.has(person.email) && seen.add(person.email))
              .sort((a, b) => a.name.localeCompare(b.name));
          };

          const salesLeadSelect = document.getElementById('details-sales-lead');
          const hrLeadSelect = document.getElementById('details-hr-lead');

          const recruiterOptions = normalizeList(recruiters);
          const salesOptions = normalizeList(salesLeads);

          if (hrLeadSelect) {
            hrLeadSelect.innerHTML = `<option value="">Assign HR Lead</option>`;
            recruiterOptions.forEach(person => {
              const opt = document.createElement('option');
              opt.value = person.email;
              opt.textContent = person.name;
              hrLeadSelect.appendChild(opt);
            });
            const hrLeadValue = String(data.opp_hr_lead || data.hr_lead || '').trim().toLowerCase();
            hrLeadSelect.value = HIDDEN_HR_EMAILS.has(hrLeadValue) ? '' : hrLeadValue;
          }

          if (salesLeadSelect) {
            salesLeadSelect.innerHTML = `<option value="">Select Sales Lead...</option>`;
            salesOptions.forEach(person => {
              const opt = document.createElement('option');
              opt.value = person.email;
              opt.textContent = person.name;
              salesLeadSelect.appendChild(opt);
            });
            const salesLeadValue = String(
              data.opp_sales_lead ||
              data.sales_lead ||
              data.account_manager ||
              ''
            ).trim().toLowerCase();
            salesLeadSelect.value = salesLeadValue;
          }
          if (data.opportunity_id) {
            reloadBatchCandidates();
          }
          // 🚨 Mostrar alerta si no hay HR Lead asignado
          if (!data.opp_hr_lead) {
            const alertBox = document.createElement('div');
            alertBox.textContent = "⚠️ This opportunity doesn't have an HR Lead assigned. Please assign one.";
            alertBox.style.background = '#fff3cd';
            alertBox.style.color = '#856404';
            alertBox.style.border = '1px solid #ffeeba';
            alertBox.style.padding = '12px';
            alertBox.style.borderRadius = '10px';
            alertBox.style.margin = '15px 0';
            alertBox.style.fontWeight = '500';
            alertBox.style.textAlign = 'center';

            const container = document.querySelector('.detail-main');
            container.insertBefore(alertBox, container.firstChild);
          }

        } catch (err) {
          console.error('Error loading users for Sales/HR Lead:', err);
        }

        } catch (err) {
          console.error("Error loading opportunity:", err);
          // Solo cuenta si el payload principal nunca llegó a pintarse; si ya
          // escondimos el overlay, __oppLoading.fail() es no-op.
          __oppLoading.fail('The server did not respond. Check your connection and try again.');
        }

  // Traffic light del career site: llega a Google Sheets y es lento, así que
  // lo dejamos correr sin await para que no retrase nada.
  updateCareerSheetTrafficLight();
}

function paintOpportunityStage(rawStage) {
  const stageText = (rawStage || '').toString().trim();
  const stageTag = document.getElementById('stage-tag');
  const stageSpan = document.getElementById('stage-text');
  if (!stageTag || !stageSpan) return;

  // Limpiar clases anteriores por si hay recarga
  stageTag.className = 'opportunity-stage-card';

  if (!stageText) {
    stageSpan.textContent = '—';
    return;
  }

  stageSpan.textContent = stageText;
  const cssClass = `stage-color-${stageText.toLowerCase().replace(/\s+/g, '-').replace(/[^\w-]/g, '')}`;
  stageTag.classList.add(cssClass);
}

// Top-level a propósito: estaba declarada dentro de loadOpportunityData, así que
// las llamadas desde los handlers de edición tiraban ReferenceError.
function updateJobDescriptionSummary() {
  const title = (document.getElementById('details-opportunity-name')?.value || '').trim();
  const client = (document.getElementById('client-name-input')?.value || '').trim();

  document.getElementById('job-role-title').textContent = title || 'Job Description';
  document.getElementById('job-meta-client').textContent = client || 'Client not assigned';
}
function formatDate(dateStr) {
  return toYMD(dateStr);
}




function calculateDaysAgo(dateStr) {
  return daysSinceYMD(toYMD(dateStr));
}
async function updateOpportunityField(fieldName, fieldValue) {
  const opportunityId = getOpportunityId();
  if (opportunityId === '—' || opportunityId === '') {
    console.error('Opportunity ID not found');
    return;
  }

  const payload = {};
  payload[fieldName] = fieldValue;

  try {
    const res = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/opportunities/${opportunityId}/fields`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.error(`❌ Error updating ${fieldName}:`, errorText);
    } else {
      console.log(`✅ ${fieldName} updated successfully`);
    }

  } catch (err) {
    console.error(`Error updating ${fieldName}:`, err);
  }
}

async function updateAccountField(fieldName, fieldValue) {
  const accountId = getAccountId();

  if (!accountId) {
    console.error('Account ID not found');
    return;
  }

  const payload = {};
  payload[fieldName] = fieldValue;

  try {
    const res = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/accounts/${accountId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      console.error(`Failed to update ${fieldName} in account`);
    }

  } catch (err) {
    console.error(`Error updating ${fieldName} in account:`, err);
  }
}
async function runJDClassifierAndPersist(opportunityData) {
  const oppId = getOpportunityId();
  if (!oppId) return;

  const jdHtml = opportunityData.hr_job_description || '';
  const payload = { job_description: jdHtml };

  // Llama a tu nuevo endpoint AI
  const r = await fetch(`${API_BASE.replace(/\/$/, '')}/ai/jd_to_career_fields`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!r.ok) {
    const t = await r.text();
    console.warn('⚠️ jd_to_career_fields returned non-OK:', t);
    return;
  }

  const { career_description, career_requirements, career_additional_info } = await r.json();

  // Pinta si existen los campos (en la popup o en la página)
  const descEl = document.getElementById('career-description');
  const reqsEl = document.getElementById('career-requirements');
  const addiEl = document.getElementById('career-additional');

  if (descEl) descEl.value = career_description || '';
  if (reqsEl) reqsEl.value = career_requirements || '';
  if (addiEl) addiEl.value = career_additional_info || '';

  // Persiste en DB (usa tu endpoint PATCH de fields)
  // Importante: no cambies nada si vino vacío; pero si quieres forzar guardado igual, elimina los "if (..)"
  if (typeof career_description === 'string') {
    await updateOpportunityField('career_description', career_description);
  }
  if (typeof career_requirements === 'string') {
    await updateOpportunityField('career_requirements', career_requirements);
  }
  if (typeof career_additional_info === 'string') {
    await updateOpportunityField('career_additional_info', career_additional_info);
  }

  console.log('✅ JD classified & saved.');
}

function getAccountId() {
  return window.currentAccountId || null;
}
// --- Crear batch
(function wireCreateBatchOnce(){
  const openBtn = document.querySelector('.btn-create');
  if (openBtn && !openBtn.dataset.wired) {
    openBtn.dataset.wired = '1';
    openBtn.addEventListener('click', (e)=>{
      e.preventDefault();
      const form = openBtn.closest('form');
      if (form) form.addEventListener('submit', ev => ev.preventDefault(), { once:true });
      document.getElementById('presentationDateInput').value = '';
      document.getElementById('createBatchPopup').classList.remove('hidden');
    });
  }

  let confirmBtn = document.getElementById('confirmCreateBatchBtn');
  if (!confirmBtn) return;

  if (!confirmBtn.dataset.cloned) {
    const clean = confirmBtn.cloneNode(true);
    clean.id = 'confirmCreateBatchBtn';
    clean.dataset.cloned = '1';
    confirmBtn.replaceWith(clean);
    confirmBtn = clean;
  }

  let creatingBatch = false;

  confirmBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (creatingBatch) return;
    creatingBatch = true;

    try {
      const btn = e.currentTarget;
      const popup = document.getElementById('createBatchPopup');
      const dateInput = document.getElementById('presentationDateInput');
      const opportunityId = getOpportunityId();

      const presentationDate = (dateInput?.value || '').trim();
      if (!opportunityId) { alert('❌ Invalid Opportunity ID'); return; }
      if (!presentationDate) { alert('❌ Please select a presentation date'); return; }

      btn.disabled = true;
      const originalText = btn.textContent;
      btn.textContent = 'Creating…';

      const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ presentation_date: presentationDate })
      });

      const data = await res.json().catch(()=> ({}));
      if (!res.ok) throw new Error(data?.error || 'Failed to create batch');

      popup?.classList.add('hidden');
      showFriendlyPopup(`✅ Batch #${data.batch_number} created`);
      await reloadBatchCandidates();
    } catch (err) {
      console.error('❌ Error creating batch:', err);
      alert('❌ Could not create batch');
    } finally {
      const btn = document.getElementById('confirmCreateBatchBtn');
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Create';
      }
      creatingBatch = false;
    }
  });

  const closeBtn = document.getElementById('closeCreateBatchPopup');
  if (closeBtn && !closeBtn.dataset.wired) {
    closeBtn.dataset.wired = '1';
    closeBtn.addEventListener('click', (e)=>{
      e.preventDefault();
      const form = closeBtn.closest('form');
      if (form) form.addEventListener('submit', ev => ev.preventDefault(), { once:true });
      document.getElementById('createBatchPopup').classList.add('hidden');
    });
  }
})();
let batchDetailRequestId = 0;
async function loadBatchesForOpportunity(opportunityId) {
  const container = document.getElementById('batch-detail-container');
  if (!container) return;

  const requestId = ++batchDetailRequestId;
  container.innerHTML = '';
  window.__clientViewsMap = {};
  window.__clearanceMap = {};

  try {
    const batchesRes = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/opportunities/${opportunityId}/batches`);
    const batches = await batchesRes.json();

    if (requestId !== batchDetailRequestId) return;

    // Fetch all batches' candidates first so we can look up client CV-view stats in one call.
    const batchCandidatesById = {};
    const candidateIds = new Set();
    for (const batch of batches) {
      const batchCandidatesRes = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/batches/${batch.batch_id}/candidates`);
      const batchCandidates = await batchCandidatesRes.json();
      if (requestId !== batchDetailRequestId) return;
      batchCandidatesById[batch.batch_id] = batchCandidates;
      batchCandidates.forEach(c => candidateIds.add(c.candidate_id));
    }

    // Client CV-view stats (candidate_id -> {view_count, last_viewed_at}); external opens only.
    if (candidateIds.size) {
      try {
        const idsParam = Array.from(candidateIds).join(',');
        const viewsRes = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/resume-tracking/candidates?ids=${idsParam}`);
        if (viewsRes.ok) {
          const viewsData = await viewsRes.json();
          window.__clientViewsMap = viewsData.candidates || {};
        }
      } catch (err) {
        console.warn('⚠️ Could not load client CV views', err);
      }
    }

    // Habilitaciones de client process: por qué un candidato del batch no se envió a review.
    // Sin esto el perfil simplemente no aparecía en la cola de sales y nadie sabía por qué.
    try {
      const clRes = await fetch(
        `${API_BASE}/opportunities/${opportunityId}/client_process_clearances`,
        { headers: { 'X-User-Email': currentUserEmail() } });
      if (clRes.ok) window.__clearanceMap = (await clRes.json()).candidates || {};
    } catch (err) {
      console.warn('⚠️ Could not load client process clearances', err);
    }
    if (requestId !== batchDetailRequestId) return;

    for (const batch of batches) {
      if (requestId !== batchDetailRequestId) return;
      const box = createBatchBox(batch);
      const candidateContainer = box.querySelector('.batch-candidates');

      for (const candidate of (batchCandidatesById[batch.batch_id] || [])) {
        if (requestId !== batchDetailRequestId) return;
        const cardElement = createCandidateCard(candidate, batch.batch_id);
        candidateContainer.appendChild(cardElement);
      }

      if (requestId !== batchDetailRequestId) return;
      container.appendChild(box);
    }
  } catch (err) {
    console.error('Error loading batches:', err);
  }
}

async function reloadBatchCandidates() {
  const opportunityId = getOpportunityId();
  if (opportunityId && opportunityId !== '—') {
    await loadBatchesForOpportunity(opportunityId);
  }
}

// Borrar un batch o sacar un candidato de un batch: sólo la misma lista que puede
// borrar en el Pipeline (PIPELINE_DELETE_WHITELIST de pipeline.js, que carga antes).
function canDeleteInBatches() {
  return typeof canCurrentUserDeletePipelineCandidate === 'function'
    && canCurrentUserDeletePipelineCandidate();
}

function createBatchBox(batch) {
  const canDelete = canDeleteInBatches();
  const box = document.createElement('div');
  box.classList.add('batch-box');
  box.setAttribute('data-batch-id', batch.batch_id);

  box.innerHTML = `
    <div class="batch-actions">
      <div class="batch-title-wrap">
        <h3>Batch #${batch.batch_number}</h3>
        <span class="batch-title-caption">Candidate review list</span>
      </div>
      <div>
        <button class="btn-add" type="button" title="Add Candidate" aria-label="Add Candidate" data-tooltip="Add Candidate">
          <img src="./assets/img/add.png" alt="" />
        </button>
        <button class="btn-send" type="button" title="Send for Approval" aria-label="Send for Approval" data-tooltip="Send for Approval">
          <img src="./assets/img/check.png" alt="" />
        </button>
        ${canDelete ? `<button class="btn-delete" data-batch-id="${batch.batch_id}" title="Delete Batch">🗑️</button>` : ''}
      </div>
    </div>
    <div class="batch-candidate-head" aria-hidden="true">
      <span class="batch-candidate-head__candidate">Candidate</span>
      <span class="batch-candidate-head__country">Country</span>
      <span class="batch-candidate-head__salary">Salary</span>
      <span class="batch-candidate-head__status">Status</span>
      <span class="batch-candidate-head__action">${canDelete ? 'Action' : ''}</span>
    </div>
    <div class="batch-candidates"></div>
  `;

  box.querySelector('.btn-add').addEventListener('click', async (e) => {
  // Lógica para abrir la popup de agregar candidato
  console.log("🟢 Add Candidate clicked for batch:", batch.batch_id);
  const batchBox = e.target.closest(".batch-box");
  if (!batchBox) return;

  const batchId = batchBox.getAttribute("data-batch-id");
  if (!batchId) return;

  // Muestra la popup de agregar candidato (batchCandidatePopup)
  document.getElementById("batchCandidatePopup").classList.remove("hidden");

  // Llama a la función para cargar los candidatos disponibles a asignar a ese batch
  await loadAvailableCandidatesForBatch(batchId);
});


  box.querySelector('.btn-send').addEventListener('click', () => openApprovalPopup(batch.batch_id));
  box.querySelector('.btn-delete')?.addEventListener('click', async (e) => {
    const confirmed = confirm('⚠️ Are you sure you want to delete this batch?');
    if (!confirmed) return;
    await deleteBatch(e.currentTarget.getAttribute('data-batch-id'));
  });

  return box;
}

function formatViewDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return `today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function createCandidateCard(c, batchId) {
  const template = document.getElementById('candidate-card-template');
  const cardFragment = template.content.cloneNode(true);
  const cardElement = cardFragment.querySelector('.candidate-card');
  cardElement.setAttribute('data-candidate-id', c.candidate_id);
  const isBlacklisted = Boolean(c.is_blacklisted || c.blacklist);

  const candidateName = (c.name || 'Unnamed candidate').trim();
  const flag = getFlagEmoji(c.country);
  const formattedCountry = formatCountryDisplay(c.country);
  const countryText =
    formattedCountry && formattedCountry !== '—'
      ? `${flag ? flag + ' ' : ''}${formattedCountry}`
      : '—';
  const salaryText = c.salary_range ? `$${c.salary_range}` : '—';
  const emailText = c.email || 'No email available';

  cardElement.querySelector('.candidate-name').textContent = candidateName;
  cardElement.querySelector('.candidate-country').textContent = countryText;
  cardElement.querySelector('.candidate-salary').textContent = salaryText;
  cardElement.querySelector('.candidate-email').textContent = emailText;
  cardElement.querySelector('.candidate-img').src = `https://randomuser.me/api/portraits/lego/${c.candidate_id % 10}.jpg`;
  cardElement.querySelector('.candidate-img').alt = `${candidateName} avatar`;

  // Client CV-view badge (populated in loadBatchesForOpportunity).
  const viewsMap = window.__clientViewsMap || {};
  const viewInfo = viewsMap[String(c.candidate_id)];
  const primaryCell = cardElement.querySelector('.candidate-primary');
  if (primaryCell) {
    const badge = document.createElement('span');
    badge.className = 'client-view-badge';
    badge.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin-top:3px;font-size:0.72rem;font-weight:600;padding:2px 8px;border-radius:999px;width:fit-content;';
    if (viewInfo && viewInfo.view_count > 0) {
      const times = viewInfo.view_count === 1 ? '1 time' : `${viewInfo.view_count} times`;
      const when = formatViewDate(viewInfo.last_viewed_at);
      badge.style.background = '#e6f7ed';
      badge.style.color = '#1a7a44';
      badge.textContent = `👁️ Seen by client · ${times}${when ? ' · ' + when : ''}`;
      badge.title = `Last opened: ${when || '—'}`;
    } else {
      badge.style.background = '#f0f0f3';
      badge.style.color = '#888';
      badge.textContent = '👁️ Not opened yet';
    }
    primaryCell.appendChild(badge);

    // Chip de client process. Va en la tarjeta y no sólo en el mail para que quede
    // REGISTRO: cualquiera que abra el batch entiende por qué falta ese perfil en sales,
    // sin tener que preguntar ni buscar el mail.
    const cl = (window.__clearanceMap || {})[String(c.candidate_id)];
    if (cl) {
      const CHIP = {
        rejected: ['⛔ Blocked — client process', '#ffe0e6', '#a30f31'],
        pending:  ['⏳ Waiting on approval — client process', '#ffe9b8', '#8a5a00'],
        approved: ['✅ Cleared — client process', '#e6f7ed', '#1a7a44'],
      };
      const [label, bg, fg] = CHIP[cl.status] || [];
      if (label) {
        const chip = document.createElement('span');
        chip.className = 'client-process-badge';
        chip.style.cssText = badge.style.cssText;
        chip.style.background = bg;
        chip.style.color = fg;
        chip.textContent = label;
        const n = cl.client_process_count ?? cl.opps_at_request;
        // El title lleva el porqué completo: en la tarjeta no entra y truncarlo sería
        // dejar el chip sin la única parte accionable.
        chip.title = [
          `In ${n} client process${n === 1 ? '' : 'es'} (limit ${cl.limit || 3}).`,
          cl.status === 'rejected' ? `Blocked by ${cl.decided_by || '—'}.` : '',
          cl.status === 'approved' ? `Cleared by ${cl.decided_by || '—'}.` : '',
          cl.status === 'pending' ? 'Waiting for Agostina to approve or block.' : '',
          cl.decision_note ? `Reason: ${cl.decision_note}` : '',
        ].filter(Boolean).join(' ');
        primaryCell.appendChild(chip);
      }
    }
  }

  if (isBlacklisted) {
    if (typeof applyBlacklistStyles === 'function') {
      applyBlacklistStyles(cardElement, '0.9rem');
    } else {
      cardElement.dataset.blacklisted = 'true';
      cardElement.style.backgroundColor = '#ffecec';
      cardElement.style.border = '1px solid #f5b5b5';
      cardElement.style.boxShadow = '0 2px 8px rgba(245, 181, 181, 0.35)';
      cardElement.querySelectorAll('.candidate-name').forEach((el) => {
        const indicator = document.createElement('span');
        indicator.className = 'blacklist-indicator';
        indicator.textContent = '🚨';
        indicator.title = 'Black list';
        indicator.style.marginLeft = '0.35rem';
        indicator.style.fontSize = '0.9rem';
        indicator.setAttribute('aria-label', 'Blacklisted candidate');
        el.appendChild(document.createTextNode(' '));
        el.appendChild(indicator);
        if (typeof attachBlacklistTooltip === 'function') {
          attachBlacklistTooltip(indicator);
        }
      });
    }
  }

  if (typeof window.decorateCandidateAssociations === 'function') {
    window.decorateCandidateAssociations(cardElement, c, {
      indicatorSize: '14px',
      fallbackTargetSelector: '.candidate-primary'
    });
  }

  const dropdown = cardElement.querySelector('.candidate-status-dropdown');
  dropdown.value = getCanonicalCandidateStatus(c.status || "Client Interviewing");
  setDropdownValue(dropdown, c.status);
  paintCandidateStatus(dropdown);

  dropdown.addEventListener('change', () => {
    paintCandidateStatus(dropdown);
    updateCandidateStatus(c.candidate_id, batchId, dropdown.value);
    logOpportunityDetailTrack(`opp-details-pipeline-status-${dropdown.value || 'unknown'}`);
  });

  cardElement.addEventListener('click', (e) => {
    if (e.target.closest('.candidate-status-dropdown') || e.target.closest('.delete-candidate-btn')) return;
    window.location.href = `/candidate-details.html?id=${c.candidate_id}`;
  });

  const trash = cardElement.querySelector('.delete-candidate-btn');
  if (trash && !canDeleteInBatches()) {
    trash.remove();
  } else if (trash) {
    trash.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const confirmed = confirm(`⚠️ Remove ${c.name} from this batch?`);
      if (!confirmed) return;
      await removeCandidateFromBatch(c.candidate_id, batchId);
    });
  }

  return cardElement;
}

function getCandidateStatusTone(status) {
  const normalized = String(status || '').toLowerCase();
  if (normalized.includes('hired')) return 'success';
  if (normalized.includes('rejected') || normalized.includes('abandoned')) return 'danger';
  if (normalized.includes('interview') || normalized.includes('testing')) return 'warning';
  return 'info';
}

function paintCandidateStatus(dropdown) {
  if (!dropdown) return;
  dropdown.dataset.statusTone = getCandidateStatusTone(dropdown.value);
}

function setDropdownValue(dropdown, status) {
  if (!status) return;
  const canonicalStatus = getCanonicalCandidateStatus(status);
  const options = dropdown.options;
  let found = false;
  for (let i = 0; i < options.length; i++) {
    if (options[i].value.trim() === canonicalStatus.trim()) {
      options[i].selected = true;
      found = true;
      break;
    }
  }
  if (!found) {
    console.warn('⚠️ Status not found in options:', status);
  }
}

function getCanonicalCandidateStatus(status) {
  const rawStatus = String(status || '').trim();
  const normalized = rawStatus.toLowerCase();
  const legacyStatusMap = {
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
  };
  return legacyStatusMap[normalized] || rawStatus;
}

async function updateCandidateStatus(candidateId, batchId, newStatus) {
  try {
    const res = await fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/candidates_batches/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: candidateId, batch_id: batchId, status: newStatus })
    });

    const result = await res.json();
    if (res.ok) {
      showFriendlyPopup('✅ Status updated');
    } else {
      showFriendlyPopup('❌ Error updating status');
    }
  } catch (err) {
    console.error('❌ Error updating status:', err);
  }
}

async function deleteBatch(batchId) {
  try {
    // El backend sólo deja borrar a la lista de PIPELINE_DELETE_WHITELIST (por X-User-Email).
    const res = await fetch(`${API_BASE}/batches/${batchId}`, {
      method: 'DELETE',
      headers: { 'X-User-Email': currentUserEmail() }
    });
    if (res.status === 403) {
      alert('🚫 You do not have permission to delete batches.');
    } else if (res.ok) {
      alert('✅ Batch deleted successfully');
      await reloadBatchCandidates();
    } else {
      alert('❌ Error deleting batch');
    }
  } catch (err) {
    console.error('Error deleting batch:', err);
    alert('❌ Could not delete batch');
  }
}

async function removeCandidateFromBatch(candidateId, batchId) {
  try {
    const res = await fetch(`${API_BASE}/candidates_batches`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-User-Email': currentUserEmail() },
      body: JSON.stringify({ candidate_id: candidateId, batch_id: batchId })
    });

    if (res.status === 403) {
      alert('🚫 You do not have permission to remove candidates from a batch.');
    } else if (res.ok) {
      showFriendlyPopup('✅ Candidate removed from batch');
      await reloadBatchCandidates();
    } else {
      alert('❌ Failed to remove candidate');
    }
  } catch (err) {
    console.error('❌ Error removing candidate:', err);
    alert('❌ Could not remove candidate');
  }
}

/* ===========================================================================
   "Send for Approval" — dos usos en un botón
   ===========================================================================
   El mismo botón se usa para mandarle los CVs al sales lead (que los aprueba) y para
   mandárselos al cliente. Se distinguen por los destinatarios: si entre ellos hay alguien
   que puede revisar, es review interno; si no, es para el cliente.

   La detección NO es silenciosa a propósito: el banner dice qué va a pasar y se puede
   forzar el otro modo. Si se equivocara sin avisar, o el cliente recibe un mail interno con
   botón de revisión, o el sales lead recibe la carta de cliente y no se crea ningún review.
   =========================================================================== */

let approvalReviewers = null;   // Set<email> | null si todavía no cargó

function currentUserEmail() {
  return (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '')
    .toLowerCase().trim();
}

async function loadApprovalReviewers() {
  if (approvalReviewers) return approvalReviewers;
  try {
    const r = await fetch(`${API_BASE}/cv_reviews/reviewers`, {
      headers: { 'X-User-Email': currentUserEmail() },
    });
    const d = r.ok ? await r.json() : { emails: [] };
    approvalReviewers = new Set((d.emails || []).map(e => String(e).toLowerCase()));
  } catch {
    // Sin la lista no se puede afirmar que hay un sales lead: se cae a modo cliente, que es
    // el comportamiento de siempre. Fallar hacia "no crear reviews" es lo seguro.
    approvalReviewers = new Set();
  }
  return approvalReviewers;
}

function approvalRecipients() {
  const val = (ch) => (ch ? ch.getValue().map(o => String(o.value || '').toLowerCase()) : []);
  return [...val(window.approvalToChoices), ...val(window.approvalCcChoices)].filter(Boolean);
}

// Mismo criterio que el backend (_is_internal): vale el dominio O estar en la lista del
// equipo, porque hay gente de la casa con casilla propia. `approvalTeamEmails` se llena al
// abrir el popup con los mismos usuarios que pueblan los dos selects.
let approvalTeamEmails = new Set();

function approvalIsInternal(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  return e.endsWith('@vintti.com') || approvalTeamEmails.has(e);
}

// A quién NO se le puede mandar el mail interno. El backend los descarta igual; esto es
// para enterarse antes de apretar Send, no después.
function approvalExternalRecipients() {
  return approvalRecipients().filter(e => !approvalIsInternal(e));
}

function approvalDetectedLeads() {
  if (!approvalReviewers) return [];
  return approvalRecipients().filter(e => approvalReviewers.has(e));
}

// Con qué marca salen los CVs que lleva este mail. La decide la cuenta de ESTA opportunity,
// no el candidato: la misma persona puede estar en un proceso de Vintti AI y en éste, y por
// eso cada link viaja con ?opportunity_id=. Se avisa antes de apretar Send porque el mail
// no muestra la marca por ningún lado — está adentro del CV que abre el cliente.
function approvalBrandNote() {
  const ctx = window.__approvalCtx || {};
  const account = escapeHtmlLite(ctx.accountName || 'This account');
  return ctx.vinttiAi
    ? `<span class="approval-mode-brand approval-mode-brand--ai">
         📄 The CVs go out with the <b>vintti.ai</b> branding — ${account} is a Vintti AI account.
       </span>`
    : `<span class="approval-mode-brand">
         📄 The CVs go out with the <b>Vintti</b> branding — ${account} is a regular Vintti account.
       </span>`;
}

// --- LinkedIn al día antes de mandar a review (batch) ------------------------------
// Mismo criterio que el popup de candidate-details: el score compara cada CV contra el
// LinkedIn del candidato, y la copia de Coresignal puede tener meses. Con más de 90 días
// (LINKEDIN_STALE_DAYS en backend/utils/cv_review_ai.py) el chequeo no resta y la sales
// lead ve "not scored". Se pide pegar el de hoy; si no, el segundo click manda igual.
let approvalLiWarned = false;

// Tras el aviso, el botón dice lo que va a pasar ("Send without LinkedIn update") en vez de
// pedir "click Send again". Sólo en modo review: en modo cliente no hay chequeo de LinkedIn.
function setApprovalSendLabel() {
  const btn = document.getElementById('sendApprovalEmailBtn');
  if (!btn || btn.disabled) return;   // mientras manda dice "Sending…"; no pisarlo
  btn.textContent = approvalLiWarned && approvalMode() === 'review'
    ? 'Send without LinkedIn update' : 'Send';
}
const approvalLiDate = (iso) => new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
// Mismo criterio que normalizeLinkedinUrl() de candidate-details.js. Sin algo que parezca
// una URL (un "—", un nombre) no se ofrece link.
function approvalLiUrl(u) {
  let v = String(u || '').trim();
  if (!v || !/linkedin\.com|^https?:\/\//i.test(v)) return '';
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v.replace(/^\/+/, '');
  return v;
}

async function loadApprovalLinkedin(candidates) {
  const block = document.getElementById('approval-li-block');
  const list = document.getElementById('approval-li-list');
  const msg = document.getElementById('approval-li-msg');
  if (!block || !list) return;
  approvalLiWarned = false;
  setApprovalSendLabel();
  block.hidden = true;
  list.innerHTML = '';
  if (msg) msg.textContent = '';
  const ids = (candidates || []).map(c => c.candidate_id).filter(Boolean);
  if (!ids.length) return;
  let data;
  try {
    const r = await fetch(`${API_BASE}/candidates/linkedin_status?ids=${ids.join(',')}`);
    if (!r.ok) return;
    data = await r.json();
  } catch { return; }   // si falla, se manda como siempre
  const days = data.stale_days || 90;
  const rows = [];
  ids.forEach(id => {
    const st = (data.candidates || {})[String(id)];
    if (!st) return;
    const newest = [st.pasted_at, st.coresignal_as_of].filter(Boolean)
      .map(d => d.slice(0, 10)).sort().pop();
    if (newest && (Date.now() - approvalLiDate(newest)) / 864e5 <= days) return;
    const why = newest
      ? `LinkedIn from ${approvalLiDate(newest).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`
      : 'no LinkedIn yet';
    const url = approvalLiUrl(st.linkedin_url);
    // stopPropagation: el link vive dentro del <summary> y si no, el click abre/cierra el desplegable.
    const open = url
      ? `<a class="approval-li-open" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Open LinkedIn ↗</a>`
      : `<em class="approval-li-nolink">no LinkedIn link</em>`;
    rows.push(`<details class="approval-li-item" data-cid="${id}">
        <summary><b>${escapeHtml(st.name || `#${id}`)}</b><span>${why}</span>${open}</summary>
        <textarea rows="5" placeholder="Not the link — open their LinkedIn (link above), select the whole Experience section, copy it and paste the text here."></textarea>
      </details>`);
  });
  if (!rows.length) return;
  block.querySelector('.approval-li-lead').textContent =
    `${rows.length} candidate${rows.length > 1 ? 's have' : ' has'} a LinkedIn over ${days} days old `
    + `(or none). The AI checks each CV against it — paste the current Experience section so `
    + `it's checked against today's profile. Optional: you can send without it.`;
  list.innerHTML = rows.join('');
  block.hidden = false;
}

// true = se puede mandar. Guarda lo pegado; si quedan viejos sin pegar, avisa una vez.
// Etiquetas del CV checklist de candidate-details (mismas claves que CV_CHECKLIST_KEYS
// de candidates_routes.py). Si alguno no lo tiene completo, confirm() con lo que falta.
// Si el GET falla no frena: es un recordatorio, no un gate.
const CV_CHECKLIST_LABELS = {
  job_hopping: 'Job hopping',
  linkedin_match: 'CV matches LinkedIn',
  tools_in_experience: 'Tools in experiences',
  recorder_link: 'Recorder link',
  dates_ok: 'Dates',
  clip_name: 'Clip name',
};

async function approvalCvChecklistOk(candidates) {
  if (!candidates.length) return true;
  const ids = candidates.map(c => c.id).join(',');
  const r = await fetch(`${API_BASE}/candidates/cv_checklist?ids=${encodeURIComponent(ids)}`);
  if (!r.ok) return true;
  const data = await r.json();
  const lines = [];
  for (const c of candidates) {
    const items = data.candidates?.[String(c.id)]?.items || {};
    const missing = Object.keys(CV_CHECKLIST_LABELS).filter(k => items[k] !== true);
    if (missing.length) {
      lines.push(`• ${c.name || `Candidate #${c.id}`}: ${missing.map(k => CV_CHECKLIST_LABELS[k]).join(', ')}`);
    }
  }
  if (!lines.length) return true;
  return confirm(`Some CVs don't have the checklist complete:\n\n${lines.join('\n')}\n\nSend anyway?`);
}

async function approvalLinkedinGate() {
  const block = document.getElementById('approval-li-block');
  const msg = document.getElementById('approval-li-msg');
  if (!block || block.hidden) return true;
  const items = [...block.querySelectorAll('.approval-li-item')];
  for (const it of items) {
    const text = (it.querySelector('textarea')?.value || '').trim();
    if (!text) continue;
    const r = await fetch(`${API_BASE}/candidates/${it.dataset.cid}/linkedin_paste`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }).catch(() => null);
    if (!r || !r.ok) {
      const body = r ? await r.json().catch(() => ({})) : {};
      const name = it.querySelector('summary b')?.textContent || 'a candidate';
      if (msg) msg.textContent = `Could not save the LinkedIn of ${name}: ${body.error || 'network error'}`;
      it.open = true;
      return false;
    }
    it.remove();
  }
  const left = block.querySelectorAll('.approval-li-item').length;
  if (!left) {
    block.hidden = true;
    approvalLiWarned = false;
    setApprovalSendLabel();
    return true;
  }
  if (!approvalLiWarned) {
    approvalLiWarned = true;
    if (msg) msg.textContent = `${left} still without a current LinkedIn. Paste it above, or `
      + `send without the update: their LinkedIn check will show as "not scored" and nothing `
      + `comes off the score.`;
    // El llamador re-habilita el botón después de esto; el label se pone ahí abajo.
    return false;
  }
  return true;
}

function approvalMode() {
  const ctx = window.__approvalCtx || {};
  if (ctx.modeOverride) return ctx.modeOverride;
  return approvalDetectedLeads().length ? 'review' : 'client';
}

function renderApprovalMode() {
  const ctx = window.__approvalCtx || {};
  const banner = document.getElementById('approval-mode-banner');
  if (!banner) return;
  const mode = approvalMode();
  const leads = approvalDetectedLeads();
  const outsiders = mode === 'review' ? approvalExternalRecipients() : [];
  const n = ctx.candidateCount || 0;

  // El aviso de override va en su propia línea, no metido entre paréntesis en el medio de la
  // oración, que era ilegible.
  const manual = ctx.modeOverride
    ? '<span class="approval-mode-note">You set this manually — detection said the opposite.</span>'
    : '';
  banner.className = `approval-mode approval-mode--${mode}`;
  setApprovalSendLabel();
  banner.innerHTML = mode === 'review'
    ? `<div class="approval-mode-head">Internal review</div>
       <div class="approval-mode-body">
         Creates <b>${n} review${n === 1 ? '' : 's'}</b> and scores each CV with AI.
         ${leads.length ? `Going to <b>${leads.map(escapeHtmlLite).join(', ')}</b>.` : ''}
         <span class="approval-mode-note">The client-ready email goes attached, so they can
         forward it once they approve.</span>
         ${outsiders.length ? `<span class="approval-mode-warn">
           ⚠️ This email carries AI scores and internal warnings, so it only goes to the team.
           <b>${outsiders.map(escapeHtmlLite).join(', ')}</b> will not receive it —
           send to the client separately.
         </span>` : ''}
         ${manual}
         ${approvalBrandNote()}
       </div>
       <button type="button" class="approval-mode-switch" id="approval-mode-switch">
         Send to client instead
       </button>`
    : `<div class="approval-mode-head">To the client</div>
       <div class="approval-mode-body">
         Only the email goes out — no reviews, no AI score.
         ${leads.length ? '' : 'No sales lead among the recipients.'}
         ${manual}
         ${approvalBrandNote()}
       </div>
       <button type="button" class="approval-mode-switch" id="approval-mode-switch">
         Send for review instead
       </button>`;

  document.getElementById('approval-mode-switch').addEventListener('click', () => {
    ctx.modeOverride = approvalMode() === 'review' ? 'client' : 'review';
    renderApprovalMode();
  });

  // El cuerpo del mail cambia según el modo. Mandarle a un sales lead una carta que arranca
  // con "Hi XXX, hope you're doing great" no tiene sentido; y peor es poder editarla y
  // mandarla así. En modo review el backend arma el mail (lista, scores y CTA) y acá sólo
  // queda una nota opcional.
  const clientWrap = document.getElementById('approval-client-fields');
  const reviewWrap = document.getElementById('approval-review-fields');
  if (clientWrap) clientWrap.hidden = (mode === 'review');
  if (reviewWrap) reviewWrap.hidden = (mode !== 'review');

  if (mode === 'client' && ctx.clientBody) {
    const msg = document.getElementById('approval-message');
    if (msg && !msg.innerHTML.trim()) msg.innerHTML = ctx.clientBody;
  }
}

function escapeHtmlLite(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Mismo criterio laxo que el backend: algo@algo.tld, sin espacios. No validamos RFC 5322,
// sólo descartamos lo que claramente no es una dirección.
const APPROVAL_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/;

/* Permite escribir direcciones que NO están en el desplegable.
   El select se llena sólo con usuarios de Vintti (GET /users), y Choices.js sobre un
   <select multiple> no acepta valores libres: hasta ahora el mail "al cliente" sólo podía
   dirigirse a gente de Vintti, así que nunca pudo llegarle a un cliente de verdad.
   Acá se engancha el Enter: si lo tipeado es un mail y no está en la lista, se agrega como
   opción al vuelo y se selecciona. */
function allowCustomEmails(choices) {
  const input = choices?.input?.element;
  if (!input || input.__customEmailsWired) return;
  input.__customEmailsWired = true;

  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ',' && e.key !== 'Tab') return;
    const typed = (input.value || '').trim().toLowerCase().replace(/,$/, '');
    if (!typed) return;

    // Si ya coincide con una opción del desplegable, dejamos que Choices haga lo suyo.
    const known = (choices.config?.choices || [])
      .concat(choices._store?.choices || [])
      .some(c => String(c.value || '').toLowerCase() === typed);
    if (known) return;

    if (!APPROVAL_EMAIL_RE.test(typed)) return;   // no es un mail: no inventamos nada

    e.preventDefault();
    e.stopPropagation();
    try {
      choices.setChoices([{ value: typed, label: typed, selected: true }],
                         'value', 'label', false);
    } catch {
      // Algunas versiones no aceptan selected en setChoices: seleccionamos aparte.
      try {
        choices.setChoices([{ value: typed, label: typed }], 'value', 'label', false);
        choices.setChoiceByValue(typed);
      } catch { return; }
    }
    choices.clearInput();
    // El modo depende de los destinatarios, así que hay que recalcularlo.
    renderApprovalMode();
  });
}

async function openApprovalPopup(batchId) {
  const opportunityId = document.getElementById("opportunity-id-text").getAttribute("data-id");
// Obtener info completa de la oportunidad, incluyendo client_name
const [opportunityInfoRes, batchListRes] = await Promise.all([
  fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/opportunities/${opportunityId}`),
  fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/opportunities/${opportunityId}/batches`)
]);
const opportunityInfo = await opportunityInfoRes.json();
const batchList = await batchListRes.json();
const batchInfo = batchList.find(b => b.batch_id === batchId);

const subject = `Batch#${batchInfo.batch_number} – ${opportunityInfo.opp_position_name} – ${opportunityInfo.account_name}`;

const [usersRes, batchCandidatesRes] = await Promise.all([
  fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/users`),
  fetch(`https://7m6mw95m8y.us-east-2.awsapprunner.com/batches/${batchId}/candidates`)
]);

const users = await usersRes.json();
const batchCandidates = await batchCandidatesRes.json();

// Quién puede revisar de verdad. MISMA fuente que la autorización del backend
// (user_roles.role_type='sales_lead' + la supervisión), NO /users/sales-leads, que sale de
// account.account_manager y es otro conjunto: usar el equivocado llevaría a que el popup
// diga "modo review" y después el backend le devuelva 403 a esa persona.
await loadApprovalReviewers();

  const toSelect = document.getElementById('approval-to');
  const ccSelect = document.getElementById('approval-cc');
  toSelect.innerHTML = '';
  ccSelect.innerHTML = '';

  const salesLead = (opportunityInfo.opp_sales_lead || '').trim().toLowerCase();

  approvalTeamEmails = new Set(
    users.map(u => String(u.email_vintti || '').trim().toLowerCase()).filter(Boolean)
  );

  users.forEach(user => {
    const option = document.createElement('option');
    option.value = user.email_vintti;
    option.textContent = user.user_name;
    // El sales lead de la opp ya venía en el payload y el popup lo ignoraba: había que
    // elegir cada destinatario a mano, todas las veces.
    if (salesLead && (user.email_vintti || '').toLowerCase() === salesLead) {
      option.selected = true;
    }
    toSelect.appendChild(option);

    const optionCc = option.cloneNode(true);
    optionCc.selected = false;
    ccSelect.appendChild(optionCc);
  });

  if (window.approvalToChoices) approvalToChoices.destroy();
  if (window.approvalCcChoices) approvalCcChoices.destroy();

  // noResultsText: sin esto Choices dice "No results found" a secas y nada sugiere que se
  // pueda escribir una dirección de afuera.
  const choicesOpts = {
    removeItemButton: true,
    noResultsText: 'Not on the team — press Enter to use this address',
    placeholderValue: 'Pick someone, or type any email',
  };
  window.approvalToChoices = new Choices(toSelect, choicesOpts);
  window.approvalCcChoices = new Choices(ccSelect, choicesOpts);
  allowCustomEmails(window.approvalToChoices);
  allowCustomEmails(window.approvalCcChoices);

  // El handler de #sendApprovalEmailBtn está registrado una sola vez a nivel de módulo y no
  // captura nada, así que sin esto no hay forma de saber de qué batch se trata.
  window.__approvalCtx = {
    batchId,
    opportunityId,
    batchNumber: batchInfo.batch_number,
    candidateCount: batchCandidates.length,
    // Para el aviso del CV checklist al mandar (approvalCvChecklistOk).
    candidates: batchCandidates.map(c => ({ id: c.candidate_id, name: c.name })),
    salesLead,
    // La cuenta de la opp es la que decide la marca de los CVs y la firma del mail.
    // Viene de GET /opportunities/<id>; el backend lo devuelve como booleano, pero se
    // normaliza igual que en candidate-details.js por si algún día llega como texto.
    vinttiAi: ['true', 't', '1', 'yes'].includes(
      String(opportunityInfo.vintti_ai ?? '').toLowerCase().trim()
    ) || opportunityInfo.vintti_ai === true || opportunityInfo.vintti_ai === 1,
    accountName: opportunityInfo.account_name || '',
    modeOverride: null,   // null = lo decide la detección
  };

  // Recalcular el modo cada vez que cambian los destinatarios. Nadie escuchaba eventos de
  // Choices.js en el repo todavía.
  ['addItem', 'removeItem', 'change'].forEach(ev => {
    toSelect.addEventListener(ev, renderApprovalMode);
    ccSelect.addEventListener(ev, renderApprovalMode);
  });

  // El fallback de la firma sigue a la cuenta: un cliente de Vintti AI no debería recibir
  // un mail firmado por "The Vintti Team" con un CV que dice vintti.ai. Si la persona tiene
  // su nickname configurado, ese gana igual que antes.
  const yourName = localStorage.getItem('nickname')
    || (window.__approvalCtx.vinttiAi ? 'The Vintti AI Team' : 'The Vintti Team');

let candidateBlocks = '';

for (let c of batchCandidates) {
  // La vacante va en el link porque es la que define la marca del CV (Vintti vs
  // vintti.ai): el mismo candidato puede estar en un proceso de Vintti AI y en éste, y
  // este mail es el que ve el cliente.
  const resumeUrl = `https://vinttihub.vintti.com/resume-readonly.html?id=${c.candidate_id}&opportunity_id=${opportunityId}`;
  // Acá había un fetch a /resumes/<id> cuyo resultado no se usaba nunca: un round-trip
  // serie y bloqueante por candidato, parte de por qué el popup tardaba en abrir.
  candidateBlocks += `
      <li style="margin-bottom: 10px;">
        <strong>Name:</strong> ${c.name}<br>
        <strong>Monthly Cost:</strong> $${c.salary_range || '—'}<br>
        <strong>Resume:</strong> <em><a href="${resumeUrl}" target="_blank">${resumeUrl}</a></em><br>
      </li>
    `;
}

// La plantilla de cliente se guarda tal cual para poder volver a ella con el override.
window.__approvalCtx.clientBody = `
  <p>Hi XXX,</p>
  <p>Hope you're doing great!</p>
  <p>
    XXX has handpicked a shortlist of candidates who align with everything you outlined — from experience to budget.
    We’re confident you’ll find strong potential here.
  </p>
  <p>Please let us know your availability, and XXX will take care of scheduling the first round of interviews.</p>
  <p><strong>Candidates:</strong></p>
  <ul>${candidateBlocks}</ul>
  <p>
    Let us know what times work best and we’ll get things moving. Looking forward to your thoughts!
  </p>
  <p>Best,<br>${yourName}</p>
`;
window.__approvalCtx.clientSubject = subject;

// Se repinta en cada apertura, igual que antes: si no, quedaría el cuerpo editado del batch
// anterior.
document.getElementById('approval-message').innerHTML = window.__approvalCtx.clientBody;
document.getElementById('approval-subject').value = subject;
const noteEl = document.getElementById('approval-note');
if (noteEl) noteEl.value = '';
renderApprovalMode();
loadApprovalLinkedin(batchCandidates);

document.getElementById('approvalEmailPopup').classList.remove('hidden');

}
function closeAiPopup() {
  document.getElementById('ai-assistant-popup').classList.add('hidden');
}
function showFriendlyPopup(message) {
  const popup = document.createElement('div');
  popup.textContent = message;
  popup.style.position = 'fixed';
  popup.style.top = '20px';
  popup.style.right = '20px';
  popup.style.backgroundColor = '#ffe4ec';
  popup.style.color = '#b3005f';
  popup.style.padding = '14px 20px';
  popup.style.borderRadius = '20px';
  popup.style.fontWeight = '600';
  popup.style.boxShadow = '0 4px 10px rgba(0,0,0,0.1)';
  popup.style.zIndex = '9999';
  popup.style.transition = 'opacity 0.3s ease';
  popup.style.opacity = '1';
  popup.style.fontFamily = 'Quicksand, sans-serif';

  document.body.appendChild(popup);

  setTimeout(() => {
    popup.style.opacity = '0';
    setTimeout(() => popup.remove(), 300);
  }, 3000);
}
function insertEmoji(emoji) {
  const editor = document.getElementById('job-description-textarea');
  editor.focus();
  document.execCommand('insertText', false, emoji);
}
function getFlagEmoji(country) {
  const flags = {
    "Argentina": "🇦🇷", "Bolivia": "🇧🇴", "Brazil": "🇧🇷", "Chile": "🇨🇱",
    "Colombia": "🇨🇴", "Costa Rica": "🇨🇷", "Cuba": "🇨🇺", "Ecuador": "🇪🇨",
    "El Salvador": "🇸🇻", "Guatemala": "🇬🇹", "Honduras": "🇭🇳", "Mexico": "🇲🇽",
    "United States": "🇺🇸", "Canada": "🇨🇦", "Nicaragua": "🇳🇮", "Panama": "🇵🇦", "Paraguay": "🇵🇾", "Peru": "🇵🇪",
    "Puerto Rico": "🇵🇷", "Dominican Republic": "🇩🇴", "Uruguay": "🇺🇾", "Venezuela": "🇻🇪"
  };
  const base = normalizeCountryKey(country);
  return flags[base] || "";
}
function toggleActiveButton(command, button) {
  document.execCommand(command, false, '');
  button.classList.toggle('active');
}
async function loadAvailableCandidatesForBatch(batchId) {
  try {
    const opportunityId = document.getElementById("opportunity-id-text").getAttribute("data-id");
    if (!opportunityId) {
      console.error("No opportunityId");
      return;
    }

    // Trae candidatos de la oportunidad y, EN PARALELO, los ya asignados a cualquier batch de esta opp
    const [oppCands, assignedSet] = await Promise.all([
      fetch(`${API_BASE}/opportunities/${opportunityId}/candidates`).then(r => r.json()),
      getAssignedCandidateIdsForOpportunity(opportunityId)
    ]);

    // Filtra: "En proceso con Cliente" o "Segunda entrevista" (la columna que le
    // sigue) y NO en ningún batch de esta opp
    const available = (oppCands || []).filter(c =>
      (c.stage === "En proceso con Cliente" || c.stage === "Segunda entrevista") &&
      !assignedSet.has(c.candidate_id)
    );

    // Pinta lista
    const resultsList = document.getElementById("candidateSearchResults");
    resultsList.innerHTML = "";

    if (!available.length) {
      resultsList.innerHTML = "<li>No candidates available</li>";
    } else {
      available.forEach(c => {
        const li = document.createElement("li");
        li.className = "search-result-item";
        li.dataset.candidateId = c.candidate_id;

        li.innerHTML = `
          <div style="font-weight:600;">${c.name || "(no name)"}</div>
          <div style="font-size:12px;color:#666;">📌 Status: ${c.stage || "—"}</div>
        `;

        li.addEventListener("click", async () => {
          const ok = confirm(`Add ${c.name} to this batch?`);
          if (!ok) return;

          const patchRes = await fetch(`${API_BASE}/candidates/${c.candidate_id}/batch`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ batch_id: batchId })
          });

          if (patchRes.ok) {
            showFriendlyPopup(`✅ ${c.name} added to batch`);
            document.getElementById("batchCandidatePopup").classList.add("hidden");
            await reloadBatchCandidates();
          } else {
            alert(`❌ Error adding ${c.name} to batch`);
          }
        });

        resultsList.appendChild(li);
      });
    }

    // 🔎 Buscador con un único listener (evitamos duplicados en reaperturas)
    const searchInput = document.getElementById("candidateSearchInput");
    searchInput.value = "";
    searchInput.oninput = quickDebounce(() => {
      const term = (searchInput.value || "").toLowerCase();
      document.querySelectorAll(".search-result-item").forEach(item => {
        item.style.display = item.textContent.toLowerCase().includes(term) ? "block" : "none";
      });
    }, 120);

    // Muestra la popup
    document.getElementById("batchCandidatePopup").classList.remove("hidden");
  } catch (err) {
    console.error("Error loading available candidates for batch:", err);
  }
}

async function getAssignedCandidateIdsForOpportunity(opportunityId) {
  // Trae todos los batches de la oportunidad y junta los candidates de cada uno
  const rBatches = await fetch(`${API_BASE}/opportunities/${opportunityId}/batches`);
  const batches = await rBatches.json();
  if (!Array.isArray(batches) || !batches.length) return new Set();

  const lists = await Promise.all(
    batches.map(b =>
      fetch(`${API_BASE}/batches/${b.batch_id}/candidates`).then(r => r.json())
    )
  );

  return new Set(lists.flat().map(c => c.candidate_id));
}
