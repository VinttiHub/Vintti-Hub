// Mapa de códigos (si ya lo tienes global, puedes usar ese y borrar este)
const WA_countryToCodeMap = {
  "Argentina": "54","Bolivia": "591","Brazil": "55","Chile": "56","Colombia": "57",
  "Costa Rica": "506","Cuba": "53","Ecuador": "593","El Salvador": "503","Guatemala": "502",
  "Honduras": "504","Mexico": "52","United States": "1","Canada": "1","Nicaragua": "505","Panama": "507","Paraguay": "595",
  "Peru": "51","Puerto Rico": "1","Dominican Republic": "1","Uruguay": "598","Venezuela": "58"
};

const PIPELINE_US_STATES = [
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
const PIPELINE_US_STATE_MAP = PIPELINE_US_STATES.reduce((acc, entry) => {
  acc[entry.code] = entry.name;
  return acc;
}, {});
const PIPELINE_USA_STATE_REGEX = /^USA\s+([A-Z]{2})$/i;
let candidateStateChoices = null;

function normalizeCountryKey(country){
  const value = (country || '').trim();
  if (!value) return '';
  const match = PIPELINE_USA_STATE_REGEX.exec(value);
  if (match) return 'United States';
  if (value.toUpperCase() === 'USA') return 'United States';
  return value;
}

function extractUsStateCode(country){
  const match = PIPELINE_USA_STATE_REGEX.exec(country || '');
  return match ? match[1].toUpperCase() : '';
}

function formatUsCountryValue(stateCode){
  return `USA ${stateCode.toUpperCase()}`;
}

function formatCountryDisplay(country){
  if (!country) return '—';
  const code = extractUsStateCode(country);
  if (code) {
    const name = PIPELINE_US_STATE_MAP[code] || code;
    return `USA · ${name} (${code})`;
  }
  return country;
}

function resetCandidateStateField(){
  const stateSelect = document.getElementById('candidate-us-state');
  if (!stateSelect) return;
  stateSelect.value = '';
  if (candidateStateChoices) {
    candidateStateChoices.removeActiveItems();
    try { candidateStateChoices.setChoiceByValue(''); } catch {}
  }
}

function updateCandidateStateFieldVisibility(countryValue){
  const wrapper = document.getElementById('candidate-us-state-wrapper');
  if (!wrapper) return;
  const shouldShow = normalizeCountryKey(countryValue) === 'United States';
  wrapper.classList.toggle('hidden', !shouldShow);
  if (!shouldShow) resetCandidateStateField();
}

function getSelectedCandidateStateCode(){
  const stateSelect = document.getElementById('candidate-us-state');
  if (!stateSelect) return '';
  return (stateSelect.value || '').toUpperCase();
}

// Limpia y normaliza a E.164 sin "+" (wa.me exige dígitos, sin signos)
function normalizePhoneForWA(rawPhone, country){
  if (!rawPhone) return '';
  let s = String(rawPhone).trim();

  // Quita espacios, paréntesis y guiones
  s = s.replace(/[\s\-\(\)]/g, '');

  // Si viene con "00" o "+", quitarlos
  s = s.replace(/^00/, '');
  s = s.replace(/^\+/, '');

  // Si tras limpiar empieza con código de país (2–3 dígitos) probablemente ya está bien
  // Si NO, y tenemos país, lo preprendemos.
  const cc = WA_countryToCodeMap[normalizeCountryKey(country)] || '';
  if (cc && !s.startsWith(cc)) {
    // Evita doble indicativo si el número ya venía con él
    // (heurística simple: si la longitud sin cc es <= 10–11, prepende)
    const maybeLocal = s.length <= 11;
    if (maybeLocal) s = cc + s;
  }

  // Deja sólo dígitos
  s = s.replace(/\D/g, '');
  return s;
}
// === WhatsApp helpers ===
const PHONE_CACHE = Object.create(null);
const BLACKLIST_CACHE = Object.create(null);
const CANDIDATE_ASSOCIATION_CACHE = Object.create(null);
const onlyDigits = s => String(s||'').replace(/\D/g, '');
const BLACKLIST_TOOLTIP_TEXT = 'Black list';
// También decide quién borra batches / saca candidatos de un batch en Candidates, y
// el backend la replica en utils/batch_permissions.py: si tocás una, tocá la otra.
const PIPELINE_DELETE_WHITELIST = new Set([
  'agostina@vintti.com',
  'agustin@vintti.com',
  'lara@vintti.com'
]);
let blacklistTooltipEl = null;
let blacklistTooltipHideQueued = false;

function getPipelineUserEmail() {
  return (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '')
    .toLowerCase()
    .trim();
}

function canCurrentUserDeletePipelineCandidate() {
  return PIPELINE_DELETE_WHITELIST.has(getPipelineUserEmail());
}

function canDeletePipelineCandidateForStage(stageValue) {
  const normalizedStage = String(stageValue || '').trim();
  return normalizedStage === 'Applicant' || canCurrentUserDeletePipelineCandidate();
}

function ensureBlacklistTooltipElement() {
  if (blacklistTooltipEl) return blacklistTooltipEl;
  const el = document.createElement('div');
  el.className = 'blacklist-tooltip';
  el.textContent = BLACKLIST_TOOLTIP_TEXT;
  Object.assign(el.style, {
    position: 'fixed',
    padding: '6px 10px',
    borderRadius: '6px',
    background: 'rgba(17, 24, 39, 0.92)',
    color: '#fff',
    fontSize: '0.78rem',
    fontWeight: '500',
    pointerEvents: 'none',
    zIndex: 2000,
    transform: 'translate(-50%, -100%)',
    whiteSpace: 'nowrap',
    boxShadow: '0 4px 18px rgba(15, 23, 42, 0.35)',
    display: 'none'
  });
  document.body.appendChild(el);
  blacklistTooltipEl = el;
  return el;
}

function showBlacklistTooltip(target) {
  if (!target) return;
  const tooltip = ensureBlacklistTooltipElement();
  const rect = target.getBoundingClientRect();
  tooltip.textContent = target.dataset.tooltipText || BLACKLIST_TOOLTIP_TEXT;
  tooltip.style.left = `${rect.left + rect.width / 2}px`;
  tooltip.style.top = `${rect.top - 6}px`;
  tooltip.style.display = 'block';
  blacklistTooltipHideQueued = false;
}

function hideBlacklistTooltip() {
  blacklistTooltipHideQueued = false;
  if (blacklistTooltipEl) {
    blacklistTooltipEl.style.display = 'none';
  }
}

window.addEventListener('scroll', hideBlacklistTooltip, { passive: true });
window.addEventListener('resize', hideBlacklistTooltip);

// Intenta muchas keys (pipeline y details pueden diferir)
function pickPhoneFromCandidate(obj){
  if (!obj || typeof obj !== 'object') return '';
  const keys = [
    'phone', 'candidate_phone', 'phone_number', 'mobile', 'cellphone',
    'whatsapp', 'tel', 'telefono'
  ];
  // 1) directas
  for (const k of keys){
    const v = (obj?.[k] ?? '').toString().trim();
    if (v) return v;
  }
  // 2) anidadas típicas
  const nested = [
    obj?.candidate?.phone,
    obj?.contact?.phone,
    obj?.phones?.primary,
    obj?.phones?.main
  ].map(x => (x ?? '').toString().trim()).find(Boolean);
  if (nested) return nested;

  return '';
}

function isTruthyFlag(value) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === 't' || normalized === '1' || normalized === 'yes';
  }
  return Boolean(value);
}

function attachBlacklistTooltip(indicator) {
  if (!indicator || indicator.dataset.tooltipBound === 'true') return;
  indicator.dataset.tooltipText = indicator.dataset.tooltipText || BLACKLIST_TOOLTIP_TEXT;
  indicator.style.cursor = 'help';
  indicator.style.display = 'inline-flex';
  indicator.style.alignItems = 'center';
  indicator.style.justifyContent = 'center';
  indicator.style.lineHeight = '1';
  indicator.tabIndex = 0;
  indicator.setAttribute('role', 'img');
  indicator.setAttribute('aria-label', indicator.dataset.tooltipText);
  const show = () => {
    if (!document.body.contains(indicator)) return;
    showBlacklistTooltip(indicator);
  };
  const hide = () => {
    blacklistTooltipHideQueued = true;
    requestAnimationFrame(() => {
      if (blacklistTooltipHideQueued) hideBlacklistTooltip();
    });
  };
  indicator.addEventListener('mouseover', show);
  indicator.addEventListener('mouseout', hide);
  indicator.addEventListener('focus', show);
  indicator.addEventListener('blur', hide);
  indicator.addEventListener('touchstart', () => {
    show();
    setTimeout(hideBlacklistTooltip, 1200);
  }, { passive: true });
  indicator.dataset.tooltipBound = 'true';
}

function applyBlacklistStyles(card, indicatorSize = '0.95rem') {
  if (!card || card.dataset.blacklistDecorated === 'true') return;
  card.dataset.blacklisted = 'true';
  card.dataset.blacklistDecorated = 'true';
  card.style.backgroundColor = '#ffecec';
  card.style.border = '1px solid #f5b5b5';
  card.style.boxShadow = '0 2px 8px rgba(245, 181, 181, 0.35)';
  const nameNodes = card.querySelectorAll('.candidate-name');
  nameNodes.forEach((el) => {
    if (!el || el.dataset.hasBlacklistIndicator === 'true') return;
    const indicator = document.createElement('span');
    indicator.className = 'blacklist-indicator';
    indicator.textContent = '🚨';
    indicator.title = BLACKLIST_TOOLTIP_TEXT;
    indicator.style.marginLeft = '0.35rem';
    indicator.style.fontSize = indicatorSize;
    indicator.setAttribute('aria-label', 'Blacklisted candidate');
    el.appendChild(document.createTextNode(' '));
    el.appendChild(indicator);
    attachBlacklistTooltip(indicator);
    el.dataset.hasBlacklistIndicator = 'true';
  });
}

function fetchCandidateBlacklistFlag(candidateId) {
  if (!candidateId) return Promise.resolve(false);
  const key = String(candidateId);
  if (Object.prototype.hasOwnProperty.call(BLACKLIST_CACHE, key)) {
    return Promise.resolve(BLACKLIST_CACHE[key]);
  }
  return fetch(`${API_BASE}/candidates/${candidateId}`, { cache: 'no-store' })
    .then((res) => {
      if (!res.ok) throw new Error(`status ${res.status}`);
      return res.json();
    })
    .then((data) => {
      const raw = data?.is_blacklisted ?? data?.blacklist ?? data?.candidate?.blacklist;
      const flag = isTruthyFlag(raw);
      BLACKLIST_CACHE[key] = flag;
      return flag;
    })
    .catch((err) => {
      console.error('Error fetching blacklist status:', err);
      BLACKLIST_CACHE[key] = false;
      return false;
    });
}

function decorateUsingCandidateBlacklist(card, candidate, rawValue) {
  if (!card || !candidate) return;
  if (rawValue !== undefined && rawValue !== null) {
    if (isTruthyFlag(rawValue)) applyBlacklistStyles(card);
    return;
  }
  const candidateId = candidate.candidate_id || candidate.id;
  if (!candidateId) return;
  fetchCandidateBlacklistFlag(candidateId).then((flag) => {
    if (flag) applyBlacklistStyles(card);
  });
}

window.applyBlacklistStyles = applyBlacklistStyles;
window.attachBlacklistTooltip = attachBlacklistTooltip;

const ASSOCIATION_TOOLTIP_TEXT = 'Candidate associated to another opportunity';
let associationTooltipEl = null;
let associationTooltipHideQueued = false;
const candidateAssociationPopupState = {
  onConfirm: null,
  onCancel: null,
  requireConfirmation: false
};

function ensureAssociationTooltipElement() {
  if (associationTooltipEl) return associationTooltipEl;
  const el = document.createElement('div');
  el.className = 'association-tooltip';
  document.body.appendChild(el);
  associationTooltipEl = el;
  return el;
}

function showAssociationTooltip(target) {
  if (!target) return;
  const el = ensureAssociationTooltipElement();
  const rect = target.getBoundingClientRect();
  el.textContent = target.dataset.tooltipText || ASSOCIATION_TOOLTIP_TEXT;
  el.style.left = `${rect.left + rect.width / 2}px`;
  el.style.top = `${rect.top - 6}px`;
  el.style.display = 'block';
  associationTooltipHideQueued = false;
}

function hideAssociationTooltip() {
  associationTooltipHideQueued = false;
  if (associationTooltipEl) {
    associationTooltipEl.style.display = 'none';
  }
}

window.addEventListener('scroll', hideAssociationTooltip, { passive: true });
window.addEventListener('resize', hideAssociationTooltip);

function attachAssociationTooltip(el) {
  if (!el || el.dataset.associationTooltipBound === 'true') return;
  el.dataset.tooltipText = el.dataset.tooltipText || ASSOCIATION_TOOLTIP_TEXT;
  const show = () => {
    if (!document.body.contains(el)) return;
    showAssociationTooltip(el);
  };
  const hide = () => {
    associationTooltipHideQueued = true;
    requestAnimationFrame(() => {
      if (associationTooltipHideQueued) hideAssociationTooltip();
    });
  };
  el.addEventListener('mouseover', show);
  el.addEventListener('mouseout', hide);
  el.addEventListener('focus', show);
  el.addEventListener('blur', hide);
  el.addEventListener('touchstart', () => {
    show();
    setTimeout(hideAssociationTooltip, 1200);
  }, { passive: true });
  el.dataset.associationTooltipBound = 'true';
}

function getCurrentOpportunityIdValue() {
  const el = document.getElementById('opportunity-id-text');
  if (!el) return null;
  const attr = (el.getAttribute('data-id') || '').trim();
  if (attr && attr !== '—') return attr;
  const text = (el.textContent || '').trim();
  if (!text || text === '—') return null;
  return text;
}

function fetchCandidateAssociations(candidateId) {
  if (!candidateId) return Promise.resolve([]);
  const key = String(candidateId);
  if (Object.prototype.hasOwnProperty.call(CANDIDATE_ASSOCIATION_CACHE, key)) {
    return Promise.resolve(CANDIDATE_ASSOCIATION_CACHE[key]);
  }
  return fetch(`${API_BASE}/candidates/${candidateId}/opportunities`, { cache: 'no-store' })
    .then((res) => {
      if (!res.ok) throw new Error(`Association fetch failed ${res.status}`);
      return res.json();
    })
    .then((data) => {
      const list = Array.isArray(data) ? data : [];
      CANDIDATE_ASSOCIATION_CACHE[key] = list;
      return list;
    })
    .catch((err) => {
      console.error('Unable to fetch candidate associations:', err);
      CANDIDATE_ASSOCIATION_CACHE[key] = [];
      return [];
    });
}

function filterAssociationsForOtherOpportunities(list, currentOppId) {
  if (!Array.isArray(list) || !list.length) return [];
  const normalized = currentOppId ? String(currentOppId).trim() : '';
  if (!normalized) {
    const unique = new Set();
    list.forEach((assoc) => {
      if (assoc && assoc.opportunity_id != null) {
        unique.add(String(assoc.opportunity_id));
      }
    });
    if (unique.size <= 1) return [];
    return list.slice();
  }
  return list.filter((assoc) => {
    if (!assoc || assoc.opportunity_id == null) return false;
    return String(assoc.opportunity_id) !== normalized;
  });
}

function prepareCandidateAssociationRows(list) {
  if (!Array.isArray(list)) return [];
  return list.map((row) => {
    const batchNumber = row.batch_number != null ? row.batch_number : row.batch_id;
    return {
      opportunityId: row.opportunity_id,
      accountName: row.account_name || row.client_name || '—',
      roleName: row.opp_position_name || row.opp_model || '—',
      batchLabel: batchNumber != null ? `Batch #${batchNumber}` : '—',
      statusLabel: row.batch_status || '—'
    };
  });
}

function renderCandidateAssociationList(container, rows) {
  if (!container) return;
  container.innerHTML = '';
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = 'No linked opportunities to display.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  table.className = 'association-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  ['Account', 'Opportunity', 'Batch', 'Status'].forEach((label) => {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  rows.forEach((row) => {
    const tr = document.createElement('tr');
    const tdAccount = document.createElement('td');
    tdAccount.textContent = row.accountName || '—';
    const tdRole = document.createElement('td');
    tdRole.textContent = row.roleName || '—';
    const tdBatch = document.createElement('td');
    tdBatch.textContent = row.batchLabel || '—';
    const tdStatus = document.createElement('td');
    tdStatus.textContent = row.statusLabel || '—';
    tr.appendChild(tdAccount);
    tr.appendChild(tdRole);
    tr.appendChild(tdBatch);
    tr.appendChild(tdStatus);
    tbody.appendChild(tr);
  });

  table.appendChild(tbody);
  container.appendChild(table);
}

function openCandidateAssociationPopup({
  candidateName,
  associations,
  message,
  requireConfirmation = false,
  onConfirm,
  onCancel
}) {
  const popup = document.getElementById('candidateAssociationPopup');
  const title = document.getElementById('candidateAssociationTitle');
  const msg = document.getElementById('candidateAssociationMessage');
  const list = document.getElementById('candidateAssociationList');
  const actions = document.getElementById('candidateAssociationActions');
  if (!popup || !list) return false;

  if (title) {
    title.textContent = candidateName
      ? `Linked opportunities for ${candidateName}`
      : 'Candidate associations';
  }
  if (msg) {
    msg.textContent = message || '';
  }
  renderCandidateAssociationList(list, prepareCandidateAssociationRows(associations || []));
  if (actions) {
    actions.classList.toggle('hidden', !requireConfirmation);
  }

  candidateAssociationPopupState.onConfirm = typeof onConfirm === 'function' ? onConfirm : null;
  candidateAssociationPopupState.onCancel = typeof onCancel === 'function' ? onCancel : null;
  candidateAssociationPopupState.requireConfirmation = !!requireConfirmation;

  popup.classList.remove('hidden');
  return true;
}

function closeCandidateAssociationPopup(triggerCancel = true) {
  const popup = document.getElementById('candidateAssociationPopup');
  const msg = document.getElementById('candidateAssociationMessage');
  const list = document.getElementById('candidateAssociationList');
  if (popup) popup.classList.add('hidden');
  if (msg) msg.textContent = '';
  if (list) list.innerHTML = '';

  if (triggerCancel && typeof candidateAssociationPopupState.onCancel === 'function') {
    try {
      candidateAssociationPopupState.onCancel();
    } catch (err) {
      console.error('Association popup cancel handler error:', err);
    }
  }

  candidateAssociationPopupState.onConfirm = null;
  candidateAssociationPopupState.onCancel = null;
  candidateAssociationPopupState.requireConfirmation = false;
}

function confirmCandidateAssociationPopup() {
  const handler = candidateAssociationPopupState.onConfirm;
  closeCandidateAssociationPopup(false);
  if (typeof handler === 'function') {
    try {
      handler();
    } catch (err) {
      console.error('Association popup confirm handler error:', err);
    }
  }
}

function wireCandidateAssociationPopup() {
  const popup = document.getElementById('candidateAssociationPopup');
  if (!popup || popup.dataset.wired === 'true') return;
  popup.dataset.wired = 'true';
  const closeBtn = document.getElementById('closeCandidateAssociationPopup');
  const cancelBtn = document.getElementById('candidateAssociationCancelBtn');
  const confirmBtn = document.getElementById('candidateAssociationConfirmBtn');

  const cancelHandler = () => closeCandidateAssociationPopup(true);

  closeBtn?.addEventListener('click', cancelHandler);
  cancelBtn?.addEventListener('click', cancelHandler);
  confirmBtn?.addEventListener('click', () => {
    confirmCandidateAssociationPopup();
  });
  popup.addEventListener('click', (evt) => {
    if (evt.target === popup) {
      cancelHandler();
    }
  });
}

// === Second Interview: popup de referencias pendientes ===
// `reminder` es `references_reminder` de PATCH .../stage: null si no entró recién a la
// columna. Si falló el mail (send_failed / error) las referencias igual faltan.
function referencesStillNeeded(reminder) {
  return !!reminder && !['references_filled', 'left_stage', 'not_found'].includes(reminder.reason);
}

let referencesNeededCandidateId = null;

function openReferencesNeededPopup(candidateId, candidateName) {
  const popup = document.getElementById('referencesNeededPopup');
  if (!popup) return;
  referencesNeededCandidateId = candidateId;
  document.getElementById('referencesNeededName').textContent = candidateName.trim() || 'the candidate';
  popup.classList.remove('hidden');
  document.getElementById('referencesNeededOpenBtn')?.focus();
}

function wireReferencesNeededPopup() {
  const popup = document.getElementById('referencesNeededPopup');
  if (!popup) return;
  const close = () => popup.classList.add('hidden');
  document.getElementById('closeReferencesNeededPopup')?.addEventListener('click', close);
  document.getElementById('referencesNeededLaterBtn')?.addEventListener('click', close);
  document.getElementById('referencesNeededOpenBtn')?.addEventListener('click', () => {
    window.open(`candidate-details.html?id=${encodeURIComponent(referencesNeededCandidateId)}`, '_blank', 'noopener');
    close();
  });
  popup.addEventListener('click', (evt) => { if (evt.target === popup) close(); });
  document.addEventListener('keydown', (evt) => { if (evt.key === 'Escape') close(); });
}
document.addEventListener('DOMContentLoaded', wireReferencesNeededPopup);

function showCandidateAssociationDetails(candidateId, candidateName, preloadedAssociations = null) {
  const currentOppId = getCurrentOpportunityIdValue();
  const dataPromise = preloadedAssociations
    ? Promise.resolve(preloadedAssociations)
    : fetchCandidateAssociations(candidateId);
  dataPromise.then((raw) => {
    const relevant = filterAssociationsForOtherOpportunities(raw || [], currentOppId);
    if (!relevant.length) return;
    openCandidateAssociationPopup({
      candidateName,
      associations: relevant,
      message: `${candidateName || 'This candidate'} is also linked to the opportunities below.`,
      requireConfirmation: false
    });
  });
}

function ensureCandidateAssociationAllowed(candidateId, candidateName, currentOppId) {
  return fetchCandidateAssociations(candidateId)
    .then((rows) => {
      const conflicts = filterAssociationsForOtherOpportunities(rows, currentOppId);
      if (!conflicts.length) return true;
      return new Promise((resolve) => {
        const opened = openCandidateAssociationPopup({
          candidateName,
          associations: conflicts,
          message: 'Heads up! This candidate is already associated to another opportunity. Are you sure you want to add them?',
          requireConfirmation: true,
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false)
        });
        if (!opened) {
          const fallback = window.confirm('This candidate is already associated to another opportunity. Do you still want to add them?');
          resolve(Boolean(fallback));
        }
      });
    })
    .catch((err) => {
      console.error('Unable to validate candidate associations:', err);
      return true;
    });
}

function decorateCandidateAssociations(card, candidate, options = {}) {
  if (!card || !candidate) return;
  if (card.dataset.associationDecorated === 'true' || card.dataset.associationDecorating === 'true') return;
  const candidateId = candidate.candidate_id || candidate.id;
  if (!candidateId) return;
  card.dataset.associationDecorating = 'true';
  const candidateName = candidate.name || candidate.full_name || candidate.label || 'Candidate';
  fetchCandidateAssociations(candidateId)
    .then((rows) => {
      const currentOppId = getCurrentOpportunityIdValue();
      const relevant = filterAssociationsForOtherOpportunities(rows, currentOppId);
      if (!relevant.length) return;
      insertAssociationIndicator(card, candidateId, candidateName, relevant, options);
    })
    .finally(() => {
      card.dataset.associationDecorating = 'false';
    });
}

function insertAssociationIndicator(card, candidateId, candidateName, associations, options = {}) {
  if (!card || card.querySelector('.association-indicator')) return;
  const indicator = document.createElement('span');
  indicator.className = 'association-indicator';
  indicator.textContent = options.emoji || '🤝';
  indicator.style.fontSize = options.indicatorSize || '16px';
  indicator.dataset.tooltipText = ASSOCIATION_TOOLTIP_TEXT;
  indicator.dataset.candidateId = candidateId;
  indicator.__associations = Array.isArray(associations) ? associations.slice() : [];
  indicator.addEventListener('click', (evt) => {
    evt.stopPropagation();
    const cached = indicator.__associations ? indicator.__associations.slice() : null;
    showCandidateAssociationDetails(candidateId, candidateName, cached);
  });
  attachAssociationTooltip(indicator);

  const waIcon = card.querySelector('.wa-icon');
  if (waIcon && waIcon.parentElement) {
    waIcon.insertAdjacentElement('afterend', indicator);
  } else if (options.fallbackTargetSelector) {
    const fallback = card.querySelector(options.fallbackTargetSelector);
    if (fallback) {
      fallback.appendChild(indicator);
    } else {
      (card.querySelector('.candidate-card-header') || card).appendChild(indicator);
    }
  } else {
    (card.querySelector('.candidate-card-header') || card).appendChild(indicator);
  }
  card.dataset.associationDecorated = 'true';
}
window.decorateCandidateAssociations = decorateCandidateAssociations;

// Trae y cachea el teléfono si no vino en el pipeline
async function resolvePhone(candidate){
  const id = candidate?.candidate_id || candidate?.id;
  if (!id) return '';

  // a) ¿vino inline?
  const inline = pickPhoneFromCandidate(candidate);
  if (inline){
    PHONE_CACHE[id] = inline;
    return inline;
  }

  // b) caché
  if (PHONE_CACHE[id]) return PHONE_CACHE[id];

  // c) fallback a /candidates/:id
  try{
    const r = await fetch(`${API_BASE}/candidates/${id}`, { cache: 'no-store' });
    if (!r.ok) throw 0;
    const full = await r.json();
    const phone = pickPhoneFromCandidate(full);
    if (phone) PHONE_CACHE[id] = phone;
    return phone || '';
  }catch{ return ''; }
}

// Avatar con iniciales de las tarjetas del Pipeline, mismo criterio que Hirex
// (hirex-detail.js: avatarColor): el color sale de un hash del nombre, así que la
// misma persona tiene siempre el mismo color.
const PIPELINE_AVATAR_COLORS = ["#0028ff", "#6c38ff", "#4ba9ff", "#ff1fdb", "#d99a1c", "#12a150", "#e0115f"];
function pipelineAvatarColor(name) {
  const s = String(name || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return PIPELINE_AVATAR_COLORS[Math.abs(h) % PIPELINE_AVATAR_COLORS.length];
}
function pipelineInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  const txt = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] || '?').slice(0, 2);
  return txt.toUpperCase().replace(/[&<>"']/g, '');
}

document.addEventListener("DOMContentLoaded", () => {
    const containers = document.querySelectorAll(".card-container");
    const stageMap = {
      'contacted': 'Contactado',
      'no-advance': 'No avanza primera',
      'first-interview': 'Primera entrevista',
      'client-process': 'En proceso con Cliente',
      // Al entrar acá el backend manda el mail de referencias a Agostina + la
      // recruiter, y lo repite cada 24 h hasta que marquen "References filled".
      'second-interview': 'Segunda entrevista',
      'applicant': 'Applicant'  
    };
    const stageOrder = ['applicant', 'contacted', 'first-interview', 'no-advance', 'client-process', 'second-interview'];
    const stageIndexLookup = stageOrder.reduce((acc, key, idx) => {
      acc[key] = idx;
      return acc;
    }, {});
    const PIPELINE_BACKTRACK_WHITELIST = new Set([
      'bahia@vintti.com',
      'agostina@vintti.com',
      'lara@vintti.com',
      'agustin@vintti.com',
      'mia@vintti.com',
      'jazmin@vintti.com'
    ].map(email => email.toLowerCase()));
    const pipelineUserEmail = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '').toLowerCase().trim();
    const canMoveCandidateBackward = PIPELINE_BACKTRACK_WHITELIST.has(pipelineUserEmail);
    const pipelineRestrictionToast = document.getElementById('pipelineRestrictionToast');
    let pipelineRestrictionToastTimer = null;
    pipelineRestrictionToast?.setAttribute('aria-hidden', 'true');

    function hidePipelineRestrictionMessage() {
      if (!pipelineRestrictionToast) return;
      pipelineRestrictionToast.classList.remove('show');
      pipelineRestrictionToast.setAttribute('aria-hidden', 'true');
    }

    function showPipelineRestrictionMessage() {
      if (!pipelineRestrictionToast) {
        alert("Heads up! You can only move candidates forward in this pipeline.");
        return;
      }
      pipelineRestrictionToast.classList.add('show');
      pipelineRestrictionToast.setAttribute('aria-hidden', 'false');
      clearTimeout(pipelineRestrictionToastTimer);
      pipelineRestrictionToastTimer = setTimeout(() => {
        hidePipelineRestrictionMessage();
      }, 4200);
    }
    pipelineRestrictionToast?.addEventListener('click', hidePipelineRestrictionMessage);

    let draggedCard = null;
    setupPipelineCandidateSearch();
    const candidateCountrySelect = document.getElementById('candidate-country');
    const candidateStateSelect = document.getElementById('candidate-us-state');
    if (candidateStateSelect) {
      const options = ['<option value=\"\">Select state…</option>']
        .concat(PIPELINE_US_STATES.map(s => `<option value=\"${s.code}\">${s.name} (${s.code})</option>`));
      candidateStateSelect.innerHTML = options.join('');
      candidateStateChoices = new Choices('#candidate-us-state', {
        searchEnabled: true,
        itemSelectText: '',
        shouldSort: false,
      });
    }
    updateCandidateStateFieldVisibility(candidateCountrySelect ? candidateCountrySelect.value : '');
 
    // Activar drag para tarjetas iniciales
    document.querySelectorAll(".candidate-card").forEach(enableDrag);
  
    // Permitir soltar en columnas
    containers.forEach(container => {
      container.addEventListener("dragover", e => {
        e.preventDefault();
        container.parentElement.classList.add('drag-over'); // añade clase visual a .column
      });

      // Sólo se saca el resaltado si el puntero salió de la columna de verdad: al
      // pasar por encima de una tarjeta hija también dispara dragleave y parpadeaba.
      container.addEventListener("dragleave", (e) => {
        const column = container.parentElement;
        if (!column.contains(e.relatedTarget)) column.classList.remove('drag-over');
      });
      container.addEventListener("drop", (e) => {
        e.preventDefault();
        container.parentElement.classList.remove('drag-over');
        console.log('📥 Drop event triggered');

        // Recuperar candidateId desde dataTransfer
        const candidateId = e.dataTransfer.getData("text/plain");
        console.log('📥 CandidateID from dataTransfer:', candidateId);

        if (candidateId) {
          // Buscar la tarjeta en el DOM
          const draggedCardElement = document.querySelector(`.candidate-card[data-candidate-id='${candidateId}']`);
          if (draggedCardElement) {
            console.log('📥 Found draggedCardElement:', draggedCardElement);

            const currentColumn = draggedCardElement.closest('.card-container');
            const currentColumnId = currentColumn?.id || '';
            const targetColumnId = container.id || container.getAttribute('id');
            const currentIndex = stageIndexLookup[currentColumnId];
            const nextIndex = stageIndexLookup[targetColumnId];
            const isMovingBackward = typeof currentIndex === 'number' &&
                                     typeof nextIndex === 'number' &&
                                     nextIndex < currentIndex;

            if (isMovingBackward && !canMoveCandidateBackward) {
              console.info('⛔ Backward move blocked for', pipelineUserEmail || 'unknown user');
              showPipelineRestrictionMessage();
              container.parentElement.classList.remove('drag-over');
              return;
            }

            container.appendChild(draggedCardElement);

            const newStage = container.parentElement.getAttribute('data-status');
            const mappedStage = stageMap[newStage] || null;
            const opportunityId = document.getElementById("opportunity-id-text").getAttribute("data-id");

            console.log(`➡️ Updating candidate ${candidateId} to stage ${mappedStage}`);
            console.log("📤 PATCH stage_pipeline")
            console.log("🔹 candidateId:", candidateId)
            console.log("🔹 opportunityId:", opportunityId)
            console.log("🔹 newStage:", mappedStage)

            fetch(`${API_BASE}/opportunities/${opportunityId}/candidates/${candidateId}/stage`, {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ stage_pipeline: mappedStage })
            })

            .then(async response => {
              if (!response.ok) {
                throw new Error('Error updating candidate stage');
              }
              console.log('✅ Candidate stage updated successfully');
              const result = await response.json().catch(() => null);
              if (mappedStage === 'Segunda entrevista' && referencesStillNeeded(result?.references_reminder)) {
                const name = draggedCardElement.querySelector('.candidate-name')?.textContent || '';
                openReferencesNeededPopup(candidateId, name);
              }
              setTimeout(() => {
                loadPipelineCandidates();
              }, 200);
            })
            .catch(error => {
              console.error('Error updating candidate stage:', error);
            });
          } else {
            console.warn('⚠️ No draggedCardElement found!');
          }
        }
      });

    });

document.getElementById("closePopup").addEventListener("click", () => {
  document.getElementById("candidatePopup").classList.add("hidden");
  loadPipelineCandidates();

  ["candidate-name", "candidate-email", "candidate-phone", "candidate-linkedin", "candidate-country"]
    .forEach(id => document.getElementById(id).value = '');
  resetCandidateStateField();
  updateCandidateStateFieldVisibility('');
});


// Legacy pipeline creation flow: this handler builds the payload posted to
// POST /opportunities/<opportunity_id>/candidates, which creates the candidate
// and immediately links it to the opportunity.
document.getElementById("popupcreateCandidateBtn").addEventListener("click", async () => {
  const opportunityId = document.getElementById('opportunity-id-text').getAttribute('data-id');
  const name = document.getElementById("candidate-name").value;
  const email = document.getElementById("candidate-email").value;
  const phoneCode = document.getElementById("phone-country-code").value;
  const rawPhone = document.getElementById("candidate-phone").value.replace(/\s+/g, '');
  const phone = phoneCode + rawPhone;
  const linkedin = document.getElementById("candidate-linkedin").value;
  const selectedCountry = document.getElementById("candidate-country").value;
  let country = selectedCountry;
  if (normalizeCountryKey(selectedCountry) === 'United States') {
    const stateCode = getSelectedCandidateStateCode();
    if (!stateCode) {
      alert('Please choose a state for United States candidates.');
      return;
    }
    country = formatUsCountryValue(stateCode);
  }
  const stage = "Contactado";
  const contacted_apriora = !!document.getElementById("candidate-contact-apriora")?.checked;
  const contacted_whatsapp = !!document.getElementById("candidate-contact-whatsapp")?.checked;

  if (!opportunityId || opportunityId === '—') {
    alert('Opportunity ID not found');
    return;
  }

  const payload = {
    name,
    email,
    phone,
    linkedin,
    country,
    stage,
    contacted_apriora,
    contacted_whatsapp,
    created_by: localStorage.getItem('user_email') // ✅ esto lo agrega
  };

  try {
    console.log("Payload:", payload);
    const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/candidates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (res.status === 409) {
      // Ya existe un candidato con ese email / teléfono / LinkedIn: ofrecer vincularlo.
      const body = await res.json().catch(() => ({}));
      const other = body?.candidate || {};
      const fields = (body?.conflict_fields || [])
        .map(f => ({ email: 'email', phone: 'phone', linkedin: 'LinkedIn' }[f] || f))
        .join(' / ') || 'data';
      if (!other.candidate_id) throw new Error(body?.error || 'Duplicate candidate');
      const ok = confirm(
        `⚠️ ${other.name || 'A candidate'} (#${other.candidate_id}) already exists with the same ${fields}.\n\n` +
        `Add the existing candidate to this opportunity instead?`
      );
      if (!ok) return;
      const linkRes = await fetch(`${API_BASE}/opportunities/${opportunityId}/candidates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidate_id: other.candidate_id, stage })
      });
      if (!linkRes.ok) {
        const linkBody = await linkRes.json().catch(() => ({}));
        alert(linkBody?.error || 'Failed to add the existing candidate');
        return;
      }
    } else if (!res.ok) {
      throw new Error('Failed to create candidate');
    }

    document.getElementById("candidatePopup").classList.add("hidden");

    // Limpiar campos
    ["candidate-name", "candidate-email", "candidate-phone", "candidate-linkedin", "candidate-country"]
      .forEach(id => document.getElementById(id).value = '');
    ["candidate-contact-apriora", "candidate-contact-whatsapp"]
      .forEach(id => { const el = document.getElementById(id); if (el) el.checked = false; });

    loadPipelineCandidates();
  } catch (err) {
    console.error("Error creating candidate:", err);
    alert("Failed to create candidate");
  }
});
const goBackButton = document.getElementById('goBackButton');
const previousPage = localStorage.getItem('previousPage');

if (previousPage && goBackButton) {
  goBackButton.style.display = 'block';
  goBackButton.addEventListener('click', () => {
    window.location.href = previousPage;
    localStorage.removeItem('previousPage');
  });
}
new Choices('#candidate-country', {
  searchEnabled: true,
  itemSelectText: '',
  shouldSort: false,
});
const countryToCodeMap = {
  "Argentina": "54",
  "Bolivia": "591",
  "Brazil": "55",
  "Chile": "56",
  "Colombia": "57",
  "Costa Rica": "506",
  "Cuba": "53",
  "Ecuador": "593",
  "El Salvador": "503",
  "Guatemala": "502",
  "Honduras": "504",
  "Mexico": "52",
  "United States": "1",
  "Canada": "1",
  "Nicaragua": "505",
  "Panama": "507",
  "Paraguay": "595",
  "Peru": "51",
  "Puerto Rico": "1",
  "Dominican Republic": "1",
  "Uruguay": "598",
  "Venezuela": "58"
};

document.getElementById('candidate-country').addEventListener('change', (e) => {
  const selectedCountry = e.target.value;
  updateCandidateStateFieldVisibility(selectedCountry);
  const code = countryToCodeMap[normalizeCountryKey(selectedCountry)];
  if (code) {
    document.getElementById('phone-country-code').value = code;
  }
});

  // 🔢 Prefill + guardado del input "Number of interviewed candidates"
  const interviewedInput = document.getElementById('interviewed-count-input');
  if (interviewedInput) {
    // Prefill desde la BD
    (async () => {
      try {
        const el = document.getElementById('opportunity-id-text');
        const oppId = (el?.getAttribute('data-id') || el?.textContent || '').trim();
        console.log('🧩 Prefill entrevistados · oppId =', oppId);

        if (!oppId || oppId === '—') {
          console.warn('⚠️ No oppId para prefill de entrevistados');
          return;
        }

        const res = await fetch(`${API_BASE}/opportunities/${oppId}`, {
          cache: 'no-store'
        });
        if (!res.ok) {
          console.warn('⚠️ GET /opportunities/:id no OK para prefill entrevistados', res.status);
          return;
        }

        const data = await res.json();
        console.log('📦 Datos oportunidad para prefill entrevistados:', data);

        // intenta leer el campo exactamente como viene del backend
        const v = data.cantidad_entrevistados ?? data.candidates_interviewed ?? null;
        console.log('🎯 cantidad_entrevistados leído del API =', v, 'typeof =', typeof v);

        if (v === null || v === undefined) {
          // no hay valor en DB -> deja vacío
          interviewedInput.value = '';
        } else {
          interviewedInput.value = String(v);
        }

        console.log('✅ Valor final en interviewed-count-input =', interviewedInput.value);
      } catch (err) {
        console.warn('⚠️ Could not prefill interviewed count', err);
      }
    })();

    // Guardar en la BD al cambiar
    interviewedInput.addEventListener('blur', async (e) => {
      if (typeof updateOpportunityField !== 'function') {
        console.warn('⚠️ updateOpportunityField no está definido en este scope');
        return;
      }

      let raw = (e.target.value || '').trim();

      if (raw === '') {
        // Borrado → guardamos null
        await updateOpportunityField('cantidad_entrevistados', null);
        return;
      }

      let n = parseInt(raw, 10);
      if (!Number.isFinite(n) || n < 0) {
        n = 0;
      }

      // Normalizar lo que ve el usuario
      e.target.value = String(n);

      // 💾 Guardar en DB (tabla opportunity.cantidad_entrevistados)
      await updateOpportunityField('cantidad_entrevistados', n);
    });

    // 🤖 Integración Alex AI: traer el nº de candidatos entrevistados desde Alex.
    // El enlace se hace por el opportunity_id incrustado en el nombre de la job
    // en Alex; el backend resuelve el match y devuelve el conteo.
    const alexBtn = document.getElementById('alex-fetch-interviewed-btn');
    const alexStatusEl = document.getElementById('interviewed-count-status');

    const getOppIdForAlex = () => {
      const el = document.getElementById('opportunity-id-text');
      return (el?.getAttribute('data-id') || el?.textContent || '').trim();
    };

    async function fetchAlexInterviewedCount() {
      const oppId = getOppIdForAlex();
      if (!oppId || oppId === '—') return null;
      try {
        const res = await fetch(
          `${API_BASE}/opportunities/${encodeURIComponent(oppId)}/alex/interviewed_count`,
          { cache: 'no-store' }
        );
        // 502 = Alex falló pero el body trae matched:false; lo aceptamos igual.
        if (!res.ok && res.status !== 502) return null;
        return await res.json();
      } catch (err) {
        console.warn('⚠️ Fallo consultando Apriora interviewed count', err);
        return null;
      }
    }

    // force=true (botón): siempre pisa el valor. force=false (auto): solo si vacío.
    async function applyAlexInterviewedCount({ force }) {
      if (!force && (interviewedInput.value || '').trim() !== '') return;
      if (alexStatusEl) alexStatusEl.textContent = 'Consultando Apriora…';

      const data = await fetchAlexInterviewedCount();
      if (!data) { if (alexStatusEl) alexStatusEl.textContent = ''; return; }
      if (data.configured === false) {
        if (alexStatusEl) alexStatusEl.textContent = 'Apriora no configurado';
        return;
      }
      if (!data.matched) {
        if (alexStatusEl) alexStatusEl.textContent = 'Sin match en Apriora';
        return;
      }

      const n = parseInt(data.interviewed_count, 10) || 0;
      interviewedInput.value = String(n);
      // Mantener sincronizado el cache que usan otros prefills de la página.
      if (window.currentOpportunityData) {
        window.currentOpportunityData.cantidad_entrevistados = n;
      }
      if (typeof updateOpportunityField === 'function') {
        await updateOpportunityField('cantidad_entrevistados', n);
      }
      if (alexStatusEl) alexStatusEl.textContent = `Traído de Apriora: ${n}`;
    }

    // El prefill del valor guardado en la BD lo hace opportunity-detail.js tras
    // cargar los datos de la opp. Aquí solo el botón "🔄 Traer de Alex" fuerza la
    // actualización desde Alex (pisa el valor con el conteo actual).
    if (alexBtn) {
      alexBtn.addEventListener('click', () => applyAlexInterviewedCount({ force: true }));
    }
  }

  // 🎥 Botón "Crear entrevista en Apriora": crea la job en Apriora desde la JD.
  const alexCreateBtn = document.getElementById('alexCreateJobBtn');
  if (alexCreateBtn) {
    const createStatusEl = document.getElementById('alexCreateJobStatus');
    const getCreateOppId = () => {
      const el = document.getElementById('opportunity-id-text');
      return (el?.getAttribute('data-id') || el?.textContent || '').trim();
    };
    const markCreated = (text) => {
      if (createStatusEl) createStatusEl.textContent = text;
      alexCreateBtn.disabled = true;   // ya existe: no re-crear
    };

    // Cuando el notifier global detecta que la entrevista quedó lista en Apriora
    // (polling en apriora-notifier.js), avisa con este evento. Si es la opp de esta
    // página, reflejamos "✅ Ya creada" en vivo, sin que haga falta refrescar.
    window.addEventListener('apriora:ready', (e) => {
      const readyId = String(e.detail?.oppId || '');
      if (readyId && readyId === String(getCreateOppId())) {
        markCreated('✅ Ya creada en Apriora');
      }
    });

    // Al cargar: si ya existe la entrevista en Apriora, reflejarlo (para que tras
    // un refresh se vea el estado en vez de quedar en blanco). Espera a que el
    // opportunity_id esté disponible (se llena async al cargar la opp).
    (function checkAlreadyCreated(tries) {
      const oppId = getCreateOppId();
      if (!oppId || oppId === '—') {
        if (tries > 0) setTimeout(() => checkAlreadyCreated(tries - 1), 500);
        return;
      }
      fetch(`${API_BASE}/opportunities/${encodeURIComponent(oppId)}/alex/interviewed_count`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d && d.matched) markCreated('✅ Ya creada en Apriora'); })
        .catch(() => {});
    })(20);

    alexCreateBtn.addEventListener('click', () => {
      const oppId = getCreateOppId();
      if (!oppId || oppId === '—') return;
      const oppName = (document.getElementById('details-opportunity-name')?.value || '').trim();
      const initials = accountInitials(document.getElementById('details-account-name')?.value || '');
      const title = (oppName && initials) ? `${oppName} | ${initials}` : (oppName || initials);
      openAprioraCreateModal({ oppId, title, button: alexCreateBtn, statusEl: createStatusEl, markCreated });
    });
  }

  // ✅ ¿Apriora hizo las 6 preguntas obligatorias de screening?
  // Hace falta porque las puede dropear al generar el guion: la opp 792 quedó sin
  // la de la computadora propia y las 10 entrevistas salieron así. No se puede
  // editar una position ya creada, sólo borrarla y rehacerla, o sea que conviene
  // verlo apenas termina el primer candidato.
  const qcheckEl = document.getElementById('apriora-question-check');
  if (qcheckEl) {
    const QCHECK_LABELS = {
      salary_expectation_usd: 'expectativa salarial en USD',
      vacations_planned: 'vacaciones planeadas',
      refs_and_resignation_ok: 'referencias y carta de renuncia',
      other_processes: 'otros procesos',
      own_computer: 'computadora propia',
      us_citizen: 'ciudadanía de EE.UU.',
      two_jobs: 'dos trabajos / negocio aparte',
    };

    const renderQuestionCheck = (d) => {
      // Sin entrevistas completadas no hay nada que mirar: `questionSummary` sólo
      // existe cuando el candidato termina.
      if (!d || d.configured === false || !d.matched || !d.reports) return;

      const missing = d.missing || [];
      qcheckEl.hidden = false;
      qcheckEl.classList.toggle('is-ok', missing.length === 0);
      qcheckEl.classList.toggle('is-missing', missing.length > 0);

      if (!missing.length) {
        qcheckEl.innerHTML =
          `<span aria-hidden="true">✅</span><span>Apriora hizo las <b>${d.total}</b> preguntas ` +
          `obligatorias de screening <span class="apriora-qcheck-hint">Verificado sobre ` +
          `${d.reports} entrevista${d.reports === 1 ? '' : 's'} completada${d.reports === 1 ? '' : 's'}.</span></span>`;
        return;
      }

      const faltan = missing.map(k => QCHECK_LABELS[k] || k).join(', ');
      qcheckEl.innerHTML =
        `<span aria-hidden="true">⚠️</span><span>Apriora hizo <b>${d.asked} de ${d.total}</b> ` +
        `preguntas obligatorias. Falta: <b>${faltan}</b>.` +
        `<span class="apriora-qcheck-hint">Quedó así al generarse la entrevista y no se puede ` +
        `editar: para corregirlo hay que borrar la position en Apriora y volver a crearla desde ` +
        `el botón "Create Job in Apriora".</span></span>`;
    };

    (function loadQuestionCheck(tries) {
      const el = document.getElementById('opportunity-id-text');
      const oppId = (el?.getAttribute('data-id') || el?.textContent || '').trim();
      if (!oppId || oppId === '—') {
        if (tries > 0) setTimeout(() => loadQuestionCheck(tries - 1), 500);
        return;
      }
      fetch(`${API_BASE}/opportunities/${encodeURIComponent(oppId)}/alex/question_check`, { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(renderQuestionCheck)
        .catch(() => {});
    })(20);
  }

}); //  cierre del DOMContentLoaded

// Iniciales del nombre de la account ('Elevate Clinics' -> 'EC'). Igual que el
// backend (utils/alex.py::account_initials), para previsualizar el título en el confirm.
function accountInitials(name) {
  const skip = new Set(['inc', 'llc', 'ltd', 'corp', 'co', 'sa', 'srl', 'sas', 'sl', 'plc', 'the']);
  const words = String(name || '').match(/[A-Za-z0-9]+/g) || [];
  let letters = words.filter(w => !skip.has(w.toLowerCase())).map(w => w[0]);
  if (!letters.length) letters = words.map(w => w[0]);
  return letters.join('').toUpperCase();
}

// Modal para crear la entrevista en Apriora: confirma el título, dispara la
// creación (fire-and-forget) y muestra que se está generando en segundo plano.
function openAprioraCreateModal({ oppId, title, button, statusEl, markCreated }) {
  const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const overlay = document.createElement('div');
  overlay.style.cssText =
    'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:2147483000;' +
    'display:flex;align-items:center;justify-content:center;padding:16px;';
  const box = document.createElement('div');
  box.style.cssText =
    'background:#fff;border-radius:16px;max-width:460px;width:100%;padding:22px 24px;' +
    'box-shadow:0 24px 60px rgba(0,0,0,.28);' +
    'font:400 14px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1b1b1b;';
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const btnBase = 'padding:9px 16px;border-radius:10px;font-weight:600;font-size:13px;cursor:pointer;border:1px solid transparent;';
  const btnGhost = btnBase + 'background:#f1f5f9;color:#334155;';
  const btnViolet = btnBase + 'background:#6c38ff;color:#fff;';

  box.innerHTML =
    '<h3 style="margin:0 0 12px;font-size:18px;">Crear entrevista en Apriora</h3>' +
    '<p style="margin:0 0 4px;color:#475569;">Se creará con el título:</p>' +
    `<p style="margin:0 0 14px;font-weight:700;color:#6c38ff;">"${esc(title || '(opportunity sin nombre)')}"</p>` +
    '<p style="margin:0 0 10px;color:#475569;">⏳ Apriora tarda <b>~1-2 min</b> en generarla. Se crea en <b>segundo plano</b>: puedes cerrar este aviso y seguir trabajando — te avisaremos cuando esté lista, estés en la página que estés del Hub.</p>' +
    '<div style="margin:0 0 12px;padding:10px 12px;background:#f5f3ff;border:1px solid #ddd6fe;border-radius:10px;color:#5b21b6;font-size:12.5px;">' +
    '📌 <b>Importante:</b> al darle Crear, <b>no cierres esta pestaña por unos segundos</b> (mientras se envía). Después puedes cerrarla, cambiar de página o hacer otras cosas — la creación sigue sola.' +
    '</div>' +
    '<p style="margin:0 0 18px;color:#b45309;font-size:12.5px;">⚠️ El título no se puede cambiar después ni recrear la entrevista. Verifica que esté correcto.</p>' +
    '<div style="display:flex;gap:10px;justify-content:flex-end;">' +
    `<button data-act="cancel" style="${btnGhost}">Cancelar</button>` +
    `<button data-act="create" style="${btnViolet}">Crear entrevista</button>` +
    '</div>';

  box.querySelector('[data-act="cancel"]').addEventListener('click', close);

  box.querySelector('[data-act="create"]').addEventListener('click', () => {
    close();  // cerrar el popup de inmediato (feedback instantáneo)

    const N = window.AprioraNotifier;
    const AMBER = 'linear-gradient(180deg,#f59e0b,#d97706)';

    // Pedir permiso de notificación (sin bloquear el flujo).
    try {
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    } catch (e) {}

    // Registrar pendiente + feedback inmediato + estado en la página.
    if (N) {
      N.addPending(oppId, title);
      N.toast('⏳ Creándose en Apriora… te avisaremos cuando esté lista', {
        icon: '⏳', accent: 'linear-gradient(180deg,#8b5cf6,#6c38ff)', sound: false, duration: 8000
      });
    }
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '⏳ Creándose en Apriora… te avisaremos cuando esté lista';

    // Disparar la creación en segundo plano. keepalive:true => la petición sobrevive
    // aunque el usuario cambie de página o cierre la pestaña justo después de dar clic.
    fetch(`${API_BASE}/opportunities/${encodeURIComponent(oppId)}/alex/create_position`, {
      method: 'POST',
      keepalive: true,
    })
      .then(async (res) => {
        if (res.status === 202 || res.ok) return;  // en curso, todo bien
        const d = await res.json().catch(() => ({}));
        // Error real: revertir el estado "creándose".
        if (N) N.removePending(oppId);
        const is409 = res.status === 409;
        if (button) button.disabled = is409;      // 409 = ya existe → dejar deshabilitado
        if (statusEl) statusEl.textContent = is409 ? '✅ Ya creada en Apriora' : '';
        if (N) N.toast(
          (is409 ? '' : '⚠️ ') + (d.error || 'No se pudo iniciar la creación.'),
          { icon: is409 ? '✓' : '⚠️', accent: is409 ? undefined : AMBER, sound: false }
        );
      })
      .catch((err) => {
        console.warn('⚠️ Error iniciando creación en Apriora', err);
        if (N) N.removePending(oppId);
        if (button) button.disabled = false;
        if (statusEl) statusEl.textContent = '';
        if (N) N.toast('⚠️ Error de red al iniciar la creación.', { icon: '⚠️', accent: AMBER, sound: false });
      });
  });
}

// Guarda el estado del toggle sin mandar mail. Si el PATCH falla, el switch
// vuelve a donde estaba: antes se quedaba prendido con la base sin cambiar.
async function persistSignOff(checkbox, opportunityId, candidateId, signOffValue) {
  try {
    const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/candidates/${candidateId}/signoff`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sign_off: signOffValue }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    console.log(`\u{1F4DD} Sign off status updated for candidate ${candidateId}`);
    checkbox.checked = signOffValue === 'yes';
  } catch (err) {
    console.error("❌ Error updating sign_off:", err);
    checkbox.checked = signOffValue !== 'yes';
    alert("❌ No se pudo guardar el toggle de sign off.");
  }
}

// Pinta el badge ✉✓ en la card recién enviada, en vez de recargar el board
// entero (loadPipelineCandidates) y perder scroll y posiciones.
function markSignoffSent(card, sentAt) {
  const wrapper = card.querySelector('.signoff-toggle');
  if (!wrapper || wrapper.querySelector('.signoff-sent-badge')) return;
  const badge = document.createElement('span');
  badge.className = 'signoff-sent-badge';
  badge.title = `Sign off enviado el ${new Date(sentAt).toLocaleDateString()}`;
  badge.textContent = '\u2709\u2713';
  wrapper.prepend(badge);
}

// ─── Template del mail de sign off ────────────────────────────────────────────
// Vivían en opportunity-detail.js, atados al popup que abría el botón "Sign off".
// Ese botón ya no existe: el mail lo dispara el toggle de la card, así que el
// template se mudó acá, que es donde está el único que lo usa.
function getSignoffPositionName() {
  return (
    document.getElementById('details-opportunity-name')?.value ||
    window.currentOpportunityData?.opp_position_name ||
    ''
  ).trim();
}

function buildSignoffSubject() {
  const baseSubject = 'Update on your application';
  const positionName = getSignoffPositionName();
  return positionName ? `${baseSubject} - ${positionName}` : baseSubject;
}

// El "XXX" del saludo lo reemplaza el backend por el nombre de cada candidato,
// porque se manda un mail individual por persona.
function buildSignoffMessage() {
  return `Hii XXX! \u{1F31F} I hope you're doing well.

I want to let you know that this time we've decided to move forward with another candidate for our search. But we'd love for you to continue participating in our processes, so I'm leaving you the link to our Career Site where you'll receive all our new job proposals \u{1F4AA}\u{1F3FB}:

https://careers.vintti.com/

Thank you very much for your time and we keep in touch for future positions \u{1FAF6}\u{1F3FB}

Additionally, here's a 100% anonymous survey for you to share your experience with the selection process at Vintti. It won't take more than 3 minutes, and it helps us immensely to make the candidate experience even better.

https://tally.so/r/3lQE5o`;
}

// 🚀 FUNCION: Cargar candidatos desde el backend y mostrarlos en el pipeline
function loadPipelineCandidates() {
  // Leer el opportunity_id que ya está en la página
  const opportunityId = document.getElementById('opportunity-id-text').textContent.trim();
  const canDeletePipelineCandidates = canCurrentUserDeletePipelineCandidate();
  if (opportunityId === '—' || opportunityId === '') {
    console.error('Opportunity ID not found');
    return;
  }

  // Hacer fetch al backend
  fetch(`${API_BASE}/opportunities/${opportunityId}/candidates`)
    .then(response => response.json())
    .then(candidates => {
      console.log('🔵 Candidates:', candidates);
              const counters = {
                'applicant': 0, 
        'contacted': 0,
        'no-advance': 0,
        'first-interview': 0,
        'client-process': 0,
        'second-interview': 0
      };
      // Limpiar todas las columnas antes
      document.querySelectorAll('.card-container').forEach(container => {
        container.innerHTML = '';
      });

candidates.forEach(candidate => {
  const card = document.createElement('div');
  card.className = 'candidate-card pipeline-card';
  card.setAttribute('data-candidate-id', candidate.candidate_id); 
  const signoffChecked = candidate.sign_off === 'yes' ? 'checked' : '';
  // Mail de sign off ya enviado en esta vacante (el backend no lo vuelve a mandar).
  const signoffSentAt = candidate.signoff_email_sent_at;
  const signoffSentBadge = signoffSentAt
    ? `<span class="signoff-sent-badge" title="Sign off enviado el ${new Date(signoffSentAt).toLocaleDateString()}">\u2709\u2713</span>`
    : '';
  const isStarred = candidate.star === 'yes';
  const starClass = isStarred ? 'starred' : '';
  const rawBlacklist = candidate.is_blacklisted ?? candidate.blacklist;
  const salaryValue = Number(candidate.salary_range);
  const salaryLabel = Number.isFinite(salaryValue) && salaryValue > 0
    ? `$${salaryValue.toLocaleString()}`
    : '—';
  const stageVal = (candidate.stage_pipeline || candidate.stage || '').trim();
  const canDeleteThisCandidate = canDeletePipelineCandidateForStage(stageVal);

card.innerHTML = `
<div class="card-header">
  <div class="candidate-info">
    <div class="candidate-topline">
      <div class="candidate-identity">
        <span class="pl-avatar" style="background:${pipelineAvatarColor(candidate.name)}" aria-hidden="true">${pipelineInitials(candidate.name)}<span class="country"></span></span>
        <strong class="candidate-name" title="${candidate.name}">${candidate.name}</strong>
      </div>
      <div class="card-header-actions">
        <i class="fas fa-star star-icon ${starClass}" title="Star"></i>
        <div class="signoff-toggle">
          ${signoffSentBadge}
          <label class="switch">
            <input type="checkbox" class="signoff-checkbox" ${signoffChecked} data-candidate-id="${candidate.candidate_id}">
            <span class="slider round"></span>
          </label>
        </div>
      </div>
    </div>
    <div class="candidate-meta">
      <span class="salary">${salaryLabel}</span>
      <div class="star-wrapper">
        <i class="fab fa-whatsapp wa-icon" title="WhatsApp"></i>
        ${canDeleteThisCandidate ? '<span class="delete-icon" title="Delete">🗑️</span>' : ''}
      </div>
    </div>
  </div>
</div>
`;
const countryEl = card.querySelector('.country');
if (countryEl) {
  const formattedCountry = formatCountryDisplay(candidate.country);
  const flag = getFlagEmoji(candidate.country);
  if (formattedCountry && formattedCountry !== '—') {
    countryEl.textContent = flag || '';
    countryEl.title = formattedCountry;
    countryEl.setAttribute('aria-label', formattedCountry);
  } else {
    countryEl.textContent = '';
    countryEl.removeAttribute('title');
    countryEl.removeAttribute('aria-label');
  }
}
decorateUsingCandidateBlacklist(card, candidate, rawBlacklist);
decorateCandidateAssociations(card, candidate);
// WhatsApp click (robusto con fallback a /candidates/:id)
// WhatsApp click (robusto con fallback a /candidates/:id)
{
  const waIcon = card.querySelector('.wa-icon');
  if (waIcon) {
    // si ya vino un teléfono “inline”, precárgalo en dataset (no bloquea el fallback)
    const inlineRaw = pickPhoneFromCandidate(candidate);
    if (inlineRaw) waIcon.dataset.rawPhone = inlineRaw;

    waIcon.addEventListener('click', async (e) => {
      e.stopPropagation();

      // 1) usa dataset si existe, si no, resuélvelo con fetch al /candidates/:id
      let raw = waIcon.dataset.rawPhone || '';
      if (!raw) {
        raw = await resolvePhone(candidate);
        if (raw) waIcon.dataset.rawPhone = raw; // cachea en el DOM
      }

      // 2) normaliza → E.164 sin "+" (wa.me requiere solo dígitos)
      const waNumber = normalizePhoneForWA(raw, candidate.country);

      if (!waNumber) {
        alert('No phone number for this candidate.');
        return;
      }

      // 3) abrir en la MISMA pestaña para evitar bloqueos de popup
      location.href = `https://wa.me/${waNumber}`;
      // (alternativa igual de válida)
      // location.assign(`https://wa.me/${waNumber}`);
    });
  }
}

  const deleteIcon = card.querySelector(".delete-icon");
  if (deleteIcon) {
    deleteIcon.addEventListener("click", async (e) => {
      e.stopPropagation(); // evitar que redireccione

      if (!canDeletePipelineCandidateForStage(stageVal)) {
        return;
      }

      const candidateId = card.getAttribute("data-candidate-id");
      const opportunityId = document.getElementById('opportunity-id-text').textContent.trim();

      if (confirm("Are you sure you want to remove this candidate from this pipeline?")) {
        const deleteRes = await fetch(`${API_BASE}/opportunities/${opportunityId}/candidates/${candidateId}`, {
          method: 'DELETE'
        });
        if (deleteRes.ok) {
          loadPipelineCandidates();
        } else {
          alert("Error deleting candidate.");
        }
      }
    });
  }
card.querySelector(".star-icon").addEventListener("click", async (e) => {
  e.stopPropagation();
  const starIcon = e.target;
  const candidateId = card.getAttribute("data-candidate-id");
  const newStarValue = starIcon.classList.contains('starred') ? 'no' : 'yes';

  try {
    await fetch(`${API_BASE}/opportunities/${opportunityId}/candidates/${candidateId}/star`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ star: newStarValue })
    });
    console.log(`⭐ Star status updated for candidate ${candidateId} to ${newStarValue}`);
    starIcon.classList.toggle('starred', newStarValue === 'yes');
  } catch (err) {
    console.error("❌ Error updating star:", err);
  }
});

  // El toggle NO es sólo una marca: prenderlo MANDA el mail de sign off.
  // Antes había que prender el toggle y después acordarse de apretar el botón
  // "Sign off" de la barra del pipeline; ese segundo paso se olvidaba y el
  // candidato quedaba marcado sin recibir nada. Ahora el toggle pregunta y manda.
  card.querySelector(".signoff-checkbox").addEventListener("change", async (e) => {
    e.stopPropagation();
    const checkbox = e.target;
    const candidateId = checkbox.getAttribute("data-candidate-id");
    const candidateName = candidate.name || `#${candidateId}`;
    const candidateEmail = (candidate.email || '').trim();
    // Ojo: `candidate.signoff_email_sent_at` es del render. Lo pisamos a mano
    // cuando el envío sale bien, para que apagar y volver a prender en la misma
    // sesión no vuelva a preguntar.
    const alreadySent = !!candidate.signoff_email_sent_at;

    // Apagar: sólo persiste, nunca manda mail ni pregunta.
    if (!checkbox.checked) {
      await persistSignOff(checkbox, opportunityId, candidateId, 'no');
      return;
    }

    // Ya lo recibió en esta vacante: el backend igual lo saltearía.
    if (alreadySent) {
      await persistSignOff(checkbox, opportunityId, candidateId, 'yes');
      return;
    }

    if (!candidateEmail) {
      alert(`⚠️ ${candidateName} no tiene email cargado, no se le puede mandar el sign off.`);
      checkbox.checked = false;
      return;
    }

    const confirmed = confirm(
      `¿Enviar el mail de sign off a ${candidateName}?\n` +
      `Se le manda a ${candidateEmail} el template estándar de rechazo.`
    );
    if (!confirmed) {
      checkbox.checked = false;
      return;
    }

    checkbox.disabled = true;
    try {
      const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/signoff-emails`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          candidate_ids: [Number(candidateId)],
          subject: buildSignoffSubject(),
          body: buildSignoffMessage(),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(`❌ Error: ${data.detail || data.error || res.status}`);
        checkbox.checked = false;
        return;
      }

      // El endpoint es multi-candidato: acá mandamos uno solo, así que basta con
      // ver en qué balde cayó.
      if (data.sent?.length) {
        candidate.signoff_email_sent_at = new Date().toISOString();
        markSignoffSent(card, candidate.signoff_email_sent_at);
        alert(`✅ Sign off enviado a ${candidateName}.`);
        return;
      }

      const failure = data.failed?.[0];
      if (data.skipped?.length) {
        // Raro: el toggle decía que no, la base dice que sí. Dejarlo prendido.
        candidate.signoff_email_sent_at = new Date().toISOString();
        markSignoffSent(card, candidate.signoff_email_sent_at);
        alert(`ℹ️ ${candidateName} ya había recibido el sign off en esta vacante.`);
        return;
      }
      if (data.no_email?.length) {
        alert(`⚠️ ${candidateName} no tiene email cargado, no se mandó nada.`);
      } else {
        alert(`❌ No se pudo mandar el sign off a ${candidateName}: ${failure?.error || 'error desconocido'}`);
      }
      checkbox.checked = false;
    } catch (err) {
      console.error("❌ Error enviando el sign off:", err);
      alert("❌ Failed to send email");
      checkbox.checked = false;
    } finally {
      checkbox.disabled = false;
    }
  });

  enableDrag(card);
  card.addEventListener('click', (e) => {
    const candidateId = card.getAttribute('data-candidate-id');
    if (!candidateId) return;

    const isSafe = !e.target.closest('.signoff-toggle') &&
                  !e.target.closest('.delete-icon') &&
                  !e.target.closest('input') &&
                  !e.target.closest('select');

    if (!isSafe) return;

    localStorage.setItem('previousPage', window.location.href);
    window.location.href = `https://vinttihub.vintti.com/candidate-details.html?id=${candidateId}`;
  });



// Mapeo del stage → columna id
let columnId = '';
switch (stageVal) {
  case 'Applicant':
    columnId = 'applicant';
    break;
  case 'Contactado':
    columnId = 'contacted';
    break;
  case 'No avanza primera':
    columnId = 'no-advance';
    break;
  case 'Primera entrevista':
    columnId = 'first-interview';
    break;
  case 'En proceso con Cliente':
    columnId = 'client-process';
    break;
  case 'Segunda entrevista':
    columnId = 'second-interview';
    break;
  default:
    console.warn(`Stage desconocido: ${stageVal}`);
    columnId = 'contacted'; // fallback amigable
}


  const container = document.getElementById(columnId);
  if (container) {
    container.appendChild(card);
    counters[columnId]++; // ✅ Sumar al contador después de agregar
  }
        for (const column in counters) {
        const countElement = document.getElementById(`count-${column}`);
        if (countElement) {
          countElement.textContent = counters[column];
        }
      }
});
for (const column in counters) {
  const countElement = document.getElementById(`count-${column}`);
  if (countElement) {
    countElement.textContent = counters[column];
  }
}

// 🤖 Enriquecer las tarjetas con los resultados de entrevista de Alex (score,
// video, PDF). Se hace después de pintar las tarjetas, cuando ya están en el DOM.
hydrateAlexInterviews(opportunityId);

    })
    .catch(error => {
      console.error('Error loading candidates:', error);
    });
}
window.loadPipelineCandidates = loadPipelineCandidates;

// 🤖 Trae de Alex los reportes de entrevista de esta opportunity (ya cruzados por
// el backend con los candidatos del Hub, match por email→nombre) e inyecta un
// badge de score + links a video/PDF en cada tarjeta correspondiente.
function hydrateAlexInterviews(opportunityId) {
  if (!opportunityId || opportunityId === '—') return;
  fetch(`${API_BASE}/opportunities/${encodeURIComponent(opportunityId)}/alex/interviews`, { cache: 'no-store' })
    .then(res => (res.ok || res.status === 502) ? res.json() : null)
    .then(data => {
      if (!data || !data.interviews) return;
      Object.entries(data.interviews).forEach(([candidateId, iv]) => {
        const card = document.querySelector(
          `.candidate-card[data-candidate-id="${window.CSS && CSS.escape ? CSS.escape(candidateId) : candidateId}"]`
        );
        if (!card) return;
        const meta = card.querySelector('.candidate-meta');
        if (!meta || meta.querySelector('.alex-interview')) return; // evita duplicar
        meta.insertBefore(buildAlexInterviewEl(iv), meta.querySelector('.star-wrapper'));
      });
      // Ordena cada columna por score de Apriora (mayor a menor). Los candidatos
      // sin entrevista en Apriora quedan debajo, en su orden normal.
      sortPipelineColumnsByAlexScore(data.interviews);
    })
    .catch(err => console.warn('⚠️ No se pudieron cargar entrevistas de Apriora', err));
}

// Reordena las tarjetas de cada columna del pipeline por el score de Apriora (desc).
// Las que no tienen entrevista en Apriora conservan su orden y quedan al final.
// Solo cambia el orden visual: no toca datos ni el comportamiento de las tarjetas.
function sortPipelineColumnsByAlexScore(interviews) {
  const scoreOf = (card) => {
    const id = card.getAttribute('data-candidate-id');
    const iv = (id != null) ? interviews[id] : null;
    const s = iv ? Number(iv.overall_score) : NaN;
    return Number.isFinite(s) ? s : null;
  };
  document.querySelectorAll('#pipeline .card-container').forEach(col => {
    const cards = Array.from(col.querySelectorAll(':scope > .candidate-card'));
    cards.sort((a, b) => {
      const sa = scoreOf(a);
      const sb = scoreOf(b);
      if (sa === null && sb === null) return 0;  // ambos sin score: orden original (sort estable)
      if (sa === null) return 1;                 // sin score de Apriora va al final
      if (sb === null) return -1;
      return sb - sa;                            // mayor a menor
    });
    cards.forEach(c => col.appendChild(c));      // reordena en el DOM (mueve, no clona)
  });
}

// 🚩 «Dos trabajos»: es una marca para revisar, no un descarte. Los nombres de los
// tags los fija backend/utils/alex.py (tag_name y detail_tag de `two_jobs`).
function alexTagValue(iv, name) {
  const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const tag = (Array.isArray(iv.tags) ? iv.tags : []).find(t => t && norm(t.name) === norm(name));
  const value = String(tag?.value ?? '').trim();
  return value.toLowerCase() === 'null' ? '' : value;
}

function alexTwoJobsFlag(iv) {
  if (alexTagValue(iv, 'Two Jobs or Separate Business').toLowerCase() !== 'yes') return null;
  return { detail: alexTagValue(iv, 'Two Jobs Detail') };
}

// Construye el elemento .alex-interview: un badge de score clicable que lleva a
// la página del reporte del candidato en Apriora.
function buildAlexInterviewEl(iv) {
  const wrap = document.createElement('div');
  wrap.className = 'alex-interview';
  // No dejar que clicks aquí naveguen a candidate-details.
  wrap.addEventListener('click', (e) => e.stopPropagation());

  const score = iv.overall_score;
  const label = (score === null || score === undefined) ? 'Apriora Score' : `Apriora Score ${score}`;
  // Página del reporte del candidato en Apriora (fallback al video si no hay).
  const url = iv.pdf_url || iv.video_url;

  let badge;
  if (url) {
    badge = document.createElement('a');
    badge.href = url;
    badge.target = '_blank';
    badge.rel = 'noopener noreferrer';
  } else {
    badge = document.createElement('span');
  }
  badge.className = 'alex-badge ' + alexScoreTierClass(score);
  badge.textContent = label;
  wrap.appendChild(badge);

  if (alexTwoJobsFlag(iv)) {
    const flag = document.createElement('span');
    flag.className = 'alex-badge alex-flag';
    flag.textContent = '🚩 2 jobs?';
    wrap.appendChild(flag);
  }

  // Tooltip compartido (montado en <body>): se llena y posiciona en hover.
  wrap.addEventListener('mouseenter', () => showAlexTip(iv, badge));
  wrap.addEventListener('mouseleave', hideAlexTip);

  return wrap;
}

// --- Tooltip único de Apriora, montado en <body> ---
let _alexTipEl = null;
let _alexTipHideTimer = null;

function getAlexTipEl() {
  if (!_alexTipEl) {
    _alexTipEl = document.createElement('div');
    _alexTipEl.className = 'alex-tooltip';
    // Mantener abierto mientras el mouse está sobre el propio tooltip (para scrollear).
    _alexTipEl.addEventListener('mouseenter', () => clearTimeout(_alexTipHideTimer));
    _alexTipEl.addEventListener('mouseleave', hideAlexTip);
    document.body.appendChild(_alexTipEl);
  }
  return _alexTipEl;
}

function hideAlexTip() {
  _alexTipHideTimer = setTimeout(() => {
    if (_alexTipEl) _alexTipEl.style.display = 'none';
  }, 140);
}

function showAlexTip(iv, anchor) {
  clearTimeout(_alexTipHideTimer);
  const tip = getAlexTipEl();
  fillAlexTooltip(tip, iv);
  tip.style.display = 'block';

  const r = anchor.getBoundingClientRect();
  const margin = 8;
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let left = r.left;
  if (left + tw > window.innerWidth - margin) left = window.innerWidth - tw - margin;
  if (left < margin) left = margin;
  let top = r.bottom + margin;                   // preferir debajo del badge
  if (top + th > window.innerHeight - margin) {  // si no cabe, arriba
    const above = r.top - th - margin;
    top = above >= margin ? above : Math.max(margin, window.innerHeight - th - margin);
  }
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

// Colorea el badge por tramo de score. Normaliza escalas 0-10 y 0-100.
function alexScoreTierClass(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return 'alex-na';
  const pct = n <= 10 ? n * 10 : n;
  if (pct >= 80) return 'alex-good';
  if (pct >= 60) return 'alex-mid';
  return 'alex-low';
}

// Llena el tooltip con el feedback general + skills evaluadas del reporte.
function fillAlexTooltip(tip, iv) {
  tip.innerHTML = '';

  const twoJobs = alexTwoJobsFlag(iv);
  if (twoJobs) {
    const f = document.createElement('div');
    f.className = 'alex-tip-flag';
    f.textContent = '🚩 Dijo que tiene otro trabajo o negocio' + (twoJobs.detail ? `: ${twoJobs.detail}` : '');
    tip.appendChild(f);
  }

  if (iv.overall_feedback) {
    const fb = document.createElement('div');
    fb.className = 'alex-tip-feedback';
    // Quita el markdown de negritas (**) y conserva los saltos de línea.
    fb.textContent = String(iv.overall_feedback).replace(/\*\*/g, '').trim();
    tip.appendChild(fb);
  }

  const skills = Array.isArray(iv.skills) ? iv.skills : [];
  if (skills.length) {
    const h = document.createElement('div');
    h.className = 'alex-tip-h';
    h.textContent = 'Skills';
    tip.appendChild(h);
    const ul = document.createElement('ul');
    ul.className = 'alex-tip-skills';
    skills.forEach(s => {
      const li = document.createElement('li');
      const name = (s && (s.name || s.skill)) ? (s.name || s.skill) : 'Skill';
      const sc = s && (s.score ?? s.value);
      li.textContent = (sc === undefined || sc === null) ? name : `${name}: ${sc}`;
      ul.appendChild(li);
    });
    tip.appendChild(ul);
  }

  if (iv.matched_by) {
    const m = document.createElement('div');
    m.className = 'alex-tip-match';
    m.textContent = `Match por ${iv.matched_by === 'email' ? 'email' : 'nombre'}`;
    tip.appendChild(m);
  }

  if (!tip.childNodes.length) tip.textContent = 'Entrevista de Apriora';
}

function enableDrag(card) {
      card.draggable = true;
  
      card.addEventListener("dragstart", (e) => {
        draggedCard = card;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", card.getAttribute("data-candidate-id"));
      });

  
      card.addEventListener("dragend", () => {
        setTimeout(() => {
          draggedCard = null;
        }, 0);
      });
    }
function getFlagEmoji(country) {
  const flags = {
    "Argentina": "🇦🇷", "Bolivia": "🇧🇴", "Brazil": "🇧🇷", "Chile": "🇨🇱",
    "Colombia": "🇨🇴", "Costa Rica": "🇨🇷", "Cuba": "🇨🇺", "Ecuador": "🇪🇨",
    "El Salvador": "🇸🇻", "Guatemala": "🇬🇹", "Honduras": "🇭🇳", "Mexico": "🇲🇽",
    "United States": "🇺🇸", "Canada": "🇨🇦",
    "Nicaragua": "🇳🇮", "Panama": "🇵🇦", "Paraguay": "🇵🇾", "Peru": "🇵🇪",
    "Puerto Rico": "🇵🇷", "Dominican Republic": "🇩🇴", "Uruguay": "🇺🇾", "Venezuela": "🇻🇪"
  };
  const base = normalizeCountryKey(country);
  return flags[base] || "";
}

const pipelineSearchUI = {
  popup: null,
  input: null,
  closeBtn: null,
  results: null,
  start: null,
  loading: null,
  empty: null,
  error: null,
  success: null,
  openBtn: null
};
let pipelineSearchAbortController = null;
let pipelineSearchDebounced = null;

function setupPipelineCandidateSearch() {
  pipelineSearchUI.popup = document.getElementById('pipelineSearchPopup');
  pipelineSearchUI.input = document.getElementById('pipeline-search-input');
  pipelineSearchUI.closeBtn = document.getElementById('closePipelineSearchPopup');
  pipelineSearchUI.results = document.getElementById('pipeline-search-results');
  pipelineSearchUI.start = document.getElementById('pipeline-search-start');
  pipelineSearchUI.loading = document.getElementById('pipeline-search-loading');
  pipelineSearchUI.empty = document.getElementById('pipeline-search-empty');
  pipelineSearchUI.error = document.getElementById('pipeline-search-error');
  pipelineSearchUI.success = document.getElementById('pipeline-search-success');
  pipelineSearchUI.openBtn = document.getElementById('pipelineAddCandidateBtn');

  if (!pipelineSearchUI.popup || !pipelineSearchUI.input || !pipelineSearchUI.results || !pipelineSearchUI.openBtn) {
    return;
  }

  pipelineSearchDebounced = debounce(runPipelineCandidateSearch, 320);

  pipelineSearchUI.openBtn.addEventListener('click', openPipelineSearchPopup);
  pipelineSearchUI.closeBtn?.addEventListener('click', closePipelineSearchPopup);
  pipelineSearchUI.popup.addEventListener('click', (evt) => {
    if (evt.target === pipelineSearchUI.popup) {
      closePipelineSearchPopup();
    }
  });

  pipelineSearchUI.input.addEventListener('input', (e) => {
    const term = (e.target.value || '').trim();
    if (term.length < 2) {
      pipelineSearchUI.results.innerHTML = '';
      showPipelineSearchNotice('start');
      if (pipelineSearchAbortController) {
        pipelineSearchAbortController.abort();
        pipelineSearchAbortController = null;
      }
      return;
    }
    pipelineSearchDebounced(term);
  });

  // Estado inicial
  showPipelineSearchNotice('start');
}

function openPipelineSearchPopup() {
  if (!pipelineSearchUI.popup) return;
  pipelineSearchUI.popup.classList.remove('hidden');
  pipelineSearchUI.results.innerHTML = '';
  pipelineSearchUI.input.value = '';
  showPipelineSearchNotice('start');
  requestAnimationFrame(() => pipelineSearchUI.input?.focus());
}

function closePipelineSearchPopup() {
  if (!pipelineSearchUI.popup) return;
  pipelineSearchUI.popup.classList.add('hidden');
  pipelineSearchUI.results.innerHTML = '';
  pipelineSearchUI.input.value = '';
  showPipelineSearchNotice('start');
  if (pipelineSearchAbortController) {
    pipelineSearchAbortController.abort();
    pipelineSearchAbortController = null;
  }
}

function hidePipelineSearchNotices() {
  ['start', 'loading', 'empty', 'error', 'success'].forEach((key) => {
    const el = pipelineSearchUI[key];
    if (el) el.style.display = 'none';
  });
}

function showPipelineSearchNotice(type, message) {
  hidePipelineSearchNotices();
  const el = pipelineSearchUI[type];
  if (!el) return;
  if (typeof message === 'string') {
    el.textContent = message;
  }
  el.style.display = 'block';
}

async function runPipelineCandidateSearch(term) {
  if (!pipelineSearchUI.results) return;
  try {
    showPipelineSearchNotice('loading');
    pipelineSearchUI.results.innerHTML = '';
    if (pipelineSearchAbortController) {
      pipelineSearchAbortController.abort();
    }
    pipelineSearchAbortController = new AbortController();
    const res = await fetch(`${API_BASE}/candidates/search?q=${encodeURIComponent(term)}`, {
      signal: pipelineSearchAbortController.signal,
      cache: 'no-store'
    });
    if (!res.ok) {
      throw new Error(`Search failed ${res.status}`);
    }
    const items = await res.json();
    pipelineSearchAbortController = null;
    if (!Array.isArray(items) || !items.length) {
      showPipelineSearchNotice('empty');
      return;
    }
    hidePipelineSearchNotices();
    renderPipelineSearchResults(items);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('Error searching candidates:', err);
    showPipelineSearchNotice('error', 'Could not search candidates. Please try again.');
  }
}

function renderPipelineSearchResults(items) {
  pipelineSearchUI.results.innerHTML = '';
  const fragment = document.createDocumentFragment();
  items.forEach((candidate) => {
    const li = document.createElement('li');
    li.className = 'search-result-item';

    const wrapper = document.createElement('div');
    wrapper.className = 'search-result-item-content';

    const details = document.createElement('div');
    details.className = 'search-result-details';
    const nameEl = document.createElement('div');
    nameEl.className = 'search-result-name';
    nameEl.textContent = candidate.name || '(no name)';
    const linkedinEl = document.createElement('div');
    linkedinEl.className = 'search-result-meta';
    linkedinEl.textContent = candidate.linkedin ? formatLinkedInPreview(candidate.linkedin) : 'LinkedIn not available';
    const emailEl = document.createElement('div');
    emailEl.className = 'search-result-meta';
    emailEl.textContent = candidate.email || 'Email not available';

    details.appendChild(nameEl);
    details.appendChild(linkedinEl);
    details.appendChild(emailEl);

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'pipeline-add-btn';
    actionBtn.textContent = 'Add';
    actionBtn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      linkCandidateToPipeline(candidate.candidate_id, actionBtn, candidate.name || '(no name)');
    });

    wrapper.appendChild(details);
    wrapper.appendChild(actionBtn);
    li.appendChild(wrapper);
    li.addEventListener('click', () => {
      linkCandidateToPipeline(candidate.candidate_id, actionBtn, candidate.name || '(no name)');
    });
    fragment.appendChild(li);
  });
  pipelineSearchUI.results.appendChild(fragment);
}

// Pipeline search uses this helper to call POST /opportunities/<id>/candidates/link,
// which only inserts the relationship row in opportunity_candidates.
async function linkCandidateToPipeline(candidateId, triggerButton, candidateName = '') {
  const opportunityEl = document.getElementById('opportunity-id-text');
  const opportunityId = opportunityEl?.getAttribute('data-id') || opportunityEl?.textContent || '';
  if (!candidateId || !opportunityId || opportunityId === '—') {
    showPipelineSearchNotice('error', 'Opportunity ID not found.');
    return;
  }
  const candidateLabel = (candidateName || '').trim() || 'this candidate';
  const allow = await ensureCandidateAssociationAllowed(candidateId, candidateLabel, opportunityId);
  if (!allow) return;

  setCandidateLinkButtonState(triggerButton, true);
  try {
    const payload = {
      candidate_id: candidateId,
      stage: 'Contactado',
      created_by: localStorage.getItem('user_email') || undefined
    };

    const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/candidates/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (res.status === 409) {
      showPipelineSearchNotice('error', 'Candidate is already in this opportunity.');
      return;
    }
    if (!res.ok) {
      throw new Error(`Link failed ${res.status}`);
    }

    showPipelineSearchNotice('success', 'Candidate added to pipeline.');
    pipelineSearchUI.results.innerHTML = '';
    if (typeof loadPipelineCandidates === 'function') {
      loadPipelineCandidates();
    }
    setTimeout(() => {
      closePipelineSearchPopup();
    }, 900);
  } catch (err) {
    console.error('Error linking candidate:', err);
    showPipelineSearchNotice('error', 'Could not add candidate. Please try again.');
  } finally {
    setCandidateLinkButtonState(triggerButton, false);
  }
}

function setCandidateLinkButtonState(btn, isLoading) {
  if (!btn) return;
  btn.disabled = Boolean(isLoading);
  btn.textContent = isLoading ? 'Adding…' : 'Add';
}

function formatLinkedInPreview(url) {
  if (!url) return '';
  let clean = url.trim();
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    clean = `https://${clean}`;
  }
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.replace(/^www\./, '');
    let path = parsed.pathname.replace(/\/$/, '');
    if (path.length > 25) {
      path = `${path.slice(0, 25)}…`;
    }
    return `${host}${path}`;
  } catch {
    return clean.length > 30 ? `${clean.slice(0, 30)}…` : clean;
  }
}

function debounce(fn, wait = 300) {
  let timeout;
  return (...args) => {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn.apply(null, args), wait);
  };
}

document.addEventListener('DOMContentLoaded', wireCandidateAssociationPopup);
