// =========================================================
// Busy overlay
// Crear una opportunity y mover de stage disparan varios requests contra App
// Runner y pueden tardar segundos. Sin feedback la UI parece colgada y la gente
// vuelve a apretar. Mismo criterio que #opp-loading-overlay en opportunity-detail:
// se tapa la pantalla con un spinner hasta que termina el request.
//
// El contador (__oppBusyDepth) existe porque los flujos se anidan: el save de un
// popup ya muestra el overlay y adentro llama a patchOpportunityStage, que lo
// muestra otra vez. Sin contador, el hide de adentro lo apagaría a mitad de camino.
// =========================================================
let __oppBusyDepth = 0;

function getOppBusyOverlay() {
  let el = document.getElementById('opp-busy-overlay');
  if (el) return el;

  el = document.createElement('div');
  el.id = 'opp-busy-overlay';
  el.className = 'opp-busy-overlay is-hidden';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.innerHTML = `
    <div class="opp-busy-card">
      <div class="opp-busy-spinner" aria-hidden="true"></div>
      <p class="opp-busy-title"></p>
      <p class="opp-busy-sub"></p>
    </div>`;
  document.body.appendChild(el);
  return el;
}

function setOppBusyText(title, sub = '') {
  const el = document.getElementById('opp-busy-overlay');
  if (!el) return;
  const titleEl = el.querySelector('.opp-busy-title');
  const subEl = el.querySelector('.opp-busy-sub');
  if (titleEl) titleEl.textContent = title || '';
  if (subEl) {
    subEl.textContent = sub || '';
    subEl.style.display = sub ? '' : 'none';
  }
}

function showOppBusy(title = 'Working…', sub = '') {
  getOppBusyOverlay();
  setOppBusyText(title, sub);
  __oppBusyDepth += 1;
  // Se pinta en el mismo frame del click: es todo el punto del overlay.
  document.getElementById('opp-busy-overlay').classList.remove('is-hidden');
}

function hideOppBusy({ force = false } = {}) {
  __oppBusyDepth = force ? 0 : Math.max(0, __oppBusyDepth - 1);
  if (__oppBusyDepth > 0) return;
  const el = document.getElementById('opp-busy-overlay');
  if (el) el.classList.add('is-hidden');
}

// Deja el botón deshabilitado con spinner inline y devuelve el restore.
function setBtnBusy(btn, busyText) {
  if (!btn) return () => {};
  const prevText = btn.textContent;
  const prevDisabled = btn.disabled;
  btn.disabled = true;
  btn.classList.add('is-busy');
  if (busyText) btn.textContent = busyText;
  return () => {
    btn.disabled = prevDisabled;
    btn.classList.remove('is-busy');
    if (busyText) btn.textContent = prevText;
  };
}

// =========================
// Interviewing popup
// =========================
let _interviewingOppId = null;
let _interviewingDropdownEl = null;

const STAGE_ORDER_PRIORITY = [
  'Signed',
  'Negotiating',
  'Sourcing',
  'Interviewing',
  'Stop',
  'NDA Sent',
  'Deep Dive',
  'Close Win',
  'Closed Lost'
];

function openInterviewingPopup(opportunityId, dropdownElement) {
  _interviewingOppId = Number(opportunityId);
  _interviewingDropdownEl = dropdownElement;

  const popup = document.getElementById('interviewingPopup');
  const input = document.getElementById('interviewingStartDate');
  const saveBtn = document.getElementById('saveInterviewingStartDate');

  if (!popup || !input || !saveBtn) {
    console.error('❌ Interviewing popup elements not found in HTML');
    return;
  }

  // reset
  input.value = '';

  popup.style.display = 'flex';

  // IMPORTANT: asignar onclick para no duplicar listeners
  saveBtn.onclick = async () => {
    if (saveBtn.disabled) return;

    const date = (input.value || '').trim();
    if (!date) {
      alert('Please select a start date.');
      return;
    }

    const restoreSaveBtn = setBtnBusy(saveBtn, 'Saving...');
    showOppBusy('Moving to Interviewing…', 'Saving the start date and the new stage.');

    try {
      // 1) Insert en tabla interviewing
      const res = await fetch(`${API_BASE}/interviewing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          opportunity_id: _interviewingOppId,
          since_interviewing: date
        })
      });

      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.error('❌ /interviewing failed:', res.status, txt);
        alert('Error saving interviewing start date. Please try again.');
        return;
      }

      // 2) Cambiar stage
      await patchOpportunityStage(_interviewingOppId, 'Interviewing', _interviewingDropdownEl);

      // 3) Cerrar
      closeInterviewingPopup();

    } catch (err) {
      console.error('❌ Interviewing save error:', err);
      alert('Network error. Please try again.');
    } finally {
      hideOppBusy();
      restoreSaveBtn();
    }
  };
}

function closeInterviewingPopup() {
  const popup = document.getElementById('interviewingPopup');
  if (popup) popup.style.display = 'none';
  _interviewingOppId = null;
  _interviewingDropdownEl = null;
}

// (Opcional) cerrar al clickear el overlay (background)
document.addEventListener('click', (e) => {
  const overlay = document.getElementById('interviewingPopup');
  if (overlay && e.target === overlay) closeInterviewingPopup();
});
// === Helper: traer el nombre del cliente desde accounts usando account_id ===
async function resolveAccountName(opp) {
  // si ya viene correcto, úsalo
  const direct = (opp.client_name || '').trim();
  if (direct) return direct;

  const accountId = opp.account_id ?? opp.accountId ?? opp.accountid ?? null;
  if (!accountId) return 'the client';

  try {
    // intenta endpoint REST de item único
    let r = await fetch(`${API_BASE}/accounts/${encodeURIComponent(accountId)}`, { credentials: 'include' });
    if (r.ok) {
      const acc = await r.json();
      return (acc.client_name || acc.account_name || acc.name || '').trim() || 'the client';
    }

    // fallback: buscar en lista si no tienes endpoint por id
    r = await fetch(`${API_BASE}/accounts`, { credentials: 'include' });
    if (r.ok) {
      const list = await r.json();
      const acc = (list || []).find(a =>
        String(a.account_id ?? a.id ?? '').trim() === String(accountId).trim()
      );
      if (acc) return (acc.client_name || acc.account_name || acc.name || '').trim() || 'the client';
    }
  } catch (e) {
    console.warn('resolveAccountName() failed:', e);
  }
  return 'the client';
}

// ——— Current user helpers ———
function getCurrentUserEmail(){
  return (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '')
    .toLowerCase()
    .trim();
}

const BIRTHDAY_CELEBRATION_PREFIX = 'birthday_celebration_seen';
let birthdayCelebrationShownInSession = false;
const birthdayCelebrationProfilePromises = new Map();
const avatarLookupPromises = new Map();

function getTodayLocalIso() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeBirthdayIso(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.slice(0, 10);
}

function isBirthdayToday(value) {
  const iso = normalizeBirthdayIso(value);
  if (!iso) return false;
  const [, month, day] = iso.split('-');
  const today = getTodayLocalIso();
  return month === today.slice(5, 7) && day === today.slice(8, 10);
}

function birthdayCelebrationKey(userId) {
  return `${BIRTHDAY_CELEBRATION_PREFIX}:${userId != null ? String(userId) : 'unknown'}`;
}

function alreadySawBirthdayCelebration(userId) {
  return localStorage.getItem(birthdayCelebrationKey(userId)) === getTodayLocalIso();
}

function markBirthdayCelebrationSeen(userId) {
  localStorage.setItem(birthdayCelebrationKey(userId), getTodayLocalIso());
}

async function getCurrentUserProfileForBirthday(email) {
  const normalizedEmail = String(email || getCurrentUserEmail() || '').trim().toLowerCase();
  if (!normalizedEmail) return null;

  if (!birthdayCelebrationProfilePromises.has(normalizedEmail)) {
    const request = fetch(`${API_BASE}/users?email=${encodeURIComponent(normalizedEmail)}`, {
      credentials: 'include'
    })
      .then(async (res) => {
        if (!res.ok) return null;
        const users = await res.json();
        if (!Array.isArray(users)) return null;
        return users.find((user) => String(user.email_vintti || '').toLowerCase() === normalizedEmail) || null;
      })
      .catch((error) => {
        console.warn('Birthday celebration profile lookup failed:', error);
        return null;
      });
    birthdayCelebrationProfilePromises.set(normalizedEmail, request);
  }

  return birthdayCelebrationProfilePromises.get(normalizedEmail) || null;
}

async function hydrateAvatarForEmail(email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return '';

  if (!avatarLookupPromises.has(normalizedEmail)) {
    const request = fetch(`${API_BASE}/users?email=${encodeURIComponent(normalizedEmail)}`, {
      credentials: 'include'
    })
      .then(async (res) => {
        if (!res.ok) return '';
        const users = await res.json();
        const user = Array.isArray(users)
          ? users.find((row) => String(row?.email_vintti || '').trim().toLowerCase() === normalizedEmail)
          : null;
        if (user && typeof window.rememberUserAvatar === 'function') {
          window.rememberUserAvatar({
            avatar_url: user?.avatar_url || '',
            email_vintti: user?.email_vintti || normalizedEmail,
            user_id: user?.user_id ?? null
          });
        }
        if (typeof window.resolveUserAvatar === 'function') {
          return window.resolveUserAvatar({
            avatar_url: user?.avatar_url || '',
            email_vintti: user?.email_vintti || normalizedEmail,
            email: user?.email_vintti || normalizedEmail,
            user_id: user?.user_id ?? null
          }) || '';
        }
        return user?.avatar_url || '';
      })
      .catch((error) => {
        console.warn('Avatar email lookup failed:', error);
        return '';
      });
    avatarLookupPromises.set(normalizedEmail, request);
  }

  return avatarLookupPromises.get(normalizedEmail) || '';
}

function ensureBirthdayCelebrationStyles() {
  if (document.getElementById('birthdayCelebrationStyles')) return;

  const style = document.createElement('style');
  style.id = 'birthdayCelebrationStyles';
  style.textContent = `
    .birthday-celebration-overlay {
      position: fixed;
      inset: 0;
      z-index: 12000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      overflow: hidden;
      background:
        radial-gradient(circle at 15% 18%, rgba(220, 255, 89, 0.22), transparent 18%),
        radial-gradient(circle at 84% 16%, rgba(255, 142, 107, 0.18), transparent 18%),
        linear-gradient(135deg, rgba(7, 19, 60, 0.64), rgba(17, 32, 88, 0.5));
      backdrop-filter: blur(14px);
      animation: birthdayOverlayFadeIn .4s ease;
    }
    .birthday-celebration-overlay::before,
    .birthday-celebration-overlay::after {
      content: '';
      position: absolute;
      width: 420px;
      height: 420px;
      border-radius: 50%;
      filter: blur(36px);
      opacity: .38;
      pointer-events: none;
    }
    .birthday-celebration-overlay::before {
      top: -140px;
      left: -110px;
      background: radial-gradient(circle, rgba(211, 255, 60, 0.95), transparent 60%);
    }
    .birthday-celebration-overlay::after {
      right: -140px;
      bottom: -180px;
      background: radial-gradient(circle, rgba(255, 143, 109, 0.9), transparent 60%);
    }
    .birthday-celebration-card {
      position: relative;
      width: min(720px, calc(100vw - 32px));
      overflow: hidden;
      border-radius: 36px;
      padding: 38px 42px 36px;
      text-align: center;
      background:
        linear-gradient(160deg, rgba(255,255,255,0.98) 0%, rgba(255,249,236,0.98) 44%, rgba(255,236,229,0.98) 100%);
      box-shadow:
        0 32px 120px rgba(5, 12, 43, 0.38),
        inset 0 1px 0 rgba(255, 255, 255, 0.72);
      border: 1px solid rgba(255, 255, 255, 0.4);
      animation: birthdayCardPop .55s cubic-bezier(.2,.8,.2,1);
      font-family: 'Onest', sans-serif;
      z-index: 2;
    }
    .birthday-celebration-card::before {
      content: '';
      position: absolute;
      inset: 0;
      background:
        radial-gradient(circle at 18% 18%, rgba(213, 255, 75, 0.28), transparent 18%),
        radial-gradient(circle at 82% 16%, rgba(255, 152, 118, 0.24), transparent 18%),
        radial-gradient(circle at 50% 118%, rgba(0, 40, 255, 0.12), transparent 32%);
      pointer-events: none;
    }
    .birthday-celebration-card::after {
      content: '';
      position: absolute;
      inset: 16px;
      border-radius: 28px;
      border: 1px solid rgba(13, 42, 109, 0.06);
      pointer-events: none;
    }
    .birthday-celebration-sky {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 1;
    }
    .birthday-celebration-balloon {
      position: absolute;
      width: var(--balloon-size, 92px);
      height: calc(var(--balloon-size, 92px) * 1.18);
      border-radius: 50% 50% 46% 46%;
      pointer-events: none;
      background: var(--balloon-fill, linear-gradient(180deg, #5b7bff 0%, #0028ff 100%));
      box-shadow:
        inset -10px -16px 24px rgba(0, 0, 0, 0.08),
        inset 10px 12px 18px rgba(255, 255, 255, 0.22),
        0 20px 40px rgba(12, 25, 72, 0.18);
      opacity: .96;
      animation:
        birthdayBalloonRise var(--rise-duration, 15s) linear infinite,
        birthdayBalloonSway var(--sway-duration, 4.8s) ease-in-out infinite;
      animation-delay: var(--delay, 0s), var(--delay, 0s);
    }
    .birthday-celebration-balloon::before {
      content: '';
      position: absolute;
      top: 16%;
      left: 18%;
      width: 28%;
      height: 20%;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.34);
      transform: rotate(-24deg);
    }
    .birthday-celebration-balloon::after {
      content: '';
      position: absolute;
      left: 50%;
      top: 100%;
      width: 2px;
      height: 90px;
      background: linear-gradient(180deg, rgba(26, 42, 92, 0.28), rgba(26, 42, 92, 0.04));
      transform: translateX(-50%);
    }
    .birthday-celebration-balloon.is-blue {
      --balloon-fill: linear-gradient(180deg, #6d87ff 0%, #173eff 100%);
    }
    .birthday-celebration-balloon.is-lime {
      --balloon-fill: linear-gradient(180deg, #efff9d 0%, #d8ff4d 100%);
    }
    .birthday-celebration-balloon.is-coral {
      --balloon-fill: linear-gradient(180deg, #ffb194 0%, #ff7f5a 100%);
    }
    .birthday-celebration-balloon.is-blush {
      --balloon-fill: linear-gradient(180deg, #ffd9e6 0%, #f4a9c1 100%);
    }
    .birthday-celebration-balloon.is-soft {
      opacity: .72;
    }
    .birthday-celebration-topline {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 16px;
      margin-bottom: 18px;
    }
    .birthday-celebration-topline::before,
    .birthday-celebration-topline::after {
      content: '';
      width: 72px;
      height: 1px;
      background: linear-gradient(90deg, transparent, rgba(0, 40, 255, 0.22), transparent);
    }
    .birthday-celebration-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 9px 18px;
      border-radius: 999px;
      background: rgba(255,255,255,0.9);
      color: #18346a;
      font-size: .84rem;
      font-weight: 700;
      letter-spacing: .12em;
      text-transform: uppercase;
      box-shadow: 0 14px 26px rgba(20, 38, 92, 0.08);
    }
    .birthday-celebration-title {
      margin: 8px 0 0;
      color: #0028ff;
      font-size: clamp(2.4rem, 5vw, 4.6rem);
      line-height: .92;
      font-weight: 800;
      letter-spacing: -.04em;
      max-width: 560px;
      margin-left: auto;
      margin-right: auto;
      text-wrap: balance;
    }
    .birthday-celebration-copy {
      margin: 20px auto 0;
      max-width: 520px;
      color: #20304f;
      font-size: 1.08rem;
      line-height: 1.72;
      text-wrap: balance;
    }
    .birthday-celebration-dismiss {
      margin-top: 28px;
      border: none;
      border-radius: 999px;
      padding: 15px 28px;
      background: linear-gradient(90deg, #d8ff4d 0%, #efffa5 100%);
      color: #102040;
      font-size: 1rem;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 18px 36px rgba(211, 255, 60, 0.28);
      transition: transform .2s ease, box-shadow .2s ease;
    }
    .birthday-celebration-dismiss:hover {
      transform: translateY(-1px) scale(1.02);
      box-shadow: 0 22px 40px rgba(211, 255, 60, 0.34);
    }
    .birthday-celebration-confetti,
    .birthday-celebration-confetti::before,
    .birthday-celebration-confetti::after {
      position: absolute;
      inset: 0;
      pointer-events: none;
    }
    .birthday-celebration-confetti::before,
    .birthday-celebration-confetti::after {
      content: '';
      top: auto;
      bottom: -12%;
      width: 240px;
      height: 56%;
      background-image:
        radial-gradient(circle, #0028ff 0 3px, transparent 3.6px),
        radial-gradient(circle, #ff8f6d 0 4px, transparent 4.6px),
        radial-gradient(circle, #dfff65 0 4px, transparent 4.6px),
        radial-gradient(circle, rgba(255,255,255,0.9) 0 3px, transparent 3.6px);
      background-size: 62px 62px, 68px 68px, 58px 58px, 52px 52px;
      opacity: .24;
      animation: birthdayConfettiFloat 10s linear infinite;
    }
    .birthday-celebration-confetti::before {
      left: -2%;
    }
    .birthday-celebration-confetti::after {
      right: -2%;
      animation-duration: 12s;
      animation-direction: reverse;
    }
    .birthday-celebration-confetti.is-delayed::before,
    .birthday-celebration-confetti.is-delayed::after {
      animation-delay: 1.8s;
      opacity: .18;
    }
    @keyframes birthdayOverlayFadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    @keyframes birthdayCardPop {
      0% { opacity: 0; transform: translateY(28px) scale(.92) rotate(-1deg); }
      70% { opacity: 1; transform: translateY(-4px) scale(1.01) rotate(.3deg); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes birthdayConfettiFloat {
      0% { transform: translateY(18px); }
      50% { transform: translateY(-8px); }
      100% { transform: translateY(18px); }
    }
    @keyframes birthdayBalloonRise {
      0% { transform: translate3d(0, 105vh, 0); }
      100% { transform: translate3d(0, -130vh, 0); }
    }
    @keyframes birthdayBalloonSway {
      0%, 100% { margin-left: 0; }
      50% { margin-left: 18px; }
    }
    @keyframes birthdaySparkleFloat {
      0%, 100% { transform: translateY(0) scale(1); opacity: .75; }
      50% { transform: translateY(-8px) scale(1.2); opacity: 1; }
    }
  `;
  document.head.appendChild(style);
}

function showBirthdayCelebrationOverlay(displayName, { onDismiss } = {}) {
  ensureBirthdayCelebrationStyles();

  const existing = document.getElementById('birthdayCelebrationOverlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'birthdayCelebrationOverlay';
  overlay.className = 'birthday-celebration-overlay';
  overlay.innerHTML = `
    <div class="birthday-celebration-sky" aria-hidden="true">
      <span class="birthday-celebration-balloon is-blue" style="left:6%; --balloon-size:90px; --delay:-1s; --rise-duration:15s; --sway-duration:4.6s;"></span>
      <span class="birthday-celebration-balloon is-lime" style="left:14%; --balloon-size:74px; --delay:-7s; --rise-duration:18s; --sway-duration:5.2s;"></span>
      <span class="birthday-celebration-balloon is-coral" style="left:22%; --balloon-size:106px; --delay:-3s; --rise-duration:17s; --sway-duration:4.9s;"></span>
      <span class="birthday-celebration-balloon is-soft is-blush" style="left:31%; --balloon-size:68px; --delay:-11s; --rise-duration:20s; --sway-duration:5.8s;"></span>
      <span class="birthday-celebration-balloon is-blue" style="left:41%; --balloon-size:82px; --delay:-5s; --rise-duration:16s; --sway-duration:4.7s;"></span>
      <span class="birthday-celebration-balloon is-lime" style="left:53%; --balloon-size:118px; --delay:-9s; --rise-duration:19s; --sway-duration:6s;"></span>
      <span class="birthday-celebration-balloon is-coral" style="left:64%; --balloon-size:78px; --delay:-14s; --rise-duration:18s; --sway-duration:5.1s;"></span>
      <span class="birthday-celebration-balloon is-soft is-blue" style="left:74%; --balloon-size:66px; --delay:-2s; --rise-duration:21s; --sway-duration:6.2s;"></span>
      <span class="birthday-celebration-balloon is-blush" style="left:84%; --balloon-size:98px; --delay:-12s; --rise-duration:17s; --sway-duration:5.4s;"></span>
      <span class="birthday-celebration-balloon is-lime" style="left:92%; --balloon-size:72px; --delay:-6s; --rise-duration:20s; --sway-duration:6s;"></span>
    </div>
    <div class="birthday-celebration-card" role="dialog" aria-modal="true" aria-label="Birthday celebration">
      <div class="birthday-celebration-confetti"></div>
      <div class="birthday-celebration-confetti is-delayed"></div>
      <span class="birthday-celebration-sparkle is-one"></span>
      <span class="birthday-celebration-sparkle is-two"></span>
      <span class="birthday-celebration-sparkle is-three"></span>
      <div class="birthday-celebration-topline" aria-hidden="true">
        <span class="birthday-celebration-badge">Happy Birthday</span>
      </div>
      <h2 class="birthday-celebration-title">${escapeHtml(displayName ? `${displayName}, this one is for you.` : 'Today is worth celebrating.')}</h2>
      <p class="birthday-celebration-copy">Wishing you a day full of wins, good energy, sweet moments and a little extra Vintti magic.</p>
      <button type="button" class="birthday-celebration-dismiss">Start the day</button>
    </div>
  `;

  const dismiss = () => {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    if (typeof onDismiss === 'function') {
      try { onDismiss(); } catch (error) { console.warn('Birthday dismiss callback failed:', error); }
    }
  };

  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) dismiss();
  });
  overlay.querySelector('.birthday-celebration-dismiss')?.addEventListener('click', dismiss);

  document.body.appendChild(overlay);
}

async function maybeShowBirthdayCelebration({ email, fallbackName = '', delayMs = 0, onDismiss = null } = {}) {
  if (birthdayCelebrationShownInSession) return false;

  const normalizedEmail = String(email || getCurrentUserEmail() || '').trim().toLowerCase();
  if (!normalizedEmail) return false;

  const user = await getCurrentUserProfileForBirthday(normalizedEmail);
  if (!user?.fecha_nacimiento || !isBirthdayToday(user.fecha_nacimiento)) return false;

  const userId = user.user_id ?? localStorage.getItem('user_id') ?? 'unknown';
  if (alreadySawBirthdayCelebration(userId)) return false;

  birthdayCelebrationShownInSession = true;
  markBirthdayCelebrationSeen(userId);

  const displayName = String(user.nickname || fallbackName || user.user_name || '').trim();
  window.setTimeout(() => showBirthdayCelebrationOverlay(displayName, { onDismiss }), Math.max(0, Number(delayMs) || 0));
  return true;
}

window.maybeShowBirthdayCelebration = maybeShowBirthdayCelebration;

function queueMonthlyMoodRecap({ delayMs = 0, force = false } = {}) {
  if (typeof window.maybeShowMonthlyMoodRecap !== 'function') return Promise.resolve(false);
  return window.maybeShowMonthlyMoodRecap({ delayMs, force }).catch((error) => {
    console.warn('Monthly mood recap failed:', error);
    return false;
  });
}

const _plainTextParser = document.createElement('div');
function htmlToPlainText(value) {
  if (value === null || value === undefined) return '';
  _plainTextParser.innerHTML = value;
  const text = _plainTextParser.textContent || _plainTextParser.innerText || '';
  _plainTextParser.textContent = '';
  return text;
}

function escapeAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '&#10;');
}

function normalizeDateOnly(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const copy = new Date(value.getTime());
    copy.setHours(0, 0, 0, 0);
    return copy;
  }
  const raw = String(value || '').trim();
  if (!raw) return null;
  // ISO (con o sin hora): el día calendario son los primeros 10 caracteres.
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  // Flask manda las fechas como "Sun, 14 Sep 2026 00:00:00 GMT" (medianoche UTC):
  // pasarlas a hora local las corre al día anterior en Argentina. Se toma el día UTC.
  if (/ GMT$/.test(raw)) {
    const utc = new Date(raw);
    if (Number.isNaN(utc.getTime())) return null;
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }
  const parsed = raw.length <= 10 ? new Date(`${raw}T00:00:00`) : new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setHours(0, 0, 0, 0);
  return parsed;
}

function toIsoDate(value) {
  const d = normalizeDateOnly(value);
  if (!d) return '';
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getOpportunityReferenceDate(opp) {
  if (!opp || typeof opp !== 'object') return '';
  const candidates = [
    opp._sort_date,
    opp.latest_sourcing_date,
    opp.nda_signature_or_start_date,
    opp.opp_close_date,
  ];
  for (const candidate of candidates) {
    const iso = toIsoDate(candidate);
    if (iso) return iso;
  }
  return '';
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let text = value;
  if (typeof value === 'object') {
    try {
      text = JSON.stringify(value);
    } catch (err) {
      text = String(value);
    }
  }
  const clean = String(text);
  if (/[",\n]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

function downloadTextFile(filename, content, mimeType = 'text/plain;charset=utf-8;') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function fetchOpportunityBatchSourcingDates() {
  const res = await fetch(`${API_BASE}/opportunities/batch-sourcing-dates`, {
    credentials: 'include'
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`batch-sourcing-dates failed ${res.status}: ${text}`);
  }

  const rows = await res.json();
  const grouped = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const key = String(row?.opportunity_id || '');
    if (!key) return;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  });
  return grouped;
}

function hydrateClosedLostMotives(opportunities) {
  if (!Array.isArray(opportunities) || opportunities.length === 0) return;
  const pendingIds = opportunities
    .filter((opp) => String(opp?.opp_stage || '').trim() === 'Closed Lost')
    .filter((opp) => !String(opp?.motive_close_lost || '').trim())
    .map((opp) => String(opp?.opportunity_id || '').trim())
    .filter(Boolean);

  if (!pendingIds.length) return;

  Promise.all(pendingIds.map(async (id) => {
    try {
      const res = await fetch(`${API_BASE}/opportunities/${encodeURIComponent(id)}`, { credentials: 'include' });
      if (!res.ok) return;
      const fullOpp = await res.json();
      const target = opportunities.find((opp) => String(opp?.opportunity_id || '') === id);
      if (!target) return;
      if (fullOpp && typeof fullOpp === 'object') {
        Object.assign(target, fullOpp);
      }
    } catch (err) {
      console.warn('Unable to hydrate closed lost motive for opp', id, err);
    }
  })).catch(() => {});
}
// --- Email cuando se asigna / cambia HR Lead en una oportunidad ---
async function sendHRLeadAssignmentEmail(opportunityId, hrEmail) {
  try {
    const cleanEmail = String(hrEmail || '').toLowerCase().trim();
    if (!cleanEmail) {
      console.warn('⚠️ No HR Lead email to notify for opp', opportunityId);
      return;
    }

    // 1) Traer detalles de la oportunidad
    const r = await fetch(`${API_BASE}/opportunities/${opportunityId}`, { 
      credentials: 'include' 
    });
    if (!r.ok) throw new Error(`GET opp ${opportunityId} failed ${r.status}`);
    const opp = await r.json();

    // 2) Resolver client_name desde accounts
    const clientName = await resolveAccountName(opp);
    const position   = opp.opp_position_name || 'Role';
    const model      = opp.opp_model || '';

    // 3) Subject info de client & position
    const subject = `You’ve been assigned a new search – ${clientName} | ${position}`;

    // Por si quieres usar escapeHtml del helper global
    const esc = s => String(s || '').replace(/[&<>"]/g, ch => (
      {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]
    ));

    // 4) Cuerpo en HTML, amigable y cute
    const htmlBody = `
<div style="font-family: Inter, Arial, sans-serif; font-size: 14px; color: #222; line-height: 1.6;">
  <p>Hi there 💕</p>

  <p>
    You’ve just been assigned a brand new search in Vintti Hub – how exciting! ✨
  </p>

  <p style="margin: 12px 0;">
    <strong>Client:</strong> ${esc(clientName)}<br/>
    <strong>Position:</strong> ${esc(position)}<br/>
    <strong>Model:</strong> ${esc(model)}
  </p>

  <p>
    You’re going to do amazing on this one – as always. 🌸<br/>
  </p>

  <p style="margin-top: 16px; font-size: 12px; color: #777;">
    - Vintti Hub
  </p>
</div>
    `.trim();

    // 5) Enviar email a HR Lead + Angie
    const payload = {
      to: [cleanEmail]
        .filter((v, i, arr) => v && arr.indexOf(v) === i),
      subject,
      body: htmlBody,
      body_html: htmlBody,
      content_type: 'text/html',
      html: true
    };

    const res = await fetch(`${API_BASE}/send_email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`send_email failed ${res.status}: ${errText}`);
    }

    console.info('✅ HR Lead assignment email sent to', cleanEmail, 'for opp', opportunityId);
  } catch (err) {
    console.error('❌ Failed to send HR Lead assignment email:', err);
  }
}

//const API_BASE = "https://7m6mw95m8y.us-east-2.awsapprunner.com";
const API_BASE =
  (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    ? 'http://127.0.0.1:5000'
    : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';

// const batchCountCache = new Map();

const candidatesCountCache = new Map();
const interviewedCountCache = new Map();

// function requestBatchCount(opportunityId) {
//   if (!opportunityId) return Promise.resolve(null);
//   if (!batchCountCache.has(opportunityId)) {
//     const promise = fetch(`${API_BASE}/opportunities/${encodeURIComponent(opportunityId)}/batches`)
//       .then((res) => (res.ok ? res.json() : []))
//       .then((rows) => (Array.isArray(rows) ? rows.length : null))
//       .catch((err) => {
//         console.error('Error fetching batches for opportunity', opportunityId, err);
//         return null;
//       });
//     batchCountCache.set(opportunityId, promise);
//   }
//   return batchCountCache.get(opportunityId);
// }

// Los dos counts de TODAS las filas en un solo request.
// Antes cada fila pedía los suyos por separado: con la tabla llena eran ~1.400
// requests, cada uno abriendo su propia conexión a RDS (max_connections = 81).
// Mismo patrón que /opportunities/batch-sourcing-dates.
let countsBulkPromise = null;

function loadCountsBulk() {
  if (countsBulkPromise) return countsBulkPromise;

  countsBulkPromise = fetch(`${API_BASE}/opportunities/counts`, { credentials: 'include' })
    .then(res => {
      if (!res.ok) throw new Error(`GET /opportunities/counts ${res.status}`);
      return res.json();
    })
    .then(rows => {
      const map = new Map();
      (Array.isArray(rows) ? rows : []).forEach(row => {
        map.set(String(row.opportunity_id), {
          candidates_count: Number(row.candidates_count || 0),
          interviewed_count: Number(row.interviewed_count || 0)
        });
      });
      return map;
    })
    .catch(err => {
      // Backend sin el endpoint todavía (o caído): cada celda vuelve a pedir lo
      // suyo. Es el comportamiento viejo, lento pero funcional.
      console.warn('Bulk counts no disponible, volviendo a pedir de a uno:', err);
      return null;
    });

  return countsBulkPromise;
}

// Las opps sin batches no vienen en el bulk: son 0, igual que devolvía el
// endpoint de a uno.
function countFromBulk(map, opportunityId, field) {
  const row = map.get(String(opportunityId));
  return row ? row[field] : 0;
}

function fetchSingleCount(opportunityId, path, field) {
  return fetch(`${API_BASE}/opportunities/${encodeURIComponent(opportunityId)}/${path}`)
    .then(res => res.ok ? res.json() : {})
    .then(data => Number(data[field] || 0))
    .catch(err => {
      console.error(`Error fetching ${field}`, err);
      return 0;
    });
}

function requestCandidatesCount(opportunityId) {
  if (!opportunityId) return Promise.resolve(0);

  if (!candidatesCountCache.has(opportunityId)) {
    const promise = loadCountsBulk().then(map => map
      ? countFromBulk(map, opportunityId, 'candidates_count')
      : fetchSingleCount(opportunityId, 'candidates_count', 'candidates_count'));

    candidatesCountCache.set(opportunityId, promise);
  }

  return candidatesCountCache.get(opportunityId);
}

function requestInterviewedCount(opportunityId) {
  if (!opportunityId) return Promise.resolve(0);

  if (!interviewedCountCache.has(opportunityId)) {
    const promise = loadCountsBulk().then(map => map
      ? countFromBulk(map, opportunityId, 'interviewed_count')
      : fetchSingleCount(opportunityId, 'interviewed_count', 'interviewed_count'));

    interviewedCountCache.set(opportunityId, promise);
  }

  return interviewedCountCache.get(opportunityId);
}


async function hydrateCandidatesCountCell(opportunityId, cell) {
  if (!cell) return;

  if (!opportunityId) {
    cell.textContent = '—';
    cell.removeAttribute('data-candidates-count');
    return;
  }

  cell.textContent = '…';

  const count = await requestCandidatesCount(opportunityId);

  if (typeof count === 'number') {
    cell.textContent = String(count);
    cell.dataset.candidatesCount = String(count);
  } else {
    cell.textContent = '—';
    cell.removeAttribute('data-candidates-count');
  }
}

async function hydrateInterviewedCountCell(opportunityId, cell) {
  if (!cell) return;

  if (!opportunityId) {
    cell.textContent = '—';
    cell.removeAttribute('data-interviewed-count');
    return;
  }

  cell.textContent = '…';

  const count = await requestInterviewedCount(opportunityId);

  if (typeof count === 'number') {
    cell.textContent = String(count);
    cell.dataset.interviewedCount = String(count);
  } else {
    cell.textContent = '—';
    cell.removeAttribute('data-interviewed-count');
  }
}

// async function hydrateBatchCountCell(opportunityId, cell) {
//   if (!cell) return;
//   if (!opportunityId) {
//     cell.textContent = '—';
//     cell.removeAttribute('data-batch-count');
//     return;
//   }
//   cell.textContent = '…';
//   const count = await requestBatchCount(opportunityId);
//   if (typeof count === 'number') {
//     cell.textContent = count;
//     cell.dataset.batchCount = count;
//   } else {
//     cell.textContent = '—';
//     cell.removeAttribute('data-batch-count');
//   }
// }

// Try to get user_id from storage; if missing, resolve by email and cache it
// Usa getCurrentUserId({force:true}) para ignorar cache.
async function getCurrentUserId({ force = false } = {}) {
  const email = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '')
    .toLowerCase()
    .trim();

  // invalida cache si cambió el email o si piden "force"
  const cachedUid = localStorage.getItem('user_id');
  const cachedOwner = localStorage.getItem('user_id_owner_email');
  if (force || (cachedOwner && cachedOwner !== email)) {
    localStorage.removeItem('user_id');
  }

  // 1) ¿Sigue habiendo cache válido?
  const cached = localStorage.getItem('user_id');
  console.debug('[uid] cached:', cached, '(owner:', localStorage.getItem('user_id_owner_email'), ')');
  if (cached) return Number(cached);

  if (!email) {
    console.warn('[uid] No email available to resolve user_id');
    return null;
  }

  // 2) Fast path: /users?email=
  try {
    const fast = await fetch(`${API_BASE}/users?email=${encodeURIComponent(email)}`);
    console.debug('[uid] /users?email status:', fast.status);
    if (fast.ok) {
      const arr = await fast.json(); // [] o [ { user_id, email_vintti, ... } ]
      const hit = Array.isArray(arr) ? arr.find(u => (u.email_vintti || '').toLowerCase() === email) : null;
      console.debug('[uid] hit (by email):', hit?.user_id);
      if (hit?.user_id != null) {
        localStorage.setItem('user_id', String(hit.user_id));
        localStorage.setItem('user_id_owner_email', email);
        return Number(hit.user_id);
      }
    }
  } catch (e) {
    console.debug('users?email lookup failed (will try full list):', e);
  }

  // 3) Fallback: /users (full) y match por email
  try {
    const res = await fetch(API_BASE + '/users');
    console.debug('[uid] /users status:', res.status);
    if (!res.ok) return null;
    const users = await res.json();
    const me = (users || []).find(u => String(u.email_vintti || '').toLowerCase() === email);
    console.debug('[uid] hit (by full list):', me?.user_id);
    if (me?.user_id != null) {
      localStorage.setItem('user_id', String(me.user_id));
      localStorage.setItem('user_id_owner_email', email);
      return Number(me.user_id);
    }
  } catch (e) {
    console.error('Could not resolve current user_id:', e);
  }
  return null;
}
window.getCurrentUserId = getCurrentUserId;
// ——— API helper que SIEMPRE intenta enviar el usuario ———
async function api(path, opts = {}) {
  const uid = await window.getCurrentUserId(); // puede ser null
  const url = `${API_BASE}${path}`;

  // 1) Intento con cookie + header X-User-Id si lo tengo
  let headers = { ...(opts.headers || {}) };
  if (uid != null) headers['X-User-Id'] = String(uid);

  let r = await fetch(url, {
    ...opts,
    headers,
    credentials: 'include'
  });

  // 2) Si el backend/proxy quitó headers o hay 401, reintenta con ?user_id=
  if (r.status === 401 && uid != null) {
    const sep = url.includes('?') ? '&' : '?';
    const urlWithQuery = `${url}${sep}user_id=${encodeURIComponent(uid)}`;
    r = await fetch(urlWithQuery, {
      ...opts,
      credentials: 'include'
    });
  }

  return r;
}
window.api = api;

async function logOpportunityTrack(buttonId, page = 'opp principal') {
  if (!buttonId) return;
  try {
    const userId = await getCurrentUserId();
    if (userId == null) return;
    await fetch(`${API_BASE}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, button: String(buttonId), page: String(page) }),
      credentials: 'include'
    });
  } catch (err) {
    console.debug('Track log failed:', err);
  }
}

function trackIdFromEl(el, fallback) {
  return el?.id || el?.getAttribute('data-track-id') || fallback || '';
}
// ——— Helpers de nombre/escape ———
function escapeHtml(s){
  return String(s || '').replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));
}

function prettyNameFromEmail(email, fallback = 'Assign HR Lead') {
  const local = String(email || '').split('@')[0];
  if (!local) return fallback;
  const cleaned = local.replace(/[_\-.]+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.split(/\s+/).map(part => part ? part[0].toUpperCase() + part.slice(1) : '').join(' ') || fallback;
}

function displayNameForHR(email){
  const key = String(email||'').toLowerCase();
  if (!key) return 'Assign HR Lead';
  if (HIDDEN_HR_FILTER_EMAILS.has(key)) return 'Assign HR Lead';
  const directoryName = (window.userDirectoryByEmail || {})[key];
  if (directoryName) return directoryName;
  const u = (window.allowedHRUsers||[]).find(x => String(x.email_vintti||'').toLowerCase() === key);
  if (u?.user_name) return u.user_name;
  return prettyNameFromEmail(email, 'Assign HR Lead');
}

function displayNameForSales(value){
  const key = String(value||'').toLowerCase();

  // 1) Si viene email -> busca por email
  let u = (window.allowedSalesUsers||[]).find(x => String(x.email_vintti||'').toLowerCase() === key);
  if (u?.user_name) return u.user_name;

  // 2) Si viene nombre -> busca por nombre
  u = (window.allowedSalesUsers||[]).find(x => String(x.user_name||'').toLowerCase() === key);
  if (u?.user_name) return u.user_name;

  // 3) Fallback heurístico legacy
  if (key.includes('bahia'))   return 'Bahía';
  if (key.includes('lara'))    return 'Lara';
  if (key.includes('agustin')) return 'Agustín';
  if (key.includes('mariano')) return 'Mariano';
  if (key.includes('mia'))     return 'Mia Cavanagh';

  // 4) Último recurso
  return String(value||'Unassigned');
}

const HIDDEN_HR_FILTER_EMAILS = new Set([
  'bahia@vintti.com',
  'sol@vintti.com',
  'agustin@vintti.com',
  'agustina.barbero@vintti.com',
  'agustina.ferrari@vintti.com',
  'pilar.fernandez@vintti.com',
].map((email) => email.toLowerCase()));

const SALES_ALLOWED_EMAILS = new Set([
  'agustin@vintti.com',
  'bahia@vintti.com',
  'lara@vintti.com',
  'mariano@vintti.com',
  'mia@vintti.com',
].map((email) => email.toLowerCase()));

const SALES_ALLOWED_NAME_OVERRIDES = new Map([
  ['agustin@vintti.com', 'Agustín'],
  ['bahia@vintti.com', 'Bahía'],
  ['lara@vintti.com', 'Lara'],
  ['mariano@vintti.com', 'Mariano'],
  ['mia@vintti.com', 'Mia Cavanagh'],
]);

function buildDefaultSalesUsers() {
  return Array.from(SALES_ALLOWED_EMAILS)
    .map((email) => ({
      user_id: null,
      user_name: SALES_ALLOWED_NAME_OVERRIDES.get(email) || prettyNameFromEmail(email, email),
      email_vintti: email,
    }))
    .sort((a, b) => (a.user_name || '').localeCompare(b.user_name || ''));
}
window.allowedSalesUsers = (window.allowedSalesUsers && window.allowedSalesUsers.length)
  ? window.allowedSalesUsers
  : buildDefaultSalesUsers();
window.allowedHRUsers = window.allowedHRUsers || [];
window.userDirectoryByEmail = window.userDirectoryByEmail || {};
let roleDirectoryPromise = null;

function normalizeRoleDirectory(users) {
  const deduped = [];
  const seen = new Set();
  (Array.isArray(users) ? users : []).forEach(user => {
    const email = String(user?.email_vintti || '').trim().toLowerCase();
    if (!email || seen.has(email)) return;
    seen.add(email);
    if (typeof window.rememberUserAvatar === 'function') {
      window.rememberUserAvatar({
        avatar_url: user?.avatar_url || '',
        email_vintti: email,
        user_id: user?.user_id ?? null
      });
    }
    deduped.push({
      user_id: user.user_id,
      user_name: user.user_name || user.email_vintti || email,
      email_vintti: email,
      avatar_url: user?.avatar_url || null
    });
  });
  deduped.sort((a, b) => (a.user_name || '').localeCompare(b.user_name || ''));
  return deduped;
}

function buildUserDirectoryMap(users) {
  const map = {};
  (Array.isArray(users) ? users : []).forEach((user) => {
    const email = String(user?.email_vintti || '').trim().toLowerCase();
    if (!email || map[email]) return;
    if (user?.user_name) map[email] = user.user_name;
  });
  return map;
}

function ensureSalesUser(email, users = []) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return;
  const existing = (window.allowedSalesUsers || []).some(
    (user) => String(user.email_vintti || '').trim().toLowerCase() === normalizedEmail
  );
  if (existing) return;

  const directoryUser = (Array.isArray(users) ? users : []).find(
    (user) => String(user?.email_vintti || '').trim().toLowerCase() === normalizedEmail
  );
  window.allowedSalesUsers.push({
    user_id: directoryUser?.user_id || null,
    user_name: directoryUser?.user_name || SALES_ALLOWED_NAME_OVERRIDES.get(normalizedEmail) || prettyNameFromEmail(normalizedEmail, normalizedEmail),
    email_vintti: normalizedEmail
  });
  window.allowedSalesUsers.sort((a, b) => (a.user_name || '').localeCompare(b.user_name || ''));
}

async function fetchRoleDirectories() {
  const [hrRes, salesRes, usersRes] = await Promise.all([
    fetch(`${API_BASE}/users/recruiters`, { credentials: 'include' }),
    fetch(`${API_BASE}/users/sales-leads`, { credentials: 'include' }),
    fetch(`${API_BASE}/users`, { credentials: 'include' }),
  ]);
  if (!hrRes.ok) throw new Error(`Recruiter directory failed: ${hrRes.status}`);
  if (!salesRes.ok) throw new Error(`Sales directory failed: ${salesRes.status}`);
  if (!usersRes.ok) throw new Error(`Users directory failed: ${usersRes.status}`);
  const [hrData, salesData, usersData] = await Promise.all([hrRes.json(), salesRes.json(), usersRes.json()]);
  (Array.isArray(usersData) ? usersData : []).forEach((user) => {
    const email = String(user?.email_vintti || '').trim().toLowerCase();
    if (email && typeof window.rememberUserAvatar === 'function') {
      window.rememberUserAvatar({
        avatar_url: user?.avatar_url || '',
        email_vintti: email,
        user_id: user?.user_id ?? null
      });
    }
  });
  window.allowedHRUsers = normalizeRoleDirectory(hrData);
  window.allowedSalesUsers = normalizeRoleDirectory(salesData);
  window.userDirectoryByEmail = buildUserDirectoryMap(usersData);

  if (!window.allowedSalesUsers.length) {
    const fallbackFromUsers = (Array.isArray(usersData) ? usersData : []).filter((user) => {
      const email = String(user?.email_vintti || '').trim().toLowerCase();
      return email && SALES_ALLOWED_EMAILS.has(email);
    });
    if (fallbackFromUsers.length) {
      window.allowedSalesUsers = normalizeRoleDirectory(fallbackFromUsers);
    } else {
      window.allowedSalesUsers = buildDefaultSalesUsers();
    }
  }
  ensureSalesUser('mia@vintti.com', usersData);
}

function ensureRoleDirectoryPromise() {
  if (!roleDirectoryPromise) {
    roleDirectoryPromise = fetchRoleDirectories().catch(err => {
      console.error('Error loading role directories:', err);
      throw err;
    });
  }
  return roleDirectoryPromise;
}

async function ensureRoleDirectoriesLoaded() {
  if ((window.allowedHRUsers?.length || 0) && (window.allowedSalesUsers?.length || 0)) return;
  await ensureRoleDirectoryPromise();
}

ensureRoleDirectoryPromise();

window.generateSalesOptions = function generateSalesOptions(currentValue) {
  const normalized = String(currentValue || '').trim().toLowerCase();
  const allowedEmails = new Set((window.allowedSalesUsers || []).map(u => u.email_vintti));
  const isKnown = !!normalized && allowedEmails.has(normalized);

  let html = `<option disabled ${isKnown ? '' : 'selected'}>Assign Sales Lead</option>`;
  (window.allowedSalesUsers || []).forEach(user => {
    const email = user.email_vintti;
    const selected = (isKnown && email === normalized) ? 'selected' : '';
    html += `<option value="${email}" ${selected}>${escapeHtml(user.user_name)}</option>`;
  });
  return html;
};

window.generateHROptions = function generateHROptions(currentValue) {
  const normalized = String(currentValue || '').trim().toLowerCase();
  const visibleHrUsers = (window.allowedHRUsers || []).filter((user) => !HIDDEN_HR_FILTER_EMAILS.has(user.email_vintti));
  const allowedEmails = new Set(visibleHrUsers.map((u) => u.email_vintti));
  const isKnown = !!normalized && allowedEmails.has(normalized);
  const isHiddenSelection = !!normalized && HIDDEN_HR_FILTER_EMAILS.has(normalized);

  const shouldSelectDefault = !isKnown && (!normalized || isHiddenSelection);
  let html = `<option value="" ${shouldSelectDefault ? 'selected' : ''}>Assign HR Lead</option>`;
  visibleHrUsers.forEach((user) => {
    const email = user.email_vintti;
    const selected = normalized && email === normalized ? 'selected' : '';
    html += `<option value="${email}" ${selected}>${escapeHtml(user.user_name)}</option>`;
  });

  if (normalized && !isKnown && !isHiddenSelection) {
    const fallbackLabel = displayNameForHR(normalized) || prettyNameFromEmail(normalized);
    if (fallbackLabel && fallbackLabel !== 'Assign HR Lead') {
      html += `<option value="${normalized}" selected>${escapeHtml(fallbackLabel)}</option>`;
    }
  }
  return html;
};

document.addEventListener('DOMContentLoaded', () => {
  // --- Replacement UI wiring ---
    const el = document.getElementById('click-sound');
  el?.load();
const oppTypeSelect = document.getElementById('opp_type');
const replacementFields = document.getElementById('replacementFields');
const replacementCandidateInput = document.getElementById('replacementCandidate');
const replacementCandidatesList  = document.getElementById('replacementCandidates');
const replacementEndDateInput    = document.getElementById('replacementEndDate');

function toggleReplacementFields() {
  const isReplacement = oppTypeSelect && oppTypeSelect.value === 'Replacement';
  if (replacementFields) replacementFields.style.display = isReplacement ? 'block' : 'none';
  if (!isReplacement) {
    if (replacementCandidateInput) replacementCandidateInput.value = '';
    if (replacementEndDateInput) replacementEndDateInput.value = '';
  }
}
oppTypeSelect?.addEventListener('change', toggleReplacementFields);
toggleReplacementFields();

// Small debounce helper
function debounce(fn, wait = 250) {
  let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
}

// Live search against /candidates?search=
replacementCandidateInput?.addEventListener('input', debounce(async (e) => {
  const q = e.target.value.trim();
  if (q.length < 2) return; // avoid spam
  try {
    const res = await fetch(`${API_BASE}/candidates?search=${encodeURIComponent(q)}`);
    const items = await res.json();
    replacementCandidatesList.innerHTML = '';
    items.forEach(({ candidate_id, name }) => {
      const opt = document.createElement('option');
      opt.value = `${candidate_id} - ${name}`;
      replacementCandidatesList.appendChild(opt);
    });
  } catch (err) {
    console.error('Error searching candidates:', err);
  }
}, 250));

function getReplacementCandidateId() {
  if (!replacementCandidateInput?.value) return null;
  const idStr = replacementCandidateInput.value.split(' - ')[0];
  const id = parseInt(idStr, 10);
  return Number.isInteger(id) ? id : null;
}

/* =========================
   10) Sidebar toggle with memory
   ========================= */

(() => {
  const sidebarToggleBtn = document.getElementById('sidebarToggle');
  const sidebarToggleIcon = document.getElementById('sidebarToggleIcon');
  const sidebarEl = document.querySelector('.sidebar');
  const mainContentEl = document.querySelector('.main-content');
  if (!sidebarToggleBtn || !sidebarToggleIcon || !sidebarEl || !mainContentEl) return;

  const isSidebarHidden = localStorage.getItem('sidebarHidden') === 'true';
  if (isSidebarHidden) {
    sidebarEl.classList.add('custom-sidebar-hidden');
    mainContentEl.classList.add('custom-main-expanded');
    sidebarToggleIcon.classList.remove('fa-chevron-left');
    sidebarToggleIcon.classList.add('fa-chevron-right');
    sidebarToggleBtn.style.left = '12px';
  } else {
    sidebarToggleBtn.style.left = '220px';
  }

  sidebarToggleBtn.addEventListener('click', () => {
    const hidden = sidebarEl.classList.toggle('custom-sidebar-hidden');
    mainContentEl.classList.toggle('custom-main-expanded', hidden);
    sidebarToggleIcon.classList.toggle('fa-chevron-left', !hidden);
    sidebarToggleIcon.classList.toggle('fa-chevron-right', hidden);
    sidebarToggleBtn.style.left = hidden ? '12px' : '220px';
    localStorage.setItem('sidebarHidden', hidden);
  });
})();


function setupFilterToggle(header, targetIdOverride) {
  if (!header || header.dataset.filterToggleBound === 'true') return;
  const targetId = targetIdOverride || header.getAttribute('data-target');
  if (!targetId) return;
  const icon = header.querySelector('i');

  function toggle() {
    const target = document.getElementById(targetId);
    if (!target) return;
    const isHidden = target.classList.toggle('hidden');
    if (icon) {
      icon.classList.toggle('rotate-up', !isHidden);
    }
  }

  header.addEventListener('click', toggle);
  const button = header.querySelector('button');
  if (button) {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      toggle();
    });
  }
  header.dataset.filterToggleBound = 'true';
}

document.querySelectorAll('.filter-header').forEach((header) => setupFilterToggle(header));
  const toggleButton = document.getElementById('toggleFilters');
  const filtersCard = document.getElementById('filtersCard');

  if (toggleButton && filtersCard) {
    toggleButton.addEventListener('click', () => {
      const isExpanded = filtersCard.classList.contains('expanded');
      filtersCard.classList.toggle('expanded', !isExpanded);
      filtersCard.classList.toggle('hidden', isExpanded);
      toggleButton.textContent = isExpanded ? '🔍 Filters' : '✖ Close Filters';
    });
  }
  const onOppPage = !!document.getElementById('opportunityTableBody');
  if (onOppPage) {
  fetch(API_BASE + '/opportunities/light')
    .then(response => response.json())
    .then(async data => {

      const tbody = document.getElementById('opportunityTableBody');
      tbody.innerHTML = '';
      // 🔄 Enriquecer con latest_sourcing_date solo para oportunidades en 'Sourcing'
      await Promise.all(data.map(async opp => {
        if (opp.opp_stage === 'Sourcing') {
          try {
            const res = await fetch(`${API_BASE}/opportunities/${opp.opportunity_id}/latest_sourcing_date`);
            const result = await res.json();
            if (result.latest_sourcing_date) {
              opp.latest_sourcing_date = result.latest_sourcing_date;
            }
          } catch (err) {
            console.error(`Error fetching sourcing date for opp ${opp.opportunity_id}`, err);
          }
        }
      }));
      hydrateClosedLostMotives(data);
      // ✅ Precalcular días para ordenar Sourcing
      const today = new Date();
      for (const opp of data) {
        if (opp.opp_stage === 'Sourcing') {
          const ref = opp.latest_sourcing_date || opp.nda_signature_or_start_date || null;
          if (ref) {
            const d = new Date(ref);
            opp._days_since_batch = Math.ceil((today - d) / (1000 * 60 * 60 * 24)) - 1;
          } else {
            opp._days_since_batch = null; // sin fecha aún
          }
        }
      }

      if (!Array.isArray(data) || data.length === 0) {
        tbody.innerHTML = '<tr><td colspan="12">No data available</td></tr>';
        return;
      }

    // 👇 Orden de etapas personalizado
    const stageOrder = STAGE_ORDER_PRIORITY;

    // 👇 Agrupar oportunidades por stage
    const grouped = {};
    data.forEach(opp => {
      const stage = opp.opp_stage || '—';

      // Para Sourcing: usar exclusivamente nda_signature_or_start_date
      if (stage === 'Sourcing') {
        opp._sort_date = opp.nda_signature_or_start_date || null;
      }

      // Para Signed / Close Win / Closed Lost: usar opp_close_date
      else if (stage === 'Signed' || stage === 'Close Win' || stage === 'Closed Lost') {
        opp._sort_date = opp.opp_close_date || null;
      }

      // Otros stages: usar nda_signature_or_start_date como respaldo
      else {
        opp._sort_date = opp.nda_signature_or_start_date || null;
      }

      if (!grouped[stage]) grouped[stage] = [];
      grouped[stage].push(opp);
    });


    // 👇 Vaciar tbody
    tbody.innerHTML = '';
    // Ordenar internamente cada grupo por la fecha relevante
    Object.keys(grouped).forEach(stage => {
      grouped[stage].sort((a, b) => {
        if (stage === 'Sourcing') {
          const A = (typeof a._days_since_batch === 'number') ? a._days_since_batch : -Infinity;
          const B = (typeof b._days_since_batch === 'number') ? b._days_since_batch : -Infinity;
          return B - A; // 👈 mayor a menor por Days Since Batch
        }
        // 🔁 el resto queda con tu lógica por fecha
        const dateA = a._sort_date ? new Date(a._sort_date) : new Date(0);
        const dateB = b._sort_date ? new Date(b._sort_date) : new Date(0);
        return dateB - dateA;
      });
    });

    // 👇 Insertar oportunidades en orden
    stageOrder.forEach(stage => {
      if (grouped[stage]) {
        grouped[stage].forEach(opp => {
          let daysAgo = '';

          // 👉 Si la opp está en Signed / Close Win / Closed Lost:
          //    Days = diferencia entre start date y close date
          if (opp.opp_stage === 'Signed' || opp.opp_stage === 'Close Win' || opp.opp_stage === 'Closed Lost') {
            if (opp.nda_signature_or_start_date && opp.opp_close_date) {
              daysAgo = calculateDaysBetween(
                opp.nda_signature_or_start_date,
                opp.opp_close_date
              );
            } else if (opp.nda_signature_or_start_date) {
              // fallback si por alguna razón no hay close_date
              daysAgo = calculateDaysAgo(opp.nda_signature_or_start_date);
            } else {
              daysAgo = '-';
            }
          }
          // 👉 Para el resto de etapas: se mantiene la lógica actual
          else if (opp.nda_signature_or_start_date) {
            daysAgo = calculateDaysAgo(opp.nda_signature_or_start_date);
          } else {
            daysAgo = '-';
          }

          const tr = document.createElement('tr');
          let daysSinceBatch = (opp.opp_stage === 'Sourcing' && typeof opp._days_since_batch === 'number')
            ? opp._days_since_batch
            : '-';

          async function fetchDaysSinceBatch(opp, tr) {
            const oppId = opp.opportunity_id;

            // 👉 celda de "Days Since Sourcing"
            const daysCell = tr.querySelector('.days-since-cell');
            if (!daysCell) return;

            try {
              // 1) Intentar usar la fecha ya enriquecida o el start_date
              let referenceDate = null;
              if (opp.latest_sourcing_date) {
                referenceDate = new Date(opp.latest_sourcing_date);
              } else if (opp.nda_signature_or_start_date) {
                referenceDate = new Date(opp.nda_signature_or_start_date);
              } else {
                // 2) Fallback: pedirla al backend
                const res = await fetch(`${API_BASE}/opportunities/${oppId}/latest_sourcing_date`);
                const result = await res.json();
                if (result.latest_sourcing_date) {
                  referenceDate = new Date(result.latest_sourcing_date);
                }
              }
              // 3) Si no hay fecha, no contamos
              if (!referenceDate) {
                colorizeSourcingCell(daysCell, null);
                return;
              }

              // 4) Calcular días (misma fórmula que usas en Days)
              const today = new Date();
              const diffTime = today - referenceDate;
              const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) - 1;

              // 5) Pintar con semáforo (verde / amarillo / rojo)
              colorizeSourcingCell(daysCell, diffDays);
            } catch (err) {
              console.error(`Error fetching sourcing date para opp ${oppId}:`, err);
            }
          }

          const isClosedLost = String(opp.opp_stage || '').trim() === 'Closed Lost';
          const commentField = isClosedLost ? 'motive_close_lost' : 'comments';
          const plainComment = htmlToPlainText(opp[commentField] || '');
          const typeLabel = opp.opp_type || '';
          tr.innerHTML = `
            <td class="vintti-ai-badge-cell">${getStageDropdown(opp.opp_stage, opp.opportunity_id)}</td>
            <td>${opp.client_name || ''}</td>
            <td>${opp.opp_position_name || ''}</td>
            <td data-type-value="${escapeAttribute(typeLabel)}">
              ${getTypeBadge(typeLabel)}
              <span class="sr-only type-label">${escapeHtml(typeLabel)}</span>
            </td>
            <td>${opp.opp_model || ''}</td>
            <td class="sales-lead-cell">${getSalesLeadCell(opp)}</td>
            <td class="hr-lead-cell">
              ${getHRLeadCell(opp)}
            </td>
            <td>
              <input
                type="text"
                class="comment-input"
                data-id="${opp.opportunity_id}"
                data-field="${commentField}"
                id="opp-comment-${opp.opportunity_id}"
                data-original-value="${escapeAttribute(plainComment)}"
                value="${escapeAttribute(plainComment)}"
              />
            </td>
            <td>${daysAgo}</td>
            <td class="days-since-cell">${daysSinceBatch}</td>
            <td class="candidates-count-cell" data-candidates-count="—">—</td>
            <td class="interviewed-count-cell" data-interviewed-count="—">—</td>

          `;
          tr.dataset.filterDate = getOpportunityReferenceDate(opp);
          tr.dataset.salesLead = String(opp.opp_sales_lead || '').toLowerCase();
          tr.dataset.vinttiAi = String(opp.vintti_ai ?? '');
          tr.dataset.vinttiInternal = String(opp.vintti_internal ?? '');
          window.Workspace?.decorateRow?.(
            tr,
            opp.vintti_ai,
            tr.querySelector('.vintti-ai-badge-cell'),
            opp.opp_sales_lead
          );

          // const batchCell = tr.querySelector('.batch-count-cell');
          // hydrateBatchCountCell(opp.opportunity_id, batchCell);
          const cCell = tr.querySelector('.candidates-count-cell');
          hydrateCandidatesCountCell(opp.opportunity_id, cCell);
          const iCell = tr.querySelector('.interviewed-count-cell');
          hydrateInterviewedCountCell(opp.opportunity_id, iCell);


          tr.querySelectorAll('td').forEach((cell, index) => {
            cell.setAttribute('data-col-index', index);
          });

          tr.addEventListener('click', (e) => {
            const td = e.target.closest('td');
            if (!td) return;
            const cellIndex = parseInt(td.getAttribute('data-col-index'), 10);
            if ([0, 5, 6, 7].includes(cellIndex)) return; // 5 = Sales Lead
            openOpportunity(opp.opportunity_id);
          });

          tbody.appendChild(tr);
          tr.style.opacity = 1;
          tr.style.animation = 'none';
            if (opp.opp_stage === 'Sourcing') {
              const daysCell = tr.querySelector('.days-since-cell');
              if (typeof opp._days_since_batch === 'number') {
                colorizeSourcingCell(daysCell, opp._days_since_batch);
              } else {
                // Sin fecha luego del enriquecimiento → usar tu fallback asíncrono existente
                fetchDaysSinceBatch(opp, tr);
              }
            }
          if (opp.opp_stage === 'Sourcing') {
            fetchDaysSinceBatch(opp, tr);
          }
        });
      }
    });
console.info("🔢 Fetched opportunities:", data.length); // justo antes de crear la tabla

const table = $('#opportunityTable').DataTable({

  responsive: true,
  pageLength: 50,                         // puedes dejar 50 por defecto…
  lengthMenu: [[50, 100, 150, -1], [50, 100, 150, 'All']], // …pero permite ver “All”
  // El info + la paginación van envueltos en .dt-sticky-footer para poder
  // fijarlos abajo del área scrolleable (ver sticky-shell.css). Antes
  // quedaban al final del scroll y había que bajar toda la tabla.
  dom: 'lrt<"dt-sticky-footer"ip>',
  ordering: false,
  columnDefs: [
    { targets: [0], width: "8%" },
    { targets: [1, 2, 3, 4, 5, 6, 8, 9, 10, 11], width: "10%" },
    { targets: 7, width: "25%" },
    {
      targets: 0,
      render: function (data, type) {
        if (type === 'filter' || type === 'sort') {
          const div = document.createElement('div');
          div.innerHTML = data;
          const select = div.querySelector('select');
          return select ? select.options[select.selectedIndex].textContent : data;
        }
        return data;
      }
    },
    {
      targets: 5,
      render: function (data, type) {
        if (type === 'filter' || type === 'sort') {
          const div = document.createElement('div');
          div.innerHTML = data;
          const hidden = div.querySelector('.sr-only');
          return hidden ? hidden.textContent : div.textContent || data;
        }
        return data;
      }
    },
    {
      targets: 6,
      render: function (data, type) {
        if (type === 'filter' || type === 'sort') {
          const div = document.createElement('div');
          div.innerHTML = data;
          const select = div.querySelector('select');
          return select ? select.options[select.selectedIndex].textContent : data;
        }
        return data;
      }
    }
  ],
  language: {
    search: "🔍 Buscar:",
    lengthMenu: "Mostrar _MENU_ registros por página",
    zeroRecords: "No se encontraron resultados",
    info: "Mostrando _START_ a _END_ de _TOTAL_ registros",
    paginate: { first: "Primero", last: "Último", next: "Siguiente", previous: "Anterior" }
  }
});
   table.search('');
 table.columns().search('');
 table.draw();
const uniqueTypes = [...new Set(
  data
    .map(d => (d.opp_type || '').trim())
    .filter(Boolean)
)].sort((a, b) => a.localeCompare(b));

window.__typeFilterState = {
  selected: new Set(uniqueTypes.map((type) => type.toLowerCase())),
};

if (!window.__typeFilterExtRegistered && $.fn?.dataTable?.ext?.search) {
  $.fn.dataTable.ext.search.push((settings, rowData, rowIndex) => {
    if (!settings?.nTable || settings.nTable.id !== 'opportunityTable') return true;
    const selection = window.__typeFilterState?.selected;
    if (!selection || selection.size === 0) return true;
    const row = settings.aoData?.[rowIndex]?.nTr;
    const cell = row?.querySelector('[data-type-value]');
    const value = String(cell?.getAttribute('data-type-value') || '')
      .trim()
      .toLowerCase();
    return selection.has(value);
  });
  window.__typeFilterExtRegistered = true;
}

// 🏷️ Filtro de workspace (Vintti / Vintti.ai / Todos) — por sales lead, a nivel
// de fila. Se construye sobre el dataset completo (no toca las opciones de los
// demás dropdowns) para no romper la resolución de nombres de HR/Sales.
if (!window.__workspaceFilterExtRegistered && $.fn?.dataTable?.ext?.search) {
  $.fn.dataTable.ext.search.push((settings, rowData, rowIndex) => {
    if (!settings?.nTable || settings.nTable.id !== 'opportunityTable') return true;
    if (!window.Workspace || typeof window.Workspace.matchRecord !== 'function') return true;
    const row = settings.aoData?.[rowIndex]?.nTr;
    const salesLead = row?.dataset?.salesLead || '';
    return window.Workspace.matchRecord(row?.dataset?.vinttiAi, row?.dataset?.vinttiInternal, salesLead);
  });
  window.__workspaceFilterExtRegistered = true;
}

window.__daysRangeFilterState = window.__daysRangeFilterState || { min: null, max: null };

if (!window.__daysRangeFilterExtRegistered && $.fn?.dataTable?.ext?.search) {
  $.fn.dataTable.ext.search.push((settings, rowData, rowIndex) => {
    if (!settings?.nTable || settings.nTable.id !== 'opportunityTable') return true;
    const range = window.__daysRangeFilterState;
    if (!range || (range.min == null && range.max == null)) return true;
    const row = settings.aoData?.[rowIndex]?.nTr;
    const cell = row?.children?.[8];
    const raw = String(cell?.textContent || '').trim();
    const value = parseInt(raw, 10);
    if (Number.isNaN(value)) return false;
    if (range.min != null && value < range.min) return false;
    if (range.max != null && value > range.max) return false;
    return true;
  });
  window.__daysRangeFilterExtRegistered = true;
}

const accountSearchInput = document.getElementById('accountSearchInput');
if (accountSearchInput) {
  accountSearchInput.addEventListener('input', () => {
    const value = accountSearchInput.value;
    table.column(1).search(value, true, false).draw(); // columna 1 = Account
  });
}

const positionSearchInput = document.getElementById('positionSearchInput');
if (positionSearchInput) {
  positionSearchInput.addEventListener('input', () => {
    const value = positionSearchInput.value;
    table.column(2).search(value, true, false).draw(); // columna 2 = Position
  });
}

function parseDaysRangeValue(value) {
  const clean = String(value || '').trim();
  if (!clean) return { min: null, max: null };
  if (clean.endsWith('+')) {
    const min = parseInt(clean.slice(0, -1), 10);
    return { min: Number.isNaN(min) ? null : min, max: null };
  }
  const parts = clean.split('-').map((part) => parseInt(part, 10));
  const min = Number.isNaN(parts[0]) ? null : parts[0];
  const max = Number.isNaN(parts[1]) ? null : parts[1];
  return { min, max };
}

const daysRangeFilter = document.getElementById('daysRangeFilter');
if (daysRangeFilter) {
  daysRangeFilter.addEventListener('change', () => {
    window.__daysRangeFilterState = parseDaysRangeValue(daysRangeFilter.value);
    table.draw();
  });
}

window.__dateRangeFilterState = window.__dateRangeFilterState || { from: null, to: null };

if (!window.__dateFromFilterExtRegistered && $.fn?.dataTable?.ext?.search) {
  $.fn.dataTable.ext.search.push((settings, rowData, rowIndex) => {
    if (!settings?.nTable || settings.nTable.id !== 'opportunityTable') return true;
    const from = window.__dateRangeFilterState?.from || null;
    const explicitTo = window.__dateRangeFilterState?.to || null;
    if (!from && !explicitTo) return true;
    const to = explicitTo || normalizeDateOnly(new Date());

    const row = settings.aoData?.[rowIndex]?.nTr;
    const rowDate = normalizeDateOnly(row?.dataset?.filterDate || '');
    if (!rowDate) return false;

    if (from && rowDate < from) return false;
    if (rowDate > to) return false;
    return true;
  });
  window.__dateFromFilterExtRegistered = true;
}

const dateFromFilter = document.getElementById('dateFromFilter');
const dateToFilter = document.getElementById('dateToFilter');

function updateDateRangeFilterState() {
  const from = normalizeDateOnly(dateFromFilter?.value || '');
  const rawTo = normalizeDateOnly(dateToFilter?.value || '');
  const today = normalizeDateOnly(new Date());
  const to = rawTo || today;

  window.__dateRangeFilterState = { from, to: rawTo };

  if (dateFromFilter) {
    dateFromFilter.max = toIsoDate(to);
  }
  if (dateToFilter) {
    dateToFilter.max = toIsoDate(today);
    dateToFilter.min = from ? toIsoDate(from) : '';
  }

  if (table?.draw) table.draw();
}

if (dateFromFilter || dateToFilter) {
  const todayIso = toIsoDate(new Date());
  if (dateFromFilter) {
    dateFromFilter.max = todayIso;
    dateFromFilter.addEventListener('change', updateDateRangeFilterState);
  }
  if (dateToFilter) {
    dateToFilter.max = todayIso;
    dateToFilter.addEventListener('change', updateDateRangeFilterState);
  }
  updateDateRangeFilterState();
}

const downloadCsvBtn = document.getElementById('downloadCsvBtn');
if (downloadCsvBtn) {
  downloadCsvBtn.addEventListener('click', async () => {
    try {
      downloadCsvBtn.disabled = true;
      downloadCsvBtn.textContent = 'Preparing CSV...';

      const filteredNodes = table.rows({ search: 'applied', order: 'applied' }).nodes().toArray();
      if (!filteredNodes.length) {
        alert('No rows available to export with the current filters.');
        return;
      }

      const opportunitiesById = new Map(
        (Array.isArray(data) ? data : []).map((opp) => [String(opp.opportunity_id), opp])
      );

      const detailedOpportunities = await Promise.all(
        filteredNodes.map(async (row) => {
          const stageSelect = row.querySelector('.stage-dropdown');
          const opportunityId = String(stageSelect?.dataset?.id || '');
          if (!opportunityId) return null;
          try {
            const res = await fetch(`${API_BASE}/opportunities/${encodeURIComponent(opportunityId)}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const detail = await res.json();
            return [opportunityId, detail];
          } catch (err) {
            console.warn(`Could not hydrate opportunity ${opportunityId} for CSV export:`, err);
            return [opportunityId, opportunitiesById.get(opportunityId) || {}];
          }
        })
      );
      const detailedOpportunitiesById = new Map(
        detailedOpportunities.filter(Boolean)
      );

      const batchSourcingByOpp = await fetchOpportunityBatchSourcingDates();

      const headers = [
        'opportunity_id',
        'stage_visible',
        'account_visible',
        'position_visible',
        'type_visible',
        'model_visible',
        'sales_lead_visible',
        'hr_lead_visible',
        'comment_visible',
        'days_visible',
        'days_since_batch_visible',
        'candidates_count_visible',
        'interviewed_count_visible',
        'motive_close_lost',
        'stage_before_closed_lost',
        'years_experience',
        'career_job_type',
        'career_years_experience',
        'career_seniority',
        'career_field',
        'career_modality',
        'matching_sourcing_date',
        'batch_presentation_date',
        'days_from_sourcing_to_batch',
        'batch_number',
        'raw_expected_fee',
        'raw_expected_revenue',
        'raw_latest_sourcing_date',
        'raw_nda_signature_or_start_date',
        'raw_opp_close_date',
      ];

      const lines = [headers.map(csvEscape).join(',')];

      filteredNodes.forEach((row) => {
        const stageSelect = row.querySelector('.stage-dropdown');
        const opportunityId = String(stageSelect?.dataset?.id || '');
        const opp = detailedOpportunitiesById.get(opportunityId) || opportunitiesById.get(opportunityId) || {};
        const batchSourcingRows = batchSourcingByOpp.get(opportunityId) || [];

        const batchRows = batchSourcingRows.length ? batchSourcingRows : [{}];

        batchRows.forEach((batchRow) => {
          const values = {
            opportunity_id: opportunityId,
            stage_visible: stageSelect?.selectedOptions?.[0]?.textContent?.trim() || '',
            account_visible: row.children?.[1]?.textContent?.trim() || '',
            position_visible: row.children?.[2]?.textContent?.trim() || '',
            type_visible: row.querySelector('[data-type-value]')?.getAttribute('data-type-value') || '',
            model_visible: row.children?.[4]?.textContent?.trim() || '',
            sales_lead_visible: row.querySelector('.sales-lead-cell .sr-only')?.textContent?.trim() || row.children?.[5]?.textContent?.trim() || '',
            hr_lead_visible: row.querySelector('.hr-lead-dropdown')?.selectedOptions?.[0]?.textContent?.trim() || row.children?.[6]?.textContent?.trim() || '',
            comment_visible: row.querySelector('.comment-input')?.value?.trim() || '',
            days_visible: row.children?.[8]?.textContent?.trim() || '',
            days_since_batch_visible: row.children?.[9]?.textContent?.trim() || '',
            candidates_count_visible: row.children?.[10]?.textContent?.trim() || '',
            interviewed_count_visible: row.children?.[11]?.textContent?.trim() || '',
            motive_close_lost: opp?.motive_close_lost || opp?.details_close_lost || '',
            stage_before_closed_lost: opp?.stage_before_closed_lost ?? '',
            years_experience: opp?.years_experience ?? '',
            career_job_type: opp?.career_job_type ?? '',
            career_years_experience: opp?.career_years_experience ?? '',
            career_seniority: opp?.career_seniority ?? '',
            career_field: opp?.career_field ?? '',
            career_modality: opp?.career_modality ?? '',
            matching_sourcing_date: batchRow?.matching_sourcing_date ?? '',
            batch_presentation_date: batchRow?.batch_presentation_date ?? '',
            days_from_sourcing_to_batch: batchRow?.days_from_sourcing_to_batch ?? '',
            batch_number: batchRow?.batch_number ?? '',
            raw_expected_fee: opp?.expected_fee ?? '',
            raw_expected_revenue: opp?.expected_revenue ?? '',
            raw_latest_sourcing_date: toIsoDate(opp?.latest_sourcing_date),
            raw_nda_signature_or_start_date: toIsoDate(opp?.nda_signature_or_start_date),
            raw_opp_close_date: toIsoDate(opp?.opp_close_date),
          };

          const line = headers.map((header) => csvEscape(values[header])).join(',');
          lines.push(line);
        });
      });

      const today = toIsoDate(new Date()) || 'today';
      downloadTextFile(`opportunities_${today}.csv`, `${lines.join('\n')}\n`, 'text/csv;charset=utf-8;');
    } catch (err) {
      console.error('CSV export failed:', err);
      alert('Could not export CSV. Please try again.');
    } finally {
      downloadCsvBtn.disabled = false;
      downloadCsvBtn.textContent = 'Download CSV';
    }
  });
}

// Una fila por candidato enviado en cada batch, para las opps que quedan con los
// filtros de la tabla (incluido el rango de fechas, que ya decide close date vs start date).
// batch_days = días desde el envío hasta hoy, igual que "Time (days)" de opportunity-detail.
function daysSinceIsoDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) return '';
  const [Y, M, D] = ymd.split('-').map(Number);
  const now = new Date();
  const utcToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return String(Math.floor((utcToday - Date.UTC(Y, M - 1, D)) / 86400000));
}

// Lo que muestra el dropdown de la pestaña Candidates (getCanonicalCandidateStatus de
// opportunity-detail.js): vacío = "Client Interviewing", y unifica el casing viejo.
function batchCandidateStatusLabel(status) {
  const raw = String(status || '').trim();
  const canonical = {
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
  if (!raw) return 'Client Interviewing';
  return canonical[raw.toLowerCase()] || raw;
}

const downloadBatchCandidatesCsvBtn =document.getElementById('downloadBatchCandidatesCsvBtn');
if (downloadBatchCandidatesCsvBtn) {
  downloadBatchCandidatesCsvBtn.addEventListener('click', async () => {
    const label = downloadBatchCandidatesCsvBtn.textContent;
    try {
      downloadBatchCandidatesCsvBtn.disabled = true;
      downloadBatchCandidatesCsvBtn.textContent = 'Preparing CSV...';

      const filteredNodes = table.rows({ search: 'applied', order: 'applied' }).nodes().toArray();
      if (!filteredNodes.length) {
        alert('No rows available to export with the current filters.');
        return;
      }

      const res = await fetch(`${API_BASE}/opportunities/batch-candidates`);
      if (!res.ok) throw new Error(`batch-candidates failed ${res.status}`);
      const rows = await res.json();
      const candidatesByOpp = new Map();
      (Array.isArray(rows) ? rows : []).forEach((r) => {
        const key = String(r?.opportunity_id || '');
        if (!key) return;
        if (!candidatesByOpp.has(key)) candidatesByOpp.set(key, []);
        candidatesByOpp.get(key).push(r);
      });

      const opportunitiesById = new Map(
        (Array.isArray(data) ? data : []).map((opp) => [String(opp.opportunity_id), opp])
      );

      const headers = [
        'opportunity_id',
        'client',
        'position',
        'opp_stage',
        'opp_status',
        'opened_date',
        'closed_date',
        'batch_number',
        'batch_presentation_date',
        'batch_days',
        'candidate_id',
        'candidate_name',
        'candidate_status',
        'pipeline_stage',
      ];
      const lines = [headers.map(csvEscape).join(',')];

      filteredNodes.forEach((row) => {
        const stageSelect = row.querySelector('.stage-dropdown');
        const opportunityId = String(stageSelect?.dataset?.id || '');
        const sent = candidatesByOpp.get(opportunityId);
        if (!opportunityId || !sent?.length) return;

        const opp = opportunitiesById.get(opportunityId) || {};
        const stage = opp.opp_stage || stageSelect?.selectedOptions?.[0]?.textContent?.trim() || '';
        const isClosed = stage === 'Close Win' || stage === 'Closed Lost';

        sent.forEach((r) => {
          const values = {
            opportunity_id: opportunityId,
            client: row.children?.[1]?.textContent?.trim() || '',
            position: row.children?.[2]?.textContent?.trim() || opp.opp_position_name || '',
            opp_stage: stage,
            opp_status: isClosed ? stage : 'Active',
            opened_date: toIsoDate(opp.nda_signature_or_start_date),
            closed_date: isClosed ? toIsoDate(opp.opp_close_date) : '',
            batch_number: r.batch_number != null ? `#${r.batch_number}` : '',
            batch_presentation_date: r.presentation_date || '',
            batch_days: daysSinceIsoDate(r.presentation_date),
            candidate_id: r.candidate_id ?? '',
            candidate_name: r.candidate_name || '',
            candidate_status: batchCandidateStatusLabel(r.candidate_status),
            pipeline_stage: r.pipeline_stage || '',
          };
          lines.push(headers.map((h) => csvEscape(values[h])).join(','));
        });
      });

      if (lines.length === 1) {
        alert('None of the filtered opportunities has candidates sent in a batch.');
        return;
      }

      const today = toIsoDate(new Date()) || 'today';
      downloadTextFile(`batch_candidates_${today}.csv`, `${lines.join('\n')}\n`, 'text/csv;charset=utf-8;');
    } catch (err) {
      console.error('Batch candidates CSV export failed:', err);
      alert('Could not export CSV. Please try again.');
    } finally {
      downloadBatchCandidatesCsvBtn.disabled = false;
      downloadBatchCandidatesCsvBtn.textContent = label;
    }
  });
}


// El resultado se guarda antes de recargar y se pinta despues: si lo dejaramos
// solo en la consola, el reload lo borraria — y en la practica nadie abre devtools.
const HS_SYNC_REPORT_KEY = 'hubspotOppSyncReport';

function resumenHubspotSync(payload) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const liviano = i => ({
    deal: i.dealname || i.deal_id,
    deal_id: i.deal_id || null,
    opp: i.opportunity_id || null,
    posicion: i.role_to_hire || null,
    model: i.opp_model || null,
    stage: i.hub_stage_after || i.hub_stage_before || null,
    motivo: i.reason || null,
    cuenta: i.account_name || null,
    cuenta_nueva: i.account_action === 'would_create',
    cuenta_accion: i.account_action || null,
    sql_date: i.sql_date || null,
    // Opps de esa cuenta sin deal atado: el backend las sugiere, vincula una persona.
    candidatas: Array.isArray(i.link_candidates) ? i.link_candidates : [],
  });
  return {
    dry_run: !!payload.dry_run,
    deals: Number(payload.deals_found || 0),
    created: Number(payload.created || 0),
    adopted: Number(payload.adopted || 0),
    updated: Number(payload.updated || 0),
    skipped: Number(payload.skipped || 0),
    account_only: Number(payload.account_only || 0),
    errores: (payload.errors || []).map(e => ({ deal: e.deal_id, error: e.error })),
    retrocesos: (payload.retrocesos || []).map(r => ({
      deal: r.dealname,
      habia_llegado_a: r.hubspot_retrocedio && r.hubspot_retrocedio.habia_llegado_a,
      ahora_en: r.hubspot_retrocedio && r.hubspot_retrocedio.ahora_en,
    })),
    creadas:  items.filter(i => (i.action || i.would_action) === 'created').map(liviano),
    adoptadas: items.filter(i => (i.action || i.would_action) === 'adopted').map(liviano),
    actualizadas: items.filter(i => (i.action || i.would_action) === 'updated').map(liviano),
    // Deals en el stage SQL: crean o vinculan la CUENTA, la opp nace en Deep Dive.
    cuentas_sql: items.filter(i => i.action === 'account_only').map(liviano),
    // Frenadas a proposito: el sync NO las crea hasta que una persona decide.
    esperando: items.filter(i => i.reason === 'waiting_for_decision').map(liviano),
    salteadas: items.filter(i => i.action === 'skipped' && i.reason !== 'waiting_for_decision').map(liviano),
  };
}

// Los `reason` del backend son identificadores, no texto para una persona.
const HS_MOTIVOS = {
  advanced: 'avanza de etapa',
  nothing_to_change: 'ya estaba al día',
  hub_ahead_or_equal: 'el hub ya está más adelante',
  no_target_stage: 'Closed Win no mueve el stage',
  not_yet_deep_dive: 'todavía en Intro Call',
  account_only: 'en SQL: sólo la cuenta, la opp se crea en Deep Dive',
  unmapped_stage: 'etapa que no sincronizamos',
  pipeline_not_tracked: 'pipeline que no sincronizamos',
  no_role_to_hire: 'sin Role to hire cargado',
  ambiguous_position_match: 'hay más de una opp con esa posición',
  waiting_for_decision: 'esperando que decidas',
  hub_stage_is_terminal: 'la opp está cerrada en el hub',
  unknown_hub_stage: 'el stage del hub no se reconoce',
  stage_changed_concurrently: 'alguien la movió al mismo tiempo',
  adopted_concurrently: 'otra corrida la vinculó primero',
  adopted_reload_failed: 'se vinculó pero no se pudo releer',
  opportunity_not_resolvable: 'no se pudo resolver la opportunity',
};

function renderHubspotSyncReport(r) {
  if (!r) return;
  document.getElementById('hsSyncReport')?.remove();

  const panel = document.createElement('section');
  panel.id = 'hsSyncReport';
  panel.className = 'hs-report' + (r.errores.length ? ' has-errors' : '');

  const titulo = r.esVistaFrenados ? 'HubSpot está esperando que decidas'
               : r.dry_run ? 'Simulación de sync (no se escribió nada)' : 'Sync con HubSpot';
  const verbo = r.dry_run ? 'Se crearían' : 'Creadas';

  const grupos = [
    ['Esperando que decidas: ¿ya existe o es nueva?', r.esperando || [], 'warn'],
    [verbo, r.creadas, 'ok'],
    [r.dry_run ? 'Ya existen en el hub: se vincularían con su deal'
               : 'Ya existían en el hub: se vincularon con su deal', r.adoptadas, 'ok'],
    [r.dry_run ? 'Se actualizarían' : 'Actualizadas', r.actualizadas, 'ok'],
    ['Sin cambios', r.salteadas, 'muted'],
  ].filter(([, filas]) => filas.length);

  // Deals en SQL: van aparte porque no son opps y no llevan el picker de vincular.
  const CUENTA_ACCION = r.dry_run
    ? { would_create: 'se crearía la cuenta', found: 'la cuenta ya existe', linked: 'la cuenta ya existe' }
    : { created: 'cuenta creada', updated: 'cuenta actualizada', linked: 'cuenta vinculada' };
  const filaCuenta = i => `<li><b>${escapeHtml(i.deal || '—')}</b>`
    + `${i.cuenta ? ` · ${escapeHtml(i.cuenta)}` : ''}`
    + `${i.sql_date ? ` · SQL ${escapeHtml(i.sql_date)}` : ''}`
    + ` <span class="hs-report-why">${escapeHtml(CUENTA_ACCION[i.cuenta_accion] || i.cuenta_accion || '')}</span></li>`;
  const grupoCuentas = (r.cuentas_sql || []).length ? `
      <details class="hs-report-group ok" open>
        <summary>En SQL: ${r.dry_run ? 'cuentas que se crearían o vincularían' : 'cuentas creadas o vinculadas'} (${r.cuentas_sql.length})</summary>
        <ul>${r.cuentas_sql.map(filaCuenta).join('')}</ul>
      </details>` : '';

  const fila = i => `<li${i.deal_id ? ` data-deal-id="${escapeHtml(i.deal_id)}"` : ''}>`
    + `<b>${escapeHtml(i.deal || '—')}</b>${i.posicion ? ` · ${escapeHtml(i.posicion)}` : ''}`
    + `${i.model ? ` · ${escapeHtml(i.model)}` : ''}${i.stage ? ` · ${escapeHtml(i.stage)}` : ''}`
    + `${i.opp ? ` · opp #${i.opp}` : ''}${i.motivo ? ` <span class="hs-report-why">${HS_MOTIVOS[i.motivo] || i.motivo}</span>` : ''}`
    + picker(i) + `</li>`;

  // La fecha de Deep Dive es la senal mas fuerte para reconocer la misma busqueda
  // escrita distinto: en las 9 duplicadas que el sync creo en septiembre coincidia
  // dia por dia. Se muestra para que la persona la vea; no decide nada.
  const etiquetaDeepDive = c => {
    if (!c.deep_dive_date) return '';
    const [, m, d] = String(c.deep_dive_date).slice(0, 10).split('-');
    if (!d) return '';
    const MESES = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
    const fecha = `${d}-${MESES[Number(m) - 1] || m}`;
    return ` · Deep Dive ${fecha}${c.mismo_deep_dive ? ' (misma fecha)' : ''}`;
  };

  // El sync solo adopta si el puesto coincide LETRA POR LETRA, y entre HubSpot y
  // el hub casi nunca coincide ("Tutor" vs "Computer Science Teacher"). Por eso
  // el backend sugiere las opps de esa cuenta que no tienen deal atado y la
  // vinculacion la confirma una persona: emparejar por parecido seria adivinar.
  const picker = i => {
    if (!i.deal_id) return '';
    if (i.cuenta_nueva) {
      return `<div class="hs-link-note">la cuenta${i.cuenta ? ` <b>${escapeHtml(i.cuenta)}</b>` : ''} todavía no existe en el hub: no hay opps para vincular</div>`;
    }
    // Sin candidatas el deal NO necesita decision: el sync lo va a crear solo la
    // proxima vez que lo mire. Pero puede no mirarlo nunca —ya se cayo de la
    // ventana incremental, por eso esta en la cola— asi que igual tiene que haber
    // un boton. Sin el, el deal queda frenado y sin forma de resolverlo desde la
    // pagina, que es justo el olvido silencioso que la cola existe para evitar.
    if (!i.candidatas || !i.candidatas.length) {
      return `
        <details class="hs-link" open>
          <summary>Ya no hay opportunities para vincular</summary>
          <div class="hs-link-row">
            <button type="button" class="hs-new-btn">Es nueva, creala</button>
          </div>
          <p class="hs-link-status" role="status">Ninguna opp de esa cuenta quedó sin deal atado.</p>
        </details>`;
    }
    const opciones = i.candidatas.map(c =>
      `<option value="${c.opportunity_id}"${c.cerrada ? ' data-cerrada="1"' : ''}>#${c.opportunity_id} · ${escapeHtml(c.opp_position_name || 'sin puesto')} · ${escapeHtml(c.opp_stage || 'sin stage')}${c.opp_model ? ` · ${escapeHtml(c.opp_model)}` : ''}${c.opp_type ? ` · ${escapeHtml(c.opp_type)}` : ''}${etiquetaDeepDive(c)}</option>`
    ).join('');
    // El primer <option> de un select viene SELECCIONADO. Sin este placeholder,
    // apretar "Vincular" sin tocar nada ataba el deal a la candidata que el
    // puntaje puso arriba — justo el adivinar que este flujo existe para evitar.
    return `
      <details class="hs-link">
        <summary>¿Ya existe en el hub? (${i.candidatas.length})</summary>
        <div class="hs-link-row">
          <select class="hs-link-select">
            <option value="" selected>— elegí cuál de las ${i.candidatas.length} es —</option>
            ${opciones}
          </select>
          <button type="button" class="hs-link-btn" disabled>Vincular</button>
          <button type="button" class="hs-new-btn">Es nueva, creala</button>
        </div>
        <p class="hs-link-status" role="status">Ninguna está elegida todavía.</p>
      </details>`;
  };

  panel.innerHTML = `
    <div class="hs-report-head">
      <h3>${titulo}</h3>
      <button type="button" class="hs-report-close" aria-label="Cerrar">×</button>
    </div>
    <p class="hs-report-counts">
      ${r.esVistaFrenados ? `${r.deals} deal(s) frenados por el sync. No se creó nada.` : `${r.deals} deal(s) mirados · <b>${r.created}</b> ${r.dry_run ? 'se crearían' : 'creadas'}
      · <b>${r.adopted}</b> ${r.dry_run ? 'se vincularían' : 'vinculadas'}
      · <b>${r.updated}</b> ${r.dry_run ? 'se actualizarían' : 'actualizadas'}
      ${r.account_only ? `· <b>${r.account_only}</b> en SQL (sólo cuenta)` : ''}
      · ${r.skipped} sin cambios · ${r.errores.length} error(es)`}
    </p>
    ${(r.esperando || []).length ? `<p class="hs-report-note">El sync <b>no crea</b> estas ${r.esperando.length}: la cuenta ya tiene opportunities sin deal atado y podría ser la misma búsqueda escrita distinto. Elegí cuál es, o marcala como nueva. Hasta entonces no se toca nada.<br>Las <b>cerradas</b> (Closed Lost / Stop) también aparecen en la lista: vincular una la deja cerrada, solo evita la duplicada. Si dice <b>misma fecha</b> de Deep Dive, casi seguro es esa.</p>` : ''}
    ${r.adoptadas.length ? `<p class="hs-report-note">Vincular = la opportunity ya está cargada en el hub y el sync la amarra a su deal de HubSpot en vez de crear una duplicada. No le toca el stage.</p>` : ''}
    ${r.retrocesos.length ? `<p class="hs-report-warn">${r.retrocesos.length} deal(s) retrocedieron de etapa en HubSpot; el hub quedó como estaba: ${r.retrocesos.map(x => `${x.deal} (${x.habia_llegado_a} → ${x.ahora_en})`).join(', ')}</p>` : ''}
    ${r.errores.length ? `<ul class="hs-report-errors">${r.errores.map(e => `<li>deal ${e.deal}: ${e.error}</li>`).join('')}</ul>` : ''}
    ${grupos.map(([t, filas, cls]) => `
      <details class="hs-report-group ${cls}"${cls === 'muted' ? '' : ' open'}>
        <summary>${t} (${filas.length})</summary>
        <ul>${filas.map(fila).join('')}</ul>
      </details>`).join('')}
    ${grupoCuentas}
  `;
  panel.querySelector('.hs-report-close').addEventListener('click', () => panel.remove());
  wireHubspotLinkButtons(panel);

  const header = document.querySelector('.main-content .page-header');
  if (header && header.parentNode) header.parentNode.insertBefore(panel, header.nextSibling);
  else document.body.prepend(panel);
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// Vincular = atar una opp que YA existe en el hub a su deal de HubSpot, para que
// el sync no cree una duplicada. Escribe solo hubspot_deal_id: el stage y las
// fechas las sigue decidiendo el sync, que nunca retrocede una opp.
function wireHubspotLinkButtons(panel) {
  panel.querySelectorAll('.hs-link').forEach(box => {
    const li = box.closest('li');
    const dealId = li && li.dataset.dealId;
    const btn = box.querySelector('.hs-link-btn');
    const btnNueva = box.querySelector('.hs-new-btn');
    const select = box.querySelector('.hs-link-select');
    const status = box.querySelector('.hs-link-status');
    // El select y Vincular faltan cuando ya no quedan candidatas; el boton
    // "es nueva" existe siempre y se cablea igual.
    if (!dealId) return;

    if (select && btn) select.addEventListener('change', () => {
      btn.disabled = !select.value;
      if (select.value) status.textContent = '';
    });

    if (btn && select) btn.addEventListener('click', async () => {
      const oppId = select.value;
      if (!oppId) return;
      const opcion = select.options[select.selectedIndex];
      const etiqueta = opcion?.textContent || `#${oppId}`;
      // Atar una opp cerrada es el caso que mas importa (el hub ya cerro la
      // busqueda y HubSpot quedo atrasado), pero tiene que estar dicho: NO la
      // reabre. El sync no vuelve a tocar una Closed Lost / Stop nunca.
      const cerrada = opcion?.dataset?.cerrada === '1';
      const aviso = cerrada
        ? `¿Atar el deal de HubSpot a la opportunity ${etiqueta}?\n\nEsa opportunity está CERRADA y queda cerrada: no se reabre ni vuelve al funnel. Atarla solo evita que el sync siga creando una duplicada por día.`
        : `¿Atar el deal de HubSpot a la opportunity ${etiqueta}?\n\nNo le cambia el stage: solo evita que el sync cree una duplicada.`;
      if (!confirm(aviso)) return;

      btn.disabled = true;
      select.disabled = true;
      status.textContent = 'Vinculando…';
      try {
        const res = await fetch(`${API_BASE}/hubspot/opportunities/${oppId}/link-deal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deal_id: dealId }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || payload.success === false) {
          throw new Error(payload.error || `falló (${res.status})`);
        }
        box.classList.add('hs-link-done');
        if (btnNueva) btnNueva.disabled = true;
        status.textContent = payload.opp_cerrada
          ? `Vinculada con #${oppId}. Queda cerrada: el sync no la mueve, solo deja de crear duplicadas.`
          : `Vinculada con #${oppId}. Volvé a "Simular" para ver qué le va a traer.`;
      } catch (err) {
        console.error('No se pudo vincular la opportunity:', err);
        status.textContent = `No se pudo vincular: ${err.message || err}`;
        btn.disabled = false;
        select.disabled = false;
      }
    });

    // La otra salida. Sin esto el deal queda frenado para siempre: el sync no
    // crea mientras haya candidatas y nadie haya dicho que ninguna es.
    if (btnNueva) btnNueva.addEventListener('click', async () => {
      if (!confirm('¿Ninguna de las opportunities de esa cuenta es esta búsqueda?\n\nSe va a crear una nueva en el próximo sync.')) return;
      btnNueva.disabled = true;
      if (btn) btn.disabled = true;
      if (select) select.disabled = true;
      status.textContent = 'Marcando…';
      try {
        const res = await fetch(`${API_BASE}/hubspot/deals/${encodeURIComponent(dealId)}/mark-new`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-User-Email': localStorage.getItem('user_email') || '',
          },
          body: '{}',
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || payload.success === false) throw new Error(payload.error || `falló (${res.status})`);
        box.classList.add('hs-link-done');
        status.textContent = 'Marcada como nueva. El próximo sync la crea.';
      } catch (err) {
        console.error('No se pudo marcar el deal como nuevo:', err);
        status.textContent = `No se pudo marcar: ${err.message || err}`;
        btnNueva.disabled = false;
        select.disabled = false;
        btn.disabled = !select.value;
      }
    });
  });
}

// Si la corrida anterior recargo la pagina, el reporte quedo guardado: se pinta y
// se limpia, para que no reaparezca en la siguiente visita.
function restoreHubspotSyncReport() {
  try {
    const raw = sessionStorage.getItem(HS_SYNC_REPORT_KEY);
    if (!raw) return;
    sessionStorage.removeItem(HS_SYNC_REPORT_KEY);
    renderHubspotSyncReport(JSON.parse(raw));
  } catch (e) { console.warn('No se pudo restaurar el reporte de sync', e); }
}

// Sync manual de opportunities desde HubSpot. El cron corre igual cada 30 min;
// este boton es para no esperarlo despues de mover un deal.
// Los dos botones los ve CUALQUIER usuario (decision de la owner, 2026-09-11).
// Ya no es riesgoso: desde que el sync frena los deals con candidata, correrlo de
// mas no puede crear duplicadas — a lo sumo adelanta lo que el cron iba a hacer
// en los proximos 30 min. Lo que sigue acotado es quien DECIDE sobre los frenados.
//
// Quien VE el aviso de deals frenados. Es el UNICO allow-list que queda en este
// flujo: decidir si un deal es una busqueda nueva o la que ya estaba cargada lo
// pueden hacer solo estas dos. Tiene que quedar igual a RECIPIENTS de
// backend/utils/hubspot_waiting_alert.py: ver el aviso y recibir el mail son la
// misma decision, y si se separan alguien recibe un mail de algo que no puede
// resolver desde la pagina.
const OPP_HUBSPOT_WAITING_ALLOWED = [
  'pgonzales@vintti.com',
  'mariano@vintti.com',
];

// dryRun=true simula y no escribe nada: es el paso previo obligado, porque ahi
// se ve cuales de los deals que "se crearian" en realidad ya estan en el hub y
// hay que vincular a mano antes de correr el sync de verdad.
// Al abrir la pagina: ¿quedo algo frenado esperando una decision? Lee una tabla,
// no corre el sync ni toca HubSpot. Sin esto el freno es invisible: el cron los
// para en silencio y nadie se entera hasta que a alguien se le ocurre simular.
async function mostrarDealsFrenados() {
  try {
    // Si ya hay un panel (el reporte de un sync recien corrido), no lo pisamos:
    // ese reporte ya trae su propio grupo de frenados.
    if (document.getElementById('hsSyncReport')) return;
    const res = await fetch(`${API_BASE}/hubspot/deals/waiting`);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.count) return;

    const esperando = (payload.deals || []).map(d => ({
      deal: d.dealname || d.deal_id,
      deal_id: d.deal_id,
      posicion: d.role_to_hire || null,
      model: d.opp_model || null,
      stage: null,
      motivo: 'waiting_for_decision',
      cuenta: d.account_name || null,
      cuenta_nueva: false,
      candidatas: Array.isArray(d.candidates) ? d.candidates : [],
    }));

    renderHubspotSyncReport({
      dry_run: true, esVistaFrenados: true,
      deals: payload.count, created: 0, adopted: 0, updated: 0, skipped: payload.count,
      errores: [], retrocesos: [],
      creadas: [], adoptadas: [], actualizadas: [], salteadas: [],
      esperando,
    });
  } catch (e) {
    console.warn('No se pudo leer la cola de deals frenados', e);
  }
}

// Model distinto entre el hub y HubSpot. El sync deja ganar al hub cuando la
// recruiter lo corrigio, asi que el desfase no se arregla solo: casi siempre es
// HubSpot mal cargado en el popup del Deep Dive (founderfirst #825) y se corrige
// en HubSpot. El hub no le manda el Model. Panel propio, aparte del reporte del
// sync, para que no se pisen.
async function mostrarModelosDistintos() {
  try {
    const res = await fetch(`${API_BASE}/hubspot/opportunities/model-mismatches`);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.count) return;

    document.getElementById('hsModelMismatch')?.remove();
    const panel = document.createElement('section');
    panel.id = 'hsModelMismatch';
    panel.className = 'hs-report hs-model-mismatch';
    const filas = payload.opportunities.map(o => `<li>`
      + `<a href="opportunity-detail.html?id=${encodeURIComponent(o.opportunity_id)}"><b>${escapeHtml(o.account_name || o.dealname || '—')}</b></a>`
      + `${o.position ? ` · ${escapeHtml(o.position)}` : ''} · opp #${escapeHtml(o.opportunity_id)}`
      + ` · hub: <b>${escapeHtml(o.hub_model || '—')}</b> / HubSpot: <b>${escapeHtml(o.hubspot_model)}</b>`
      + `</li>`).join('');
    panel.innerHTML = `
      <div class="hs-report-head">
        <h3>Model distinto entre el hub y HubSpot (${payload.count})</h3>
        <button type="button" class="hs-report-close" aria-label="Cerrar">×</button>
      </div>
      <p class="hs-report-note">El sync no los cambia: queda el Model del hub. Si el del hub es el correcto, hay que corregir el deal en HubSpot.</p>
      <ul class="hs-model-mismatch-list">${filas}</ul>`;
    panel.querySelector('.hs-report-close').addEventListener('click', () => panel.remove());

    // Debajo del panel de deals frenados si ya esta, si no debajo del header.
    const ancla = document.getElementById('hsSyncReport')
               || document.querySelector('.main-content .page-header');
    if (ancla && ancla.parentNode) ancla.parentNode.insertBefore(panel, ancla.nextSibling);
    else document.body.prepend(panel);
  } catch (e) {
    console.warn('No se pudo comparar el Model con HubSpot', e);
  }
}

function dealsDeLaUrl() {
  const crudo = new URLSearchParams(location.search).get('hs_deals');
  if (!crudo) return null;
  const ids = crudo.split(',').map(s => s.trim()).filter(Boolean);
  return ids.length ? { deal_ids: ids } : null;
}

function initOpportunitiesHubSpotSyncButton(botonId = 'oppHubSpotSyncBtn', dryRun = false) {
  const btn = document.getElementById(botonId);
  if (!btn) return;
  // Este bloque vive dentro de la funcion que pinta la tabla, que puede correr
  // mas de una vez: sin la marca el click dispararia N syncs en paralelo.
  if (btn.dataset.hsWired) return;
  btn.dataset.hsWired = '1';

  restoreHubspotSyncReport();

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    const restoreBtn = setBtnBusy(btn, dryRun ? 'Simulando…' : 'Syncing…');
    showOppBusy(dryRun ? 'Simulando el sync con HubSpot…' : 'Sincronizando con HubSpot…',
                'Puede tardar hasta un minuto');

    try {
      // Body vacio = sync incremental: solo los deals modificados desde la ultima
      // corrida. Para probar sin escribir, mandar {"dry_run": true}.
      const response = await fetch(`${API_BASE}/hubspot/sync/opportunities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // ?hs_deals=123,456 simula SOLO esos deals, salteando la ventana
        // incremental. Sirve para ver el panel cuando la ventana esta vacia, y
        // para revisar un deal viejo del backlog sin esperar a que lo toquen.
        // Solo en dry run: la corrida real nunca lee este parametro.
        body: dryRun ? JSON.stringify({ dry_run: true, ...(dealsDeLaUrl() || {}) }) : '{}'
      });
      const payload = await response.json().catch(() => ({}));

      if (response.status === 409) {
        alert('Ya hay un sync de HubSpot corriendo. Probá de nuevo en un minuto.');
        return;
      }
      if (!response.ok || payload.success === false) {
        throw new Error(payload.error || `HubSpot sync failed (${response.status})`);
      }

      const resumen = resumenHubspotSync(payload);

      // En una corrida real la tabla de abajo quedo vieja, asi que se recarga; el
      // reporte sobrevive al reload via sessionStorage. En dry run no hay nada que
      // refrescar y se pinta directo.
      if (resumen.dry_run) {
        renderHubspotSyncReport(resumen);
      } else {
        sessionStorage.setItem(HS_SYNC_REPORT_KEY, JSON.stringify(resumen));
        window.location.reload();
      }
    } catch (err) {
      console.error('HubSpot opportunity sync failed:', err);
      alert(`HubSpot ${dryRun ? 'dry run' : 'sync'} failed: ${err.message || err}`);
    } finally {
      hideOppBusy();
      restoreBtn();
    }
  });
}

initOpportunitiesHubSpotSyncButton('oppHubSpotDryRunBtn', true);
initOpportunitiesHubSpotSyncButton();
if (OPP_HUBSPOT_WAITING_ALLOWED.includes((localStorage.getItem('user_email') || '').toLowerCase().trim())) {
  // En orden: el de modelos se ancla debajo del de frenados si este aparece.
  mostrarDealsFrenados().then(mostrarModelosDistintos);
}
// 🔒 Asegura que allowedHRUsers esté cargado (el fetch /users arriba puede no haber terminado)
if (!window.allowedHRUsers || !window.allowedHRUsers.length) {
  try {
    await ensureRoleDirectoriesLoaded();
  } catch (e) {
    console.error('Error reloading HR Leads:', e);
  }
}

// Mapa email->nombre priorizando tabla users
const emailToNameMap = { ...(window.userDirectoryByEmail || {}) };
(window.allowedHRUsers || []).forEach(u => {
  const email = String(u.email_vintti || '').toLowerCase();
  if (email && !emailToNameMap[email]) emailToNameMap[email] = u.user_name;
});

// STAGES (igual que antes)
const uniqueStages = [...new Set([
  ...data.map(d => d.opp_stage).filter(Boolean),
  'Signed'
])].sort((a, b) => {
  const idxA = STAGE_ORDER_PRIORITY.indexOf(a);
  const idxB = STAGE_ORDER_PRIORITY.indexOf(b);
  if (idxA === -1 && idxB === -1) return a.localeCompare(b);
  if (idxA === -1) return 1;
  if (idxB === -1) return -1;
  return idxA - idxB;
});

// SALES LEAD: agrega 'Unassigned' si hay filas sin nombre.
// 🏷️ Las opciones del dropdown se acotan al workspace activo: en Vintti se
// quita a Mia, en Vintti.ai quedan solo los de vintti.ai. (Solo el de Sales
// Lead — su nombre sale de la misma fuente que rinde la celda, así que es
// seguro; HR/Stage/Type siguen usando el dataset completo.)
const salesLeadSource = (window.Workspace && typeof window.Workspace.matchOpp === 'function')
  ? data.filter(d => window.Workspace.matchOpp(d))
  : data;
let uniqueSalesLeads = [...new Set(salesLeadSource.map(d => d.sales_lead_name).filter(Boolean))];
if (salesLeadSource.some(d => !d.sales_lead_name)) {
  uniqueSalesLeads.push('Unassigned'); // coincide con regex ^$ que pondremos abajo
}

// HR LEAD: mostrar nombre completo y ocultar ciertos correos
const hrLeadNameToEmail = {};
let uniqueHRLeads = [...new Set(
  data.map(d => {
    const hrEmailRaw = String(d.opp_hr_lead || '').trim();
    const hrEmail = hrEmailRaw.toLowerCase();
    if (!hrEmail) return 'Assign HR Lead';
    if (HIDDEN_HR_FILTER_EMAILS.has(hrEmail)) return null;
    const label = emailToNameMap[hrEmail] || displayNameForHR(hrEmailRaw);
    if (label && label !== 'Assign HR Lead') {
      hrLeadNameToEmail[label.toLowerCase()] = hrEmail;
      return label;
    }
    return 'Assign HR Lead';
  }).filter(Boolean)
)];
if (!uniqueHRLeads.includes('Assign HR Lead')) uniqueHRLeads.unshift('Assign HR Lead');
window.hrLeadNameToEmail = hrLeadNameToEmail;
const filterRegistry = [];
// Llama a los filtros con estas opciones
buildMultiFilter('filterStage',     uniqueStages,     0, 'Stage',      'Stage',    table);
buildMultiFilter('filterSalesLead', uniqueSalesLeads, 5, 'Sales Lead', 'SalesLead',table);
buildMultiFilter('filterHRLead',    uniqueHRLeads,    6, 'HR Lead',    'HRLead',   table);
buildMultiFilter('filterType',      uniqueTypes,      3, 'Type',       'Type',     table);

const dtLength = document.querySelector('#opportunityTable_length');
const dtTarget = document.getElementById('dataTablesLengthTarget');
if (dtLength && dtTarget) dtTarget.appendChild(dtLength);

   const selectedFilters = { Stage: [], SalesLead: [], HRLead: [] };

 function renderActiveFilters() {
   const bar = document.getElementById('activeFilters');
   if (!bar) return;
   const groups = Object.entries(selectedFilters).filter(([_, arr]) => arr.length);
   if (!groups.length) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
   bar.style.display = 'flex';
   bar.innerHTML = groups.map(([group, arr]) =>
     arr.map(val => `
       <span class="filter-chip" data-group="${group}" data-value="${val}">
         <strong>${group}:</strong> ${val} <span class="x" title="Remove">✕</span>
       </span>
     `).join('')
   ).join('');
 }

 // click en "x" del chip para quitarlo
 document.addEventListener('click', (e) => {
   const x = e.target.closest('.filter-chip .x');
   if (!x) return;
   const chip = x.parentElement;
   const group = chip.getAttribute('data-group');
   const value = chip.getAttribute('data-value');
   const idMap = { Stage: 'filterStage', SalesLead: 'filterSalesLead', HRLead: 'filterHRLead' };
   const cont = document.getElementById(idMap[group]);
  if (cont) {
    const cb = Array.from(cont.querySelectorAll('input[type="checkbox"]')).find(c => c.value === value);
    if (cb) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
   }
 });



// Mapa de clases CSS para cada Stage → puntito
const STAGE_DOT_CLASS = {
  'Negotiating': 'stage-dot--negotiating',
  'Interviewing': 'stage-dot--interviewing',
  'Sourcing': 'stage-dot--sourcing',
  'Stop': 'stage-dot--stop',
  'NDA Sent': 'stage-dot--nda',
  'Deep Dive': 'stage-dot--deep-dive',
  'Signed': 'stage-dot--signed',
  'Close Win': 'stage-dot--close-win',
  'Closed Lost': 'stage-dot--closed-lost'
};

function buildMultiFilter(containerId, options, columnIndex, displayName, filterKey, dataTable) {
  const DOT_CLASS = {
    'Negotiating': 'stage-dot--negotiating',
    'Interviewing': 'stage-dot--interviewing',
    'Sourcing': 'stage-dot--sourcing',
    'Stop': 'stage-dot--stop',
    'NDA Sent': 'stage-dot--nda',
    'Deep Dive': 'stage-dot--deep-dive',
    'Signed': 'stage-dot--signed',
    'Close Win': 'stage-dot--close-win',
    'Closed Lost': 'stage-dot--closed-lost'
  };

  const IS_STAGE = (containerId === 'filterStage');
  const IS_SALES = (containerId === 'filterSalesLead');
  const IS_HR    = (containerId === 'filterHRLead');
  const IS_TYPE  = (containerId === 'filterType');

  const container = document.getElementById(containerId);
  if (!container) return;

  const column = dataTable.column(columnIndex);
  if (typeof filterRegistry !== 'undefined' && Array.isArray(filterRegistry)) {
    filterRegistry.push({ containerId, columnIndex });
  }

  // Header del filtro
  const headerWrap =
    document.querySelector(`#${containerId}Container .filter-header`) ||
    document.querySelector(`.filter-header[data-target="${containerId}"]`);
  if (headerWrap) setupFilterToggle(headerWrap, containerId);

  // Barras de puntitos en el header:
  // - Stage usa .stage-dot-bar (ya la tienes en el HTML; si no, la creo)
  // - HR y Sales usan .lead-dot-bar (creadas aquí)
  let stageDotBar = null;
  if (IS_STAGE && headerWrap) {
    stageDotBar = headerWrap.querySelector('.stage-dot-bar');
    if (!stageDotBar) {
      stageDotBar = document.createElement('span');
      stageDotBar.className = 'stage-dot-bar';
      headerWrap.insertBefore(stageDotBar, headerWrap.querySelector('button') || null);
    }
  }

  let leadDotBar = null;
  if ((IS_SALES || IS_HR) && headerWrap) {
    leadDotBar = headerWrap.querySelector('.lead-dot-bar');
    if (!leadDotBar) {
      leadDotBar = document.createElement('span');
      leadDotBar.className = 'lead-dot-bar';
      leadDotBar.id = containerId + 'DotBar';
      headerWrap.insertBefore(leadDotBar, headerWrap.querySelector('button') || null);
    }
  }

  // Botón select/deselect all
  const selectToggle = document.createElement('button');
  selectToggle.className = 'select-toggle';
  container.appendChild(selectToggle);

  // Lista de checkboxes
  const checkboxWrapper = document.createElement('div');
  checkboxWrapper.classList.add('checkbox-list');
  container.appendChild(checkboxWrapper);

  // Initial selection: Stage deselects wins/losses, others select all
  const DEFAULT_EXCLUDED = IS_STAGE ? new Set(['Close Win', 'Closed Lost']) : null;
  const initialSelection = new Set(
    options.filter((val) => !(DEFAULT_EXCLUDED && DEFAULT_EXCLUDED.has(val)))
  );
  if (initialSelection.size === 0) {
    options.forEach((val) => initialSelection.add(val));
  }
  const anyUnchecked = initialSelection.size !== options.length;
  selectToggle.textContent = anyUnchecked ? 'Select All' : 'Deselect All';

  // Render checkboxes
  options.forEach(val => {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = val;
    checkbox.checked = initialSelection.has(val);
    label.appendChild(checkbox);
    label.append(' ' + val);
    checkboxWrapper.appendChild(label);
  });

  if (IS_TYPE && window.__typeFilterState) {
    window.__typeFilterState.selected = new Set(
      Array.from(initialSelection).map((val) => String(val || '').trim().toLowerCase())
    );
  }

  function escapeRegex(s){ return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  // Helpers para HR/Sales avatar-dots
  function computeInitials(name){
    return (String(name||'')
      .trim()
      .split(/\s+/)
      .map(w => w[0] || '')
      .join('')
      .slice(0,2) || '—').toUpperCase();
  }
function nameToEmail(label, isHR){
  const lower = String(label||'').toLowerCase();
  if (isHR && window.hrLeadNameToEmail) {
    const mapped = window.hrLeadNameToEmail[lower];
    if (mapped) return mapped;
  }

  const arr = isHR ? (window.allowedHRUsers||[]) : (window.allowedSalesUsers||[]);
  const match = arr.find(u => String(u.user_name||'').toLowerCase() === lower);
  if (match?.email_vintti) return match.email_vintti;

  if (isHR) {
    // ➕ primero casos específicos
    if (lower.includes('paz'))                                    return 'paz@vintti.com';
    if (lower.includes('pilar'))                                 return 'pilar@vintti.com';

    if (lower.includes('jazmin'))                                 return 'jazmin@vintti.com';
    if (lower.includes('agostina') && lower.includes('ferrari'))  return 'agustina.ferrari@vintti.com';
    if (lower === 'agustina ferrari')                             return 'agustina.ferrari@vintti.com';
    if (lower.includes('agostina'))                               return 'agostina@vintti.com';
  } else {
    if (lower.includes('bahia'))   return 'bahia@vintti.com';
    if (lower.includes('lara'))    return 'lara@vintti.com';
    if (lower.includes('agustin')) return 'agustin@vintti.com';
    if (lower.includes('mariano')) return 'mariano@vintti.com';
    if (lower.includes('mia'))     return 'mia@vintti.com';
  }

  return '';
}


  // Pintar puntitos de Stage (colores)
  function paintStageDots(selectedList) {
    if (!IS_STAGE || !stageDotBar) return;
    stageDotBar.innerHTML = '';
    if (!selectedList.length) return;

    selectedList.forEach(stage => {
      const span = document.createElement('span');
      span.className = 'stage-dot ' + (DOT_CLASS[stage] || 'stage-dot--default');
      span.setAttribute('data-tip', stage);
      span.setAttribute('aria-label', stage);
      span.setAttribute('tabindex', '0');
      stageDotBar.appendChild(span);
    });
  }

  // Pintar avatar-dots para HR & Sales
function paintLeadDots(selectedList) {
  if (!(IS_SALES || IS_HR) || !leadDotBar) return;
  leadDotBar.innerHTML = '';
  if (!selectedList.length) return;

  // Mostramos como máximo N avatares y el resto se resume en un "+X"
  const MAX_DOTS = 5;
  const shown = selectedList.slice(0, MAX_DOTS);
  const extra = selectedList.length - shown.length;

  shown.forEach(label => {
    const span = document.createElement('span');
    span.className = 'lead-dot';

    const isPlaceholder = /^(Unassigned|Assign HR Lead|Assign Sales Lead)$/i.test(label);

    // email (para avatar) y nombre bonito (para tooltip)
    const email   = isPlaceholder ? '' : nameToEmail(label, IS_HR);
    const fallbackLabel = label || (IS_HR ? 'Assign HR Lead' : 'Unassigned');
    const tipText = isPlaceholder
      ? fallbackLabel
      : (IS_HR
          ? (email ? displayNameForHR(email) : fallbackLabel)
          : displayNameForSales(label));

    // ✅ tooltip + accesibilidad + foco por teclado
    span.setAttribute('data-tip', escapeHtml(tipText));
    span.setAttribute('title',     tipText);         // fallback nativo
    span.setAttribute('aria-label',tipText);
    span.setAttribute('tabindex',  '0');

    if (!isPlaceholder) {
      const avatar = email
        ? (typeof resolveUserAvatar === 'function'
            ? resolveUserAvatar({ email_vintti: email, email })
            : resolveAvatar(email))
        : null;
      if (avatar) {
        span.innerHTML = `<img src="${avatar}" alt="${escapeHtml(tipText)}">`;
      } else {
        // iniciales si no hay avatar
        span.textContent = (tipText || '')
          .trim().split(/\s+/).map(w => w[0]||'').join('').slice(0,2).toUpperCase() || '—';
      }
    } else {
      span.textContent = '—';
    }

    leadDotBar.appendChild(span);
  });

  if (extra > 0) {
    const more = document.createElement('span');
    more.className = 'lead-dot lead-dot--more';
    more.textContent = `+${extra}`;
    more.setAttribute('title', `+${extra} more`);
    more.setAttribute('aria-label', `+${extra} more`);
    leadDotBar.appendChild(more);
  }
}

  // Aplicar filtro + refrescar barras
  function applyFilter() {
    const cbs = checkboxWrapper.querySelectorAll('input[type="checkbox"]');
    const selected = Array.from(cbs).filter(c => c.checked).map(c => c.value);
    const pieces = selected.map(v => (v === 'Unassigned') ? '^$' : escapeRegex(v));
    const pattern = selected.length ? pieces.join('|') : '';

    if (IS_TYPE) {
      if (window.__typeFilterState) {
        window.__typeFilterState.selected = new Set(
          selected.map((val) => String(val || '').trim().toLowerCase()),
        );
      }
      dataTable.draw();
    } else {
      column.search(pattern, true, false).draw();
    }

    if (IS_STAGE) paintStageDots(selected);
    if (IS_HR || IS_SALES) paintLeadDots(selected);

    const allChecked = Array.from(cbs).every(c => c.checked);
    selectToggle.textContent = allChecked ? 'Deselect All' : 'Select All';
  }

  checkboxWrapper.addEventListener('change', applyFilter);
  selectToggle.addEventListener('click', () => {
    const all = checkboxWrapper.querySelectorAll('input[type="checkbox"]');
    const isDeselecting = selectToggle.textContent === 'Deselect All';
    all.forEach(cb => cb.checked = !isDeselecting);
    applyFilter();
  });

  // Aplica inmediatamente (Stage mantiene CW/CL desmarcados por defecto)
  applyFilter();
}

      document.getElementById('opportunityTable').addEventListener('click', function(e) {
        const target = e.target.closest('.column-filter');
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          const columnIndex = parseInt(target.getAttribute('data-column'), 10);
          createColumnFilter(columnIndex, table);
        }
      });
const uniqueAccounts = [...new Set(data.map(d => d.client_name).filter(Boolean))];
    })
    .catch(err => {
      console.error('Error fetching opportunities:', err);
      const spinner = document.getElementById('spinner-overlay');
      if (spinner) spinner.classList.add('hidden');
    });
} else {
  // Opcional: silencio/diagnóstico en index
  console.debug('No hay tabla de oportunidades en esta página; omito inicialización.');
}

const CLOSE_WIN_CELEBRATION_DURATION = 3200;
let closeWinCelebrationTimer = null;
let closeWinCelebrationFrame = null;

function playCloseWinCelebration(onDone) {
  if (closeWinCelebrationTimer) {
    clearTimeout(closeWinCelebrationTimer);
    closeWinCelebrationTimer = null;
  }
  if (closeWinCelebrationFrame) {
    cancelAnimationFrame(closeWinCelebrationFrame);
    closeWinCelebrationFrame = null;
  }

  const existing = document.getElementById('closeWinCelebrationOverlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'closeWinCelebrationOverlay';
  overlay.className = 'close-win-celebration';
  overlay.setAttribute('aria-hidden', 'true');

  const canvas = document.createElement('canvas');
  canvas.className = 'close-win-celebration__canvas';
  overlay.appendChild(canvas);

  (document.body || document.documentElement).appendChild(overlay);

  const ctx = canvas.getContext('2d');
  const colors = ['#14b8a6', '#22c55e', '#f59e0b', '#ef4444', '#3b82f6', '#ec4899'];
  const pieces = [];
  const pieceCount = 220;

  const resize = () => {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = window.innerWidth;
    const h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener('resize', resize);

  const rand = (min, max) => Math.random() * (max - min) + min;
  for (let i = 0; i < pieceCount; i += 1) {
    pieces.push({
      x: rand(0, window.innerWidth),
      y: rand(-window.innerHeight, 0),
      vx: rand(-2.6, 2.6),
      vy: rand(1.5, 4.7),
      size: rand(5, 11),
      rot: rand(0, Math.PI * 2),
      vr: rand(-0.2, 0.2),
      color: colors[Math.floor(Math.random() * colors.length)],
      tilt: rand(-0.5, 0.5),
    });
  }

  const cleanup = () => {
    window.removeEventListener('resize', resize);
    if (closeWinCelebrationFrame) {
      cancelAnimationFrame(closeWinCelebrationFrame);
      closeWinCelebrationFrame = null;
    }
    overlay.remove();
  };

  const animate = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    ctx.clearRect(0, 0, w, h);

    for (let i = 0; i < pieces.length; i += 1) {
      const p = pieces[i];
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      p.vy += 0.02;
      p.vx *= 0.998;

      if (p.y > h + 20) {
        p.y = rand(-60, -10);
        p.x = rand(0, w);
        p.vy = rand(1.5, 4.3);
        p.vx = rand(-2.4, 2.4);
      }
      if (p.x < -20) p.x = w + 20;
      if (p.x > w + 20) p.x = -20;

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.95;
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * (1 + p.tilt));
      ctx.restore();
    }

    closeWinCelebrationFrame = requestAnimationFrame(animate);
  };

  animate();

  closeWinCelebrationTimer = window.setTimeout(() => {
    closeWinCelebrationTimer = null;
    cleanup();
    if (typeof onDone === 'function') {
      onDone();
    }
  }, CLOSE_WIN_CELEBRATION_DURATION);
}

function updateStageDropdownStyle(select, stage) {
  if (!select) return;
  select.classList.forEach((cls) => {
    if (cls.startsWith('stage-color-')) select.classList.remove(cls);
  });
  const newClass = 'stage-color-' + String(stage || '').toLowerCase().replace(/\s/g, '-');
  if (newClass !== 'stage-color-') select.classList.add(newClass);
}
if (typeof window !== 'undefined') {
  window.updateStageDropdownStyle = updateStageDropdownStyle;
}

function requiresStageConfirm(stage) {
  return !['Sourcing', 'Interviewing', 'Stop', 'Close Win', 'Closed Lost'].includes(stage);
}

// Stages en los que la contratación sigue siendo real. Salir de Signed hacia
// cualquier otro stage deshace el hire en el backend (ver _unmark_signed_hire_active).
const STAGES_KEEPING_HIRE = ['Signed', 'Close Win', 'Closed Lost'];

function revertsHireOnStageChange(previousStage, newStage) {
  return String(previousStage || '').trim() === 'Signed'
    && !STAGES_KEEPING_HIRE.includes(String(newStage || '').trim());
}

function openStageConfirmPopup({ newStage, onConfirm, onCancel, message: customMessage }) {
  const popup = document.getElementById('stageConfirmPopup');
  const message = document.getElementById('stageConfirmMessage');
  const yesBtn = document.getElementById('stageConfirmYes');
  const noBtn = document.getElementById('stageConfirmNo');
  if (!popup || !message || !yesBtn || !noBtn) return;

  message.textContent = customMessage
    || `Are you sure you want to change this stage to "${newStage}"?`;
  popup.style.display = 'flex';

  const cleanup = () => {
    popup.style.display = 'none';
    yesBtn.onclick = null;
    noBtn.onclick = null;
  };

  yesBtn.onclick = async () => {
    cleanup();
    if (typeof onConfirm === 'function') await onConfirm();
  };

  noBtn.onclick = () => {
    cleanup();
    if (typeof onCancel === 'function') onCancel();
  };
}

async function dispatchStageChange(opportunityId, newStage, previousStage, dropdownElement, { skipConfirm = false } = {}) {
    if (newStage === 'Sourcing') {
      openSourcingPopup(opportunityId, dropdownElement);
      return;
    }
    if (newStage === 'Interviewing') {
      openInterviewingPopup(opportunityId, dropdownElement);
      return;
    }
    if (newStage === 'Signed') {
      playCloseWinCelebration(() => openCloseWinPopup(opportunityId, dropdownElement, { mode: 'signed' }));
      return;
    }
    if (newStage === 'Close Win') {
      playCloseWinCelebration(() => openCloseWinPopup(opportunityId, dropdownElement, { mode: 'close-win' }));
      return;
    }
    if (newStage === 'Closed Lost') {
      openCloseLostPopup(opportunityId, dropdownElement);
      return;
    }
    // Stop NO borra la start date (hasta 2026-10-01 sí lo hacía): es la fecha de NDA
    // firmado, ancla de ~10 datasets, y no se podía recuperar. Al volver a Sourcing
    // se abre el popup de nueva ronda (POST /sourcing), que es lo que corresponde.
    if (requiresStageConfirm(newStage) && !skipConfirm) {
      dropdownElement.value = previousStage;
      updateStageDropdownStyle(dropdownElement, previousStage);
      openStageConfirmPopup({
        newStage,
        onConfirm: async () => {
          dropdownElement.value = newStage;
          updateStageDropdownStyle(dropdownElement, newStage);
          const ok = await patchOpportunityStage(opportunityId, newStage, dropdownElement);
          if (!ok) {
            dropdownElement.value = previousStage;
            updateStageDropdownStyle(dropdownElement, previousStage);
          }
        },
        onCancel: () => {
          dropdownElement.value = previousStage;
          updateStageDropdownStyle(dropdownElement, previousStage);
        }
      });
      return;
    }

    const ok = await patchOpportunityStage(opportunityId, newStage, dropdownElement);
    if (!ok) {
      dropdownElement.value = previousStage;
      updateStageDropdownStyle(dropdownElement, previousStage);
    }
}

document.addEventListener('change', async (e) => {
    if (e.target && e.target.classList.contains('stage-dropdown')) {
      const newStage = e.target.value;
      const opportunityId = e.target.getAttribute('data-id');
      const previousStage = e.target.getAttribute('data-current-stage') || '';

      if (e.target.disabled) {
        alert("This stage is final and cannot be changed.");
        return;
      }

    console.log('🟡 Stage dropdown changed! Opportunity ID:', opportunityId, 'New Stage:', newStage);

    // Salir de Signed hacia atrás deshace la contratación en el backend: avisar
    // antes, porque se borra el registro de hire y se limpia el contratado.
    if (revertsHireOnStageChange(previousStage, newStage)) {
      const dropdownElement = e.target;
      dropdownElement.value = previousStage;
      updateStageDropdownStyle(dropdownElement, previousStage);
      openStageConfirmPopup({
        newStage,
        message: `Esta oportunidad está en Signed. Al moverla a "${newStage}" se va a deshacer la contratación: se borra el registro de hire y se limpia el candidato contratado, y deja de contar en el dashboard. ¿Seguro?`,
        onConfirm: async () => {
          dropdownElement.value = newStage;
          updateStageDropdownStyle(dropdownElement, newStage);
          // Ya confirmó acá: no volver a preguntar en el confirm genérico.
          await dispatchStageChange(opportunityId, newStage, previousStage, dropdownElement, { skipConfirm: true });
        },
        onCancel: () => {
          dropdownElement.value = previousStage;
          updateStageDropdownStyle(dropdownElement, previousStage);
        }
      });
      return;
    }

    await dispatchStageChange(opportunityId, newStage, previousStage, e.target);

  }
});
document.addEventListener('change', async e => {
  if (!e.target.classList.contains('hr-lead-dropdown')) return;

  const oppId   = e.target.dataset.id;
  const rawLead = (e.target.value || '').toLowerCase().trim();
  const newLead = rawLead || null;

  try {
    // 1) Persistir en backend
    const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opp_hr_lead: newLead })
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.error('❌ Error updating opp_hr_lead:', res.status, txt);
      alert('Error updating HR Lead. Please try again.');
      return;
    }

    // 2) Refrescar display (inicial + avatar) en la misma celda
    const wrap = e.target.closest('.hr-lead-cell-wrap');
    if (wrap) {
      const current = wrap.querySelector('.hr-lead');
      if (current) current.outerHTML = hrDisplayHTML(newLead || '');
    }

    // 3) Enviar email de asignación de búsqueda (HR Lead + Angie)
    if (newLead) {
      sendHRLeadAssignmentEmail(oppId, newLead);
      logOpportunityTrack(trackIdFromEl(e.target, `opp-hr-lead-${oppId}`));
    }

  } catch (err) {
    console.error('❌ Network error updating HR Lead:', err);
    alert('Network error. Please try again.');
  }
});
document.addEventListener('change', async e => {
  const el = e.target;
  if (!el.classList.contains('sales-lead-dropdown')) return;

  const oppId   = el.dataset.id;
  const newLead = (el.value || '').toLowerCase();

  try {
    // 1) Persistir en backend
    const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opp_sales_lead: newLead })
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`PATCH sales_lead failed ${res.status}: ${t}`);
    }

    // 2) Refrescar display en la misma celda (iniciales + avatar)
    const wrap = el.closest('.sales-lead-cell-wrap');
    if (wrap) {
      const current = wrap.querySelector('.sales-lead');
      if (current) current.outerHTML = salesDisplayHTML(newLead);
    }
    logOpportunityTrack(trackIdFromEl(el, `opp-sales-lead-${oppId}`));
  } catch (err) {
    console.error('❌ Error updating sales lead:', err);
    alert('Error updating Sales Lead. Please try again.');
  }
});

// Evita que el click en el select burbujee y dispare la redirección por fila
document.addEventListener('click', e => {
  if (e.target.closest('.sales-lead-dropdown')) {
    e.stopPropagation();
  }
}, true);

document.addEventListener('blur', async (e) => {
  if (!e.target.classList.contains('comment-input')) return;
  const input = e.target;
  const oppId = input.dataset.id;
  const field = input.dataset.field === 'motive_close_lost' ? 'motive_close_lost' : 'comments';
  const newComment = input.value;
  const original = input.dataset.originalValue ?? '';
  if (newComment === original) return;

  try {
    const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: newComment })
    });
    if (!res.ok) {
      console.error('Failed to update plain comment', res.status);
      return;
    }
    input.dataset.originalValue = newComment;
    logOpportunityTrack(trackIdFromEl(input, `opp-comment-${oppId}`));
  } catch (err) {
    console.error('Error updating comment', err);
  }
}, true);

  const helloBtn = document.getElementById('helloGPT');
  const chatResponse = document.getElementById('chatResponse');

  if (helloBtn && chatResponse) {
helloBtn.addEventListener('click', async () => {
  console.log("🚀 Enviando solicitud a /ai/hello...");

  try {
    const res = await fetch('https://vinttihub.vintti.com/ai/hello', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });

    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`HTTP ${res.status}: ${errorText}`);
    }

    const data = await res.json();
    console.log("📥 Respuesta recibida:", data);
    chatResponse.innerText = data.message || '❌ No se recibió mensaje.';
  } catch (err) {
    console.error("❌ Error al contactar ChatGPT:", err);
    chatResponse.innerText = 'Ocurrió un error al hablar con ChatGPT.';
  }
});
  }
const summaryLink = document.getElementById('summaryLink');
const currentUserEmail = localStorage.getItem('user_email');
const allowedEmails = ['agustin@vintti.com', 'bahia@vintti.com', 'pgonzales@vintti.com', 
  'lara@vintti.com','agostina@vintti.com','mariano@vintti.com','mia@vintti.com','jazmin@vintti.com'];

if (summaryLink && allowedEmails.includes(currentUserEmail)) {
  summaryLink.style.display = 'flex';  // o '' para usar el de CSS
}

async function initSidebarProfile(){
  // helpers
  function initialsFromName(name=""){
    const parts = String(name).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '—';
    const a = (parts[0]?.[0]||'').toUpperCase();
    const b = (parts[1]?.[0]||'').toUpperCase();
    return (a + b) || a || '—';
  }
  function initialsFromEmail(email=""){
    const local = String(email).split('@')[0] || '';
    if (!local) return '—';
    const bits = local.split(/[._-]+/).filter(Boolean);
    return (bits.length >= 2)
      ? (bits[0][0] + bits[1][0]).toUpperCase()
      : local.slice(0,2).toUpperCase();
  }

  let tile = document.getElementById('sidebarProfile');
  const sidebar = document.querySelector('.sidebar');
  if (!tile && sidebar){
    sidebar.insertAdjacentHTML('beforeend', `
      <a href="profile.html" class="profile-tile" id="sidebarProfile">
        <span class="profile-avatar">
          <img id="profileAvatarImg" alt="" />
          <span id="profileAvatarInitials" class="profile-initials" aria-hidden="true">—</span>
        </span>
        <span class="profile-meta">
          <span id="profileName" class="profile-name">Profile</span>
          <span id="profileEmail" class="profile-email"></span>
        </span>
      </a>
    `);
    tile = document.getElementById('sidebarProfile');
  }
  if (!tile) return;

  const $init   = document.getElementById('profileAvatarInitials');
  const $name   = document.getElementById('profileName');
  const $emailE = document.getElementById('profileEmail');
  const $img    = document.getElementById('profileAvatarImg');

  if ($emailE) { $emailE.textContent = ''; $emailE.style.display = 'none'; }

  const showInitials = (value) => {
    if (!$init || !$img) return;
    $init.style.display = 'grid';
    $init.textContent = value || '—';
    $img.removeAttribute('src');
    $img.style.display = 'none';
  };

  const showAvatar = (src) => {
    if (!$img || !$init) return;
    if (src) {
      $img.src = src;
      $img.style.display = 'block';
      $init.style.display = 'none';
    } else {
      showInitials($init?.textContent || '—');
    }
  };

  // resolve uid
  let uid = null;
  try {
    uid = (typeof window.getCurrentUserId === 'function')
      ? (await window.getCurrentUserId())
      : (Number(localStorage.getItem('user_id')) || null);
  } catch {
    uid = Number(localStorage.getItem('user_id')) || null;
  }

  // link
  const base = 'profile.html';
  tile.href = uid != null ? `${base}?user_id=${encodeURIComponent(uid)}` : base;

  // show email initials immediately
  const email = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '').toLowerCase();
  if ($init) {
    $init.textContent = initialsFromEmail(email);
    $init.style.display = 'grid';
  }

  const cachedAvatar = localStorage.getItem('user_avatar');
  if (cachedAvatar) {
    showAvatar(cachedAvatar);
  } else {
    showInitials($init?.textContent || initialsFromEmail(email));
  }

  // try /users/<uid>, fallback to /profile/me
  let user = null;
  try {
    if (uid != null) {
      const r = await fetch(`${API_BASE}/users/${encodeURIComponent(uid)}?user_id=${encodeURIComponent(uid)}`, { credentials:'include' });
      if (r.ok) user = await r.json();
      else console.debug('[sidebar] /users/<uid> failed:', r.status);
    }
    if (!user) {
      const r2 = await fetch(`${API_BASE}/profile/me${uid!=null?`?user_id=${encodeURIComponent(uid)}`:''}`, { credentials:'include' });
      if (r2.ok) user = await r2.json();
      else console.debug('[sidebar] /profile/me failed:', r2.status);
    }
  } catch (e) {
    console.debug('[sidebar] fetch error:', e);
  }

  const userName = user?.user_name || '';
  if (userName) {
    if ($name) $name.textContent = userName;
    if ($init) $init.textContent = initialsFromName(userName);
  } else if ($name) {
    $name.textContent = 'Profile'; // graceful fallback label
  }

  const avatarSrc = typeof window.resolveUserAvatar === 'function'
    ? window.resolveUserAvatar({
        avatar_url: user?.avatar_url,
        email_vintti: user?.email_vintti || email,
        email: user?.email_vintti || email,
        user_id: user?.user_id ?? uid
      })
    : (user?.avatar_url || '');

  if (avatarSrc) {
    localStorage.setItem('user_avatar', avatarSrc);
    showAvatar(avatarSrc);
  } else {
    showInitials(initialsFromName(userName) || initialsFromEmail(email));
  }

  // ensure visible
  const cs = window.getComputedStyle(tile);
  if (cs.display === 'none') tile.style.display = 'flex';
}
initSidebarProfile();
// === Password reset popup (index) ===
const resetModal       = document.getElementById('passwordResetModal');
const openResetBtn     = document.getElementById('open-reset-modal');
const closeResetBtn    = document.getElementById('close-reset-modal');
const resetForm        = document.getElementById('passwordResetForm');
const resetEmailInput  = document.getElementById('resetEmail');
const resetFeedback    = document.getElementById('resetFeedback');

// Abrir popup
openResetBtn?.addEventListener('click', () => {
  // precargar email desde el campo de login si ya está
  const loginEmail = (document.getElementById('email')?.value || '').trim();
  if (loginEmail) resetEmailInput.value = loginEmail;

  resetFeedback.textContent = '';
  resetFeedback.className = 'reset-feedback';
  resetModal.style.display = 'flex';
});

// Cerrar popup
closeResetBtn?.addEventListener('click', () => {
  resetModal.style.display = 'none';
});

// Cerrar si hacen click en el fondo
resetModal?.addEventListener('click', (e) => {
  if (e.target === resetModal) {
    resetModal.style.display = 'none';
  }
});

// Enviar petición de reset
resetForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = resetEmailInput.value.trim().toLowerCase();

  resetFeedback.textContent = '';
  resetFeedback.className = 'reset-feedback';

  if (!email) {
    resetFeedback.textContent = 'Please enter your email.';
    resetFeedback.classList.add('error');
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/password_reset_request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });

    // Por seguridad, aunque el email no exista el backend debe devolver 200
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.error('❌ password_reset_request failed:', res.status, txt);
      resetFeedback.textContent = 'There was an error sending the reset email. Please try again.';
      resetFeedback.classList.add('error');
      return;
    }

    resetFeedback.textContent = 'If this email exists, a reset link has been sent.';
    resetFeedback.classList.add('ok');
  } catch (err) {
    console.error('❌ Network error in password_reset_request:', err);
    resetFeedback.textContent = 'Network error. Please try again.';
    resetFeedback.classList.add('error');
  }
});





});

function openPopup() {
  document.getElementById('popup').style.display = 'flex';
}

function closePopup() {
  document.getElementById('popup').style.display = 'none';
}

function openOpportunity(id) {
  const url = `opportunity-detail.html?id=${id}`;
  window.open(url, '_blank'); // 👉 abre en nueva pestaña
}

function navigateTo(section) {
  alert(`Navigation to "${section}" would happen here.`);
}

function createColumnFilter(columnIndex, table) {
  document.querySelectorAll('.filter-dropdown').forEach(e => e.remove());

  const columnData = table
  .column(columnIndex)
  .data()
  .toArray()
  .map(item => extractTextFromHTML(item).trim())
  .filter((v, i, a) => v && a.indexOf(v) === i)
  .sort();


  const container = document.createElement('div');
  container.classList.add('filter-dropdown');

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.placeholder = 'Search...';
  container.appendChild(searchInput);

  const checkboxContainer = document.createElement('div');
  checkboxContainer.classList.add('checkbox-list');

  columnData.forEach(value => {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = value;
    label.appendChild(checkbox);
    label.append(' ' + value);
    checkboxContainer.appendChild(label);
  });

  container.appendChild(checkboxContainer);

  const headerCell = document.querySelectorAll('#opportunityTable thead th')[columnIndex];
  headerCell.appendChild(container);

  searchInput.addEventListener('input', () => {
    const searchTerm = searchInput.value.toLowerCase();
    checkboxContainer.querySelectorAll('label').forEach(label => {
      const text = label.textContent.toLowerCase();
      label.style.display = text.includes(searchTerm) ? 'block' : 'none';
    });
  });

  checkboxContainer.addEventListener('change', () => {
    const selected = Array.from(checkboxContainer.querySelectorAll('input:checked')).map(c => c.value);
    table.column(columnIndex).search(selected.length ? selected.join('|') : '', true, false).draw();
  });
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.filter-dropdown') && !e.target.classList.contains('column-filter')) {
    document.querySelectorAll('.filter-dropdown').forEach(e => e.remove());
  }
});

document.getElementById('login-form')?.addEventListener('submit', async function (e) {
  e.preventDefault();                          // ✅ evita que la página se recargue (causante del "Load failed")
  const form = e.currentTarget;
  const email = form.email.value.trim();
  const password = form.password.value;

  // evitemos rechazos del audio en Safari si falla la carga
  document.getElementById('click-sound')?.play().catch(() => {});

  const submitBtn = form.querySelector('button[type="submit"]');
  submitBtn?.setAttribute('disabled', 'disabled');

  try {
    const res = await fetch(API_BASE + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });

    // leer el cuerpo con fallback por si no es JSON (para logs útiles)
    const raw = await res.text();
    let data = {};
    try { data = JSON.parse(raw); } catch {}

    if (!res.ok || !data.success) {
      const msg = (data && (data.message || data.error)) || `HTTP ${res.status}: ${raw}`;
      alert(msg);
      return;
    }

    const nickname = data.nickname;
    localStorage.setItem('user_email', email.toLowerCase());
    // If backend sent user_id, store it; otherwise resolve & cache now
    if (typeof data.user_id === 'number') {
      localStorage.setItem('user_id', String(data.user_id));
    } else {
      getCurrentUserId().catch(()=>{});
    }
    // Si el backend no mandó user_id, resuélvelo fresco (sin cache)
const finalUid = typeof data.user_id === 'number'
  ? Number(data.user_id)
  : (await getCurrentUserId({ force: true })) ?? null;

if (finalUid != null) {
  localStorage.setItem('user_id', String(finalUid));
  localStorage.setItem('user_id_owner_email', email.toLowerCase());
  console.info('✅ [login] user_id (fresh):', finalUid);
} else {
  console.warn('⚠️ [login] Could not resolve user_id for', email);
}

    const avatarSrc = typeof resolveUserAvatar === 'function'
      ? resolveUserAvatar({ email_vintti: email, email })
      : resolveAvatar(email);
    if (avatarSrc) localStorage.setItem('user_avatar', avatarSrc);
    document.getElementById('personalized-greeting').textContent = `Hey ${nickname}, `;
    document.getElementById('login-container').style.display = 'none';
    document.getElementById('welcome-container').style.display = 'block';
    showWelcomeAvatar(email);
    maybeShowBirthdayCelebration({
      email,
      fallbackName: nickname,
      delayMs: 1850,
      onDismiss: () => queueMonthlyMoodRecap({ delayMs: 220 }),
    })
      .then((shown) => {
        if (!shown) return queueMonthlyMoodRecap({ delayMs: 1850 });
        return shown;
      })
      // Si el chequeo de cumpleaños explota (red, perfil sin cargar), el wrapped
      // igual tiene que intentarse: antes se lo comía este catch vacío.
      .catch(() => queueMonthlyMoodRecap({ delayMs: 1850 }));
  } catch (err) {
    console.error('Error en login:', err);
    alert('Ocurrió un error inesperado. Intenta de nuevo más tarde.');
  } finally {
    submitBtn?.removeAttribute('disabled');
  }
});
// 🔧 HAZ GLOBAL el helper para que exista donde lo usas
window.getReplacementCandidateId = function () {
  const input = document.getElementById('replacementCandidate');
  if (!input || !input.value) return null;
  const idStr = String(input.value).split(' - ')[0].trim();
  const id = parseInt(idStr, 10);
  return Number.isFinite(id) ? id : null;
};

// --- Create Opportunity form (drop-in fix de scope) ---
const createOpportunityForm = document.getElementById('createOpportunityForm');
const createButton = createOpportunityForm?.querySelector('.create-btn');
const creditLoopPreviewBanner = document.getElementById('creditLoopPreviewBanner');

// helper seguro para leer el end date del replacement
const getReplacementEndDateEl = () => document.getElementById('replacementEndDate');

if (createOpportunityForm && createButton) {
  let creditLoopPreviewToken = 0;

  const renderCreditLoopPreview = (payload = null) => {
    if (!creditLoopPreviewBanner) return;
    const credits = Number(payload?.available_credits || 0);
    if (!payload?.eligible || credits <= 0) {
      creditLoopPreviewBanner.hidden = true;
      creditLoopPreviewBanner.textContent = '';
      return;
    }
    creditLoopPreviewBanner.textContent = `This account has ${credits} Credit Loop credit available for this model.`;
    creditLoopPreviewBanner.hidden = false;
  };

  const refreshCreditLoopPreview = async () => {
    const clientName = createOpportunityForm.client_name.value.trim();
    const oppModel = createOpportunityForm.opp_model.value;
    const token = ++creditLoopPreviewToken;

    if (!clientName || !oppModel) {
      renderCreditLoopPreview(null);
      return;
    }

    try {
      const res = await fetch(`${API_BASE}/credit-loop/opportunity-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: clientName, opp_model: oppModel }),
        credentials: 'include',
      });
      const payload = await res.json().catch(() => ({}));
      if (token !== creditLoopPreviewToken) return;
      if (!res.ok) {
        renderCreditLoopPreview(null);
        return;
      }
      renderCreditLoopPreview(payload);
    } catch (err) {
      if (token !== creditLoopPreviewToken) return;
      renderCreditLoopPreview(null);
    }
  };

  // Habilitar/deshabilitar botón según campos
  createOpportunityForm.addEventListener('input', () => {
    // Mientras se está creando, el botón queda tomado: tipear en el form no
    // puede volver a habilitarlo (el overlay tapa el mouse, no el teclado).
    if (createButton.classList.contains('is-busy')) return;

    const clientName   = createOpportunityForm.client_name.value.trim();
    const oppModel     = createOpportunityForm.opp_model.value;
    const positionName = createOpportunityForm.position_name.value.trim();
    const salesLead    = createOpportunityForm.sales_lead.value;
    const oppType      = createOpportunityForm.opp_type.value;

    const needsReplacement = oppType === 'Replacement';
    const hasRepCandidate  = !!getReplacementCandidateId();
    const hasRepEndDate    = !!getReplacementEndDateEl()?.value;

    const allFilled = clientName && oppModel && positionName && salesLead && oppType &&
                      (!needsReplacement || (hasRepCandidate && hasRepEndDate));

    createButton.disabled = !allFilled;
    refreshCreditLoopPreview();
  });

  createOpportunityForm.client_name?.addEventListener('change', refreshCreditLoopPreview);
  createOpportunityForm.opp_model?.addEventListener('change', refreshCreditLoopPreview);

  // Submit
  createOpportunityForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const formData = {
      client_name:   createOpportunityForm.client_name.value.trim(),
      opp_model:     createOpportunityForm.opp_model.value,
      position_name: createOpportunityForm.position_name.value.trim(),
      sales_lead:    createOpportunityForm.sales_lead.value,
      opp_type:      createOpportunityForm.opp_type.value,
      opp_stage:     'Deep Dive'
    };

    if (formData.opp_type === 'Replacement') {
      const repId = getReplacementCandidateId();
      const endEl = getReplacementEndDateEl();

      if (!repId) {
        alert('Please select a valid candidate to replace (pick from the list).');
        return;
      }
      if (!endEl?.value) {
        alert('Please select the replacement end date.');
        return;
      }
      formData.replacement_of = repId;
      formData.replacement_end_date = endEl.value;
    }

    // El POST puede tardar unos segundos: feedback ya, y el form bloqueado para
    // que no se dispare dos veces la misma opportunity.
    const restoreCreateBtn = setBtnBusy(createButton, 'Creating…');
    showOppBusy('Creating opportunity…', 'Saving it on the server, one moment.');
    let busyOwned = true;
    const releaseBusy = () => {
      if (!busyOwned) return;
      busyOwned = false;
      hideOppBusy();
      restoreCreateBtn();
    };

    try {
      const response = await fetch(API_BASE + '/opportunities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData)
      });
      const result = await response.json().catch(() => ({}));

      if (response.ok) {
        // El overlay se queda puesto hasta que la recarga pinte la tabla nueva:
        // apagarlo antes deja medio segundo de tabla vieja que parece un error.
        busyOwned = false;
        setOppBusyText('Opportunity created ✨', 'Refreshing the list…');
        logOpportunityTrack('createOpportunityBtn');
        closePopup();
        location.reload();
        return;
      }

      releaseBusy();
      console.log("🔴 Backend error:", result.error);
      alert('Error: ' + (result.error || 'Unexpected error'));
    } catch (err) {
      releaseBusy();
      console.error('Error creating opportunity:', err);
      alert('Connection error. Please try again.');
    } finally {
      releaseBusy();
    }
  });
}


fetch(API_BASE + '/accounts')
  .then(response => response.json())
  .then(accounts => {
    const datalist = document.getElementById('accountList');
    if (!datalist) return;
    accounts.forEach(account => {
      const option = document.createElement('option');
      option.value = account.account_name;
      datalist.appendChild(option);
    });
  })
  .catch(err => {
    console.error('Error loading accounts:', err);
  });
Promise.all([
  fetch(API_BASE + '/users').then(response => response.json()),
  // Los AM activos salen de users.role (hoy Pilar): así un cambio de AM no requiere tocar esta lista.
  // Si falla, seguimos con la allow-list fija.
  fetch(API_BASE + '/users/account-managers')
    .then(response => (response.ok ? response.json() : []))
    .catch(() => [])
])
  .then(([users, accountManagers]) => {
    const salesDropdown = document.getElementById('sales_lead');
    if (!salesDropdown) return;

    // ✅ Allow-list estricta por email (evita confundir Agustin vs Agustina)
    const allowedEmails = new Set([
      'agustin@vintti.com',
      'bahia@vintti.com',
      'lara@vintti.com',
      'mariano@vintti.com',
      'mia@vintti.com'
    ]);
    (Array.isArray(accountManagers) ? accountManagers : []).forEach(am => {
      const email = (am.email_vintti || '').trim().toLowerCase();
      if (email) allowedEmails.add(email);
    });

    // Limpia opciones previas y agrega placeholder
    salesDropdown.innerHTML = '<option disabled selected>Select Sales Lead</option>';

    // Filtra por email exacto (case-insensitive)
    users
      .filter(u => allowedEmails.has((u.email_vintti || '').toLowerCase()))
      // (opcional) orden alfabético por nombre
      .sort((a, b) => a.user_name.localeCompare(b.user_name))
      .forEach(user => {
        const option = document.createElement('option');
        option.value = (user.email_vintti || '').toLowerCase();
        option.textContent = user.user_name; 
        salesDropdown.appendChild(option);
      });

    // 🔒 Defensa extra (por si el backend cambia nombres):
    // elimina cualquier opción que contenga "agustina" en el label
    Array.from(salesDropdown.options).forEach(opt => {
      if (/agustina\b/i.test(opt.textContent)) opt.remove();
    });
  })
  .catch(err => console.error('Error loading sales leads:', err));


function getStagePill(stage) {
  switch (stage) {
    case 'Signed':
      return '<span class="stage-pill stage-signed">Signed</span>';
    case 'Close Win':
      return '<span class="stage-pill stage-closewin">Close Win</span>';
    case 'Closed Lost':
      return '<span class="stage-pill stage-closewin">Closed Lost</span>';
    case 'Negotiating':
      return '<span class="stage-pill stage-negotiating">Negotiating</span>';
    case 'Interviewing':
      return '<span class="stage-pill stage-interviewing">Interviewing</span>';
    case 'Stop':
      return '<span class="stage-pill stage-stop">⏸️ Stop</span>';
    case 'Sourcing':
      return '<span class="stage-pill stage-sourcing">Sourcing</span>';
    case 'NDA Sent':
      return '<span class="stage-pill stage-nda">NDA Sent</span>';
    case 'Deep Dive':
      return '<span class="stage-pill stage-deepdive">Deep Dive</span>';
    default:
      return stage ? `<span class="stage-pill">${stage}</span>` : '—';
  }
}
function extractTextFromHTML(htmlString) {
  const div = document.createElement('div');
  div.innerHTML = htmlString;

  // Caso especial para la columna Stage con <select>
  const select = div.querySelector('select');
  if (select) {
    return select.options[select.selectedIndex].textContent;
  }

  return div.textContent || div.innerText || '';
}

// Particle trail en hover para las burbujas
document.querySelectorAll('.bubble-button').forEach(bubble => {
  bubble.addEventListener('mousemove', e => {
    const particle = document.createElement('span');
    particle.classList.add('bubble-particle');
    particle.style.left = `${e.offsetX}px`;
    particle.style.top = `${e.offsetY}px`;

    bubble.appendChild(particle);

    setTimeout(() => {
      particle.remove();
    }, 500); // la partícula desaparece en 500ms
  });
});
function getStageDropdown(currentStage, opportunityId) {
  const stages = [
    'Signed',
    'Close Win',
    'Closed Lost',
    'Negotiating',
    'Interviewing',
    'Stop',
    'Sourcing',
    'NDA Sent',
    'Deep Dive'
  ];

  const normalized = currentStage?.toLowerCase().replace(/\s/g, '-') || '';
  const isFinalStage = currentStage === 'Close Win' || currentStage === 'Closed Lost';

  let dropdown = `<select class="stage-dropdown stage-color-${normalized}" id="opp-stage-${opportunityId}" data-id="${opportunityId}" data-current-stage="${escapeAttribute(currentStage || '')}" ${isFinalStage ? 'disabled' : ''}>`;

  stages.forEach(stage => {
    const selected = stage === currentStage ? 'selected' : '';
    const label = stage === 'Stop' ? '⏸️ Stop' : stage;
    dropdown += `<option value="${stage}" ${selected}>${label}</option>`;
  });

  dropdown += `</select>`;

  return dropdown;
}

function calculateDaysAgo(dateStr) {
  const date = new Date(dateStr);
  const now = new Date();
  const diffTime = Math.abs(now - date);
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) - 1;
  return diffDays;
}
function calculateDaysBetween(startStr, endStr) {
  if (!startStr || !endStr) return '-';

  const start = new Date(startStr);
  const end   = new Date(endStr);

  if (isNaN(start) || isNaN(end)) return '-';

  const diffMs   = end - start;
  const msPerDay = 1000 * 60 * 60 * 24;

  // diferencia “normal” en días (0 si fue el mismo día, 1 si fue al día siguiente, etc.)
  const diffDays = Math.floor(diffMs / msPerDay);
  return diffDays;
}
function computeDaysSinceBatch(refDateStr) {
  if (!refDateStr) return null;
  const ref = new Date(refDateStr);
  const today = new Date();
  const diffDays = Math.ceil((today - ref) / (1000 * 60 * 60 * 24)) - 1; // mismo criterio que usas
  return diffDays;
}
function colorizeSourcingCell(cell, days) {
  if (!cell) return;

  // Limpia clases previas
  cell.classList.remove('green-cell', 'yellow-cell', 'red-cell');

  // Si no hay días válidos, muestra guion
  if (days == null || Number.isNaN(Number(days))) {
    cell.textContent = '-';
    cell.removeAttribute('title');
    return;
  }

  const n = Number(days);
  let label = String(n);

  // 🎨 Lógica de colores:
  // 0–1 días  → verde
  // 2–3 días  → amarillo
  // 4+ días   → rojo + ⚠️
  if (n >= 4) {
    cell.classList.add('red-cell');
    label = `${n} ⚠️`;
  } else if (n >= 2) {
    cell.classList.add('yellow-cell');
    label = `${n} ⏳`;
  } else if (n >= 0) {
    cell.classList.add('green-cell');
    label = `${n} 🌱`;
  }

  cell.textContent = label;
  cell.title = `Days since sourcing: ${n}`;
}


function openSourcingPopup(opportunityId, dropdownElement) {
  // Este GET decide QUÉ popup abrir, así que hasta que vuelve no pasa nada
  // visible después de elegir "Sourcing": overlay mientras tanto.
  showOppBusy('Loading opportunity…', 'Checking the current start date.');

  fetch(`${API_BASE}/opportunities/${opportunityId}`)
    .then(res => {
      if (!res.ok) throw new Error(`GET /opportunities ${res.status}`);
      return res.json();
    })
    .then(opportunity => {
      const hasStartDate = opportunity.nda_signature_or_start_date;

      if (!hasStartDate) {
        // 🟢 Primera vez: abrir popup antigua
        const popup = document.getElementById('sourcingPopup');
        popup.style.display = 'flex';

        const saveBtn = document.getElementById('saveSourcingDate');
        saveBtn.onclick = async () => {
          const date = document.getElementById('sourcingDate').value;
          if (!date) return alert('Please select a date.');

          const restoreSaveBtn = setBtnBusy(saveBtn, 'Saving…');
          showOppBusy('Moving to Sourcing…', 'Saving the start date and the new stage.');

          try {
            const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/fields`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ nda_signature_or_start_date: date })
            });
            if (!res.ok) throw new Error(`fields PATCH ${res.status}`);

            await patchOpportunityStage(opportunityId, 'Sourcing', dropdownElement);
            logOpportunityTrack('saveSourcingDate');
            closeSourcingPopup();
          } catch (err) {
            console.error('❌ Sourcing save failed:', err);
            alert('Error saving the sourcing date. Please try again.');
          } finally {
            hideOppBusy();
            restoreSaveBtn();
          }
        };
      } else {
        // 🔁 Ya tiene start_date: abrir nueva popup
        const popup = document.getElementById('newSourcingPopup');
        popup.style.display = 'flex';

        const saveNewBtn = document.getElementById('saveNewSourcing');
        saveNewBtn.onclick = async () => {
          const date = document.getElementById('newSourcingDate').value;
          if (!date) return alert('Please select a date.');

          const hr_lead = opportunity.opp_hr_lead;
          if (!hr_lead) return alert('HR Lead is missing.');

          const restoreSaveBtn = setBtnBusy(saveNewBtn, 'Saving…');
          showOppBusy('Moving to Sourcing…', 'Saving the new sourcing round.');

          try {
            const res = await fetch(API_BASE + '/sourcing', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                opportunity_id: opportunityId,
                user_id: hr_lead,
                since_sourcing: date
              })
            });
            if (!res.ok) throw new Error(`POST /sourcing ${res.status}`);

            await patchOpportunityStage(opportunityId, 'Sourcing', dropdownElement);
            logOpportunityTrack('saveNewSourcing');
            closeNewSourcingPopup();
          } catch (err) {
            console.error('❌ New sourcing save failed:', err);
            alert('Error saving the sourcing date. Please try again.');
          } finally {
            hideOppBusy();
            restoreSaveBtn();
          }
        };
      }
    })
    .catch(err => {
      // Antes fallaba en silencio: el dropdown quedaba en Sourcing sin popup.
      console.error('❌ Could not open the sourcing popup:', err);
      alert('Could not load this opportunity. Please try again.');
      const previousStage = dropdownElement?.getAttribute('data-current-stage') || '';
      if (dropdownElement && previousStage) {
        dropdownElement.value = previousStage;
        updateStageDropdownStyle(dropdownElement, previousStage);
      }
    })
    .finally(() => hideOppBusy());
}
// —— Close Win: autocomplete rápido ——
const CW_CACHE = new Map(); // término -> resultados [{id,name}]
let cwAbort = null;
let cwSelIndex = -1;
let cwResults = [];
let cwSelectedId = null;

function renderCloseWinList(items){
  const list = document.getElementById('closeWinHireList');
  list.innerHTML = '';

  if (!items.length){
    list.innerHTML = `<div class="autocomplete-empty">No candidates match that name.</div>`;
  } else {
    const term = (document.getElementById('closeWinHireInput')?.value || '');
    items.forEach((it, idx) => {
      const row = document.createElement('div');
      row.className = 'autocomplete-item cw-item';
      row.setAttribute('role','option');
      row.setAttribute('data-id', it.candidate_id);

      const name = String(it.name || '').replace(/\s+/g, ' ').trim();
      const avatar = document.createElement('span');
      avatar.className = 'cw-avatar';
      avatar.textContent = (name.charAt(0) || '?').toUpperCase();

      const nameEl = document.createElement('span');
      nameEl.className = 'cw-name';
      appendCloseWinHighlighted(nameEl, name, term);

      const idEl = document.createElement('span');
      idEl.className = 'cw-id';
      idEl.textContent = `#${it.candidate_id}`;

      row.append(avatar, nameEl, idEl);
      row.addEventListener('mousedown', (e) => {
        // mousedown para que no pierda foco el input antes de click
        pickCloseWinCandidate(idx);
        e.preventDefault();
      });
      list.appendChild(row);
    });
  }
  list.style.display = 'block';
}

// Resalta en negrita cada palabra buscada dentro del nombre, sin distinguir
// mayúsculas ni tildes (igual que search_candidates en el backend). Arma nodos
// de texto: el nombre nunca pasa por innerHTML.
function appendCloseWinHighlighted(el, name, term){
  const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  // Cada letra precompuesta queda en 1 caracter al plegarla: los índices coinciden.
  const folded = name.split('').map((ch) => fold(ch).charAt(0) || ch).join('');
  const marks = new Array(name.length).fill(false);
  fold(term).split(/\s+/).filter(Boolean).forEach((tok) => {
    const at = folded.indexOf(tok);
    if (at >= 0) for (let i = at; i < at + tok.length && i < marks.length; i++) marks[i] = true;
  });
  let i = 0;
  while (i < name.length){
    const on = marks[i];
    let j = i;
    while (j < name.length && marks[j] === on) j++;
    const chunk = name.slice(i, j);
    if (on){
      const b = document.createElement('mark');
      b.textContent = chunk;
      el.appendChild(b);
    } else {
      el.appendChild(document.createTextNode(chunk));
    }
    i = j;
  }
}

function highlightCloseWinItem(newIndex){
  const list = document.getElementById('closeWinHireList');
  const items = Array.from(list.querySelectorAll('.autocomplete-item'));
  items.forEach((el,i)=> el.setAttribute('aria-selected', i===newIndex ? 'true':'false'));
}

function pickCloseWinCandidate(index){
  const input = document.getElementById('closeWinHireInput');
  const list  = document.getElementById('closeWinHireList');
  const item  = cwResults[index];
  if (!item) return;
  input.value = String(item.name || '').replace(/\s+/g, ' ').trim();
  input.classList.add('cw-picked');
  cwSelectedId = item.candidate_id;
  list.style.display = 'none';
}

async function queryCandidates(term){
  const q = term.trim();
  if (q.length < 2) return [];
  if (CW_CACHE.has(q)) return CW_CACHE.get(q);

  // cancela request anterior
  if (cwAbort) cwAbort.abort();
  cwAbort = new AbortController();

  const url = `${API_BASE}/candidates?search=${encodeURIComponent(q)}`;
  const res = await fetch(url, { signal: cwAbort.signal });
  const data = await res.json();
  CW_CACHE.set(q, data || []);
  return data || [];
}

function setupCloseWinAutocomplete(){
  const input = document.getElementById('closeWinHireInput');
  const list  = document.getElementById('closeWinHireList');
  if (!input || !list) return;

  let t = null;
  input.addEventListener('input', () => {
    cwSelectedId = null;      // si cambia el texto, invalida selección previa
    input.classList.remove('cw-picked');
    clearTimeout(t);
    const term = input.value;
    if (term.trim().length < 2){
      list.style.display = 'none';
      return;
    }
    t = setTimeout(async () => {
      try{
        cwResults = await queryCandidates(term);
        cwSelIndex = -1;
        renderCloseWinList(cwResults);
      } catch(e){
        if (e.name !== 'AbortError') {
          console.error('CW search error:', e);
        }
      }
    }, 220); // debounce
  });

  input.addEventListener('keydown', (e) => {
    if (list.style.display !== 'block') return;
    const max = cwResults.length - 1;
    if (e.key === 'ArrowDown'){
      e.preventDefault();
      cwSelIndex = Math.min(max, cwSelIndex + 1);
      highlightCloseWinItem(cwSelIndex);
    } else if (e.key === 'ArrowUp'){
      e.preventDefault();
      cwSelIndex = Math.max(0, cwSelIndex - 1);
      highlightCloseWinItem(cwSelIndex);
    } else if (e.key === 'Enter'){
      if (cwSelIndex >= 0){
        e.preventDefault();
        pickCloseWinCandidate(cwSelIndex);
      }
    } else if (e.key === 'Escape'){
      list.style.display = 'none';
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#closeWinHireBox')) {
      list.style.display = 'none';
    }
  });
}


// Popup Signed / Close Win (same modal, different required fields)
async function openCloseWinPopup(opportunityId, dropdownElement, { mode = 'signed' } = {}) {
  const popup = document.getElementById('closeWinPopup');
  const titleEl = document.getElementById('closeWinTitle');
  const hireLabel = document.querySelector('label[for="closeWinHireInput"]');
  const hireBox = document.getElementById('closeWinHireBox');
  const dateLabel = document.querySelector('label[for="closeWinDate"]');
  const dateInput = document.getElementById('closeWinDate');
  const mktLabel = document.getElementById('closeWinMktLabel');
  const mktBox = document.getElementById('closeWinMktBox');
  const mktInputs = mktBox ? Array.from(mktBox.querySelectorAll('input[name="closeWinMkt"]')) : [];
  const hireInput = document.getElementById('closeWinHireInput');
  popup.style.display = 'flex';

  const isSignedMode = mode === 'signed';

  // El contratado se enlaza en el paso Signed. Una opp que salta directo a
  // Close Win (típico en Replacements, donde el deal ya estaba cerrado) llegaba
  // acá con candidato_contratado en NULL y se cerraba SIN hire: sin pestaña Hire
  // para cargar salary/fee, sin mail de Close Win y con el crédito del Credit
  // Loop en $0. El único aviso era un alert al final, fácil de saltear.
  // Cuando falta, este popup también pide el candidato antes de dejar cerrar.
  let existingHireId = null;
  if (!isSignedMode) {
    showOppBusy('Loading opportunity…', 'Checking the hired candidate.');
    try {
      existingHireId = await getHiredCandidateIdFromOpportunity(opportunityId);
    } finally {
      hideOppBusy();
    }
  }
  const missingHire = !isSignedMode && !existingHireId;
  const showHire = isSignedMode || missingHire;

  popup.classList.toggle('signed-mode', isSignedMode);
  popup.classList.toggle('close-win-mode', !isSignedMode);
  popup.classList.toggle('needs-hire', missingHire);

  if (titleEl) {
    titleEl.textContent = isSignedMode
      ? 'Select Hired Candidate'
      : (missingHire ? 'Set Close Win Info' : 'Set Close Win Date');
  }
  if (hireLabel) hireLabel.style.display = showHire ? '' : 'none';
  if (hireBox) hireBox.style.display = showHire ? '' : 'none';
  if (dateLabel) dateLabel.style.display = isSignedMode ? 'none' : '';
  if (dateInput) dateInput.style.display = isSignedMode ? 'none' : '';
  // MKT Collab sólo en Close Win: es lo que HubSpot pide al cerrar el deal.
  if (mktLabel) mktLabel.style.display = isSignedMode ? 'none' : '';
  if (mktBox) mktBox.style.display = isSignedMode ? 'none' : '';
  mktInputs.forEach((i) => { i.checked = false; });

  if (showHire) {
    // inicializa autocomplete solo cuando se necesita seleccionar candidato
    setupCloseWinAutocomplete();
    cwSelectedId = null;
    if (hireInput) { hireInput.value = ''; hireInput.classList.remove('cw-picked'); }
  }
  if (dateInput) dateInput.value = '';
  const hireList = document.getElementById('closeWinHireList');
  if (hireList) hireList.style.display = 'none';

  const saveBtn = document.getElementById('saveCloseWin');
  saveBtn.onclick = async () => {
    const date = document.getElementById('closeWinDate').value;

    // Validaciones primero: recién después se toma el overlay.
    if (isSignedMode && !cwSelectedId) {
      alert('Please select a hire.');
      return;
    }
    if (!isSignedMode) {
      if (!date) {
        alert('Please select a close date.');
        return;
      }
      if (missingHire && !cwSelectedId) {
        alert('Please select the hired candidate.');
        return;
      }
      // Obligatorio igual que en HubSpot. Si no hubo colaboración, la opción es
      // "No Collab": dejarlo vacío haría que el deal quede sin un campo requerido.
      if (!mktInputs.some((i) => i.checked)) {
        alert('Please select at least one MKT Collab option (use "No Collab" if there was none).');
        return;
      }
    }

    // Este flujo son 3-4 requests encadenados: es el más lento de todos.
    const restoreSaveBtn = setBtnBusy(saveBtn, 'Saving…');
    showOppBusy(
      isSignedMode ? 'Marking as Signed…' : 'Saving Close Win…',
      'Linking the hire and updating the stage.'
    );
    let busyOwned = true;
    const releaseBusy = () => {
      if (!busyOwned) return;
      busyOwned = false;
      hideOppBusy();
      restoreSaveBtn();
    };

    try {
      if (isSignedMode) {
        // ✅ tomamos el ID “real” (no split de texto)
        const candidateId = cwSelectedId;

        // 1) Guardar contratado en opportunity (sin close date en Signed)
        await patchOppFields(opportunityId, {
          candidato_contratado: candidateId
        });

        // 2) Asegurar hire_opportunity
        const res2 = await fetch(`${API_BASE}/candidates/${candidateId}/hire`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ opportunity_id: Number(opportunityId) })
        });
        if (!res2.ok) throw new Error(await res2.text());

        // 3) Cambiar stage
        await patchOpportunityStage(opportunityId, 'Signed', dropdownElement);
        logOpportunityTrack('saveSigned');

        // 4) Cerrar y redirigir (el overlay queda hasta que carga la otra página)
        popup.style.display = 'none';
        busyOwned = false;
        setOppBusyText('Opening the hire…', 'Taking you to the candidate page.');
        localStorage.setItem('fromCloseWin', 'true');
        window.location.href = `candidate-details.html?id=${candidateId}#hire`;
        return;
      }

      // Si la opp llega sin contratado, lo enlazamos ANTES de mover el stage:
      // el mail de Close Win y el sync del Credit Loop corren justo después de
      // patchOpportunityStage y los dos necesitan el candidato ya cargado.
      if (missingHire) {
        await patchOppFields(opportunityId, { candidato_contratado: cwSelectedId });
        const hireRes = await fetch(`${API_BASE}/candidates/${cwSelectedId}/hire`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ opportunity_id: Number(opportunityId) })
        });
        if (!hireRes.ok) throw new Error(await hireRes.text());
      }

      // Close Win: guardar fecha de cierre + MKT Collab, después cambiar stage.
      // Van ANTES del cambio de stage porque el push a HubSpot se dispara dentro
      // de patchOpportunityStage y lee estas dos columnas de la base.
      await patchOppFields(opportunityId, {
        opp_close_date: date,
        mkt_collab: mktInputs.filter((i) => i.checked).map((i) => i.value).join(';')
      });
      await patchOpportunityStage(opportunityId, 'Close Win', dropdownElement);
      logOpportunityTrack('saveCloseWin');
      popup.style.display = 'none';

      const hiredCandidateId = await getHiredCandidateIdFromOpportunity(opportunityId);
      if (hiredCandidateId) {
        busyOwned = false;
        setOppBusyText('Opening the hire…', 'Taking you to the candidate page.');
        localStorage.setItem('fromCloseWin', 'true');
        window.location.href = `candidate-details.html?id=${hiredCandidateId}#hire`;
        return;
      }

      releaseBusy();
      alert('Close Win saved, but no hired candidate is linked yet.');
    } catch (err) {
      releaseBusy();
      console.error(`❌ ${isSignedMode ? 'Signed' : 'Close Win'} flow failed:`, err);
      alert(`${isSignedMode ? 'Signed' : 'Close Win'} failed:\n${err.message}`);
    } finally {
      releaseBusy();
    }
  };
}

async function getHiredCandidateIdFromOpportunity(opportunityId) {
  try {
    const res = await fetch(`${API_BASE}/opportunities/${encodeURIComponent(opportunityId)}`, {
      credentials: 'include'
    });
    if (!res.ok) return null;
    const opp = await res.json();
    const hiredId = Number(opp?.candidato_contratado);
    return Number.isFinite(hiredId) && hiredId > 0 ? hiredId : null;
  } catch (err) {
    console.warn('Could not resolve hired candidate for Close Win redirect:', err);
    return null;
  }
}

function loadCandidatesForCloseWin() {
  fetch(API_BASE + '/candidates')
    .then(response => response.json())
    .then(candidates => {
      const datalist = document.getElementById('closeWinCandidates');
      datalist.innerHTML = '';
      candidates.forEach(candidate => {
        const option = document.createElement('option');
        option.value = candidate.candidate_id + ' - ' + candidate.name;
        datalist.appendChild(option);
      });
    });
}
function closeSourcingPopup() {
  document.getElementById('sourcingPopup').style.display = 'none';
}
function closeNewSourcingPopup() {
  document.getElementById('newSourcingPopup').style.display = 'none';
}

function closeCloseWinPopup() {
  document.getElementById('closeWinPopup').style.display = 'none';
}
async function patchOpportunityStage(opportunityId, newStage, dropdownElement) {
  // Único camino por el que pasan TODOS los cambios de stage (directos y desde
  // los popups), así que el overlay vive acá. Los alerts salen después del
  // finally para no quedar encima del spinner.
  showOppBusy('Updating stage…', `Moving this opportunity to "${newStage}".`);
  let errorMessage = null;

  try {
    const response = await fetch(`${API_BASE}/opportunities/${opportunityId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opp_stage: newStage })
    });

    const result = await response.json().catch(() => ({}));

    if (response.ok) {
      if (dropdownElement) {
        dropdownElement.setAttribute('data-current-stage', newStage);
        if (typeof window.updateStageDropdownStyle === 'function') {
          window.updateStageDropdownStyle(dropdownElement, newStage);
        }
      }
      const toast = document.getElementById('stage-toast');
      toast.textContent = '✨ Stage updated!';
      toast.style.display = 'inline-block';
      toast.classList.remove('sparkle-show'); // para reiniciar si se repite
      void toast.offsetWidth; // forzar reflow
      toast.classList.add('sparkle-show');

      logOpportunityTrack(trackIdFromEl(dropdownElement, `opp-stage-${opportunityId}`));

      setTimeout(() => {
        toast.style.display = 'none';
      }, 3000);
    } else {
      console.error('❌ Error updating stage:', result.error || result);
      errorMessage = 'Error updating stage: ' + (result.error || 'Unexpected error');
    }
  } catch (err) {
    console.error('❌ Network error updating stage:', err);
    errorMessage = 'Network error. Please try again.';
  } finally {
    hideOppBusy();
  }

  if (errorMessage) {
    // force: si falla, el overlay se cae entero aunque el flujo de afuera
    // (popup de sourcing/close win) todavía lo tuviera tomado.
    hideOppBusy({ force: true });
    alert(errorMessage);
    return false;
  }
  return true;
}
function openCloseLostPopup(opportunityId, dropdownElement) {
  const popup = document.getElementById('closeLostPopup');
  popup.style.display = 'flex';

  const saveBtn = document.getElementById('saveCloseLost');
  saveBtn.onclick = async () => {
    const closeDate = document.getElementById('closeLostDate').value;
    const motive    = document.getElementById('closeLostReason').value;
    const details   = (document.getElementById('closeLostDetails')?.value || '').trim();

    if (!closeDate || !motive) {
      alert("Please fill in both date and reason.");
      return;
    }

    // Construimos el payload
    const payload = {
      opp_close_date:   closeDate,
      motive_close_lost: motive
    };

    // Solo mandamos details si hay algo escrito (opcional)
    if (details) {
      payload.details_close_lost = details;
    }

    const restoreSaveBtn = setBtnBusy(saveBtn, 'Saving…');
    showOppBusy('Closing this opportunity…', 'Saving the close date and the reason.');

    try {
      // Guardar en DB
      const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/fields`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error(`fields PATCH ${res.status}`);

      await patchOpportunityStage(opportunityId, 'Closed Lost', dropdownElement);
      logOpportunityTrack('saveCloseLost');
      closeCloseLostPopup();
    } catch (err) {
      console.error('❌ Closed Lost save failed:', err);
      alert('Error saving the Closed Lost details. Please try again.');
    } finally {
      hideOppBusy();
      restoreSaveBtn();
    }
  };
}

function closeCloseLostPopup() {
  document.getElementById('closeLostPopup').style.display = 'none';
}
async function patchOppFields(oppId, payload) {
  console.log("📤 PATCH /opportunities/%s/fields", oppId, payload);
  const res = await fetch(`${API_BASE}/opportunities/${oppId}/fields`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  if (!res.ok) {
    console.error('❌ fields PATCH failed:', res.status, text);
    throw new Error(`fields PATCH ${res.status}: ${text}`);
  }
  try { return JSON.parse(text); } catch { return text; }
}
// --- Equipments(visibilidad por email) ---
(() => {
  const eq = document.getElementById('equipmentsLink');
  if (!eq) return;

  const currentUserEmail = (localStorage.getItem('user_email') || '').toLowerCase();
  const equipmentsAllowed = [
    'pgonzales@vintti.com',
    'jazmin@vintti.com',
    'agustin@vintti.com',
    'lara@vintti.com'
  ];

  eq.style.display = equipmentsAllowed.includes(currentUserEmail) ? 'flex' : 'none';
})();
// --- Dashboard + Management Metrics (usar botones del HTML con iconos) ---
(() => {
  const currentUserEmail = (localStorage.getItem('user_email') || '').toLowerCase();
  const DASH_ALLOWED = new Set([
    'agustin@vintti.com',
    'pgonzales@vintti.com',
    'lara@vintti.com',
    'bahia@vintti.com',
    'agostina@vintti.com',
    'mia@vintti.com',
    'jazmin@vintti.com'
  ]);

  const dash = document.getElementById('dashboardLink');
  const mgmt = document.getElementById('managementMetricsLink');

  if (!DASH_ALLOWED.has(currentUserEmail)) {
    if (dash) dash.style.display = 'none';
    if (mgmt) mgmt.style.display = 'none';
    return;
  }

  if (dash) dash.style.display = 'flex';
  if (mgmt) mgmt.style.display = 'flex';
})();
// --- Sales Metrics ---
(() => {
  const currentUserEmail = (localStorage.getItem('user_email') || '').toLowerCase();
  const SALES_ALLOWED = new Set([
    'agustin@vintti.com',
    'pgonzales@vintti.com',
    'lara@vintti.com',
    'bahia@vintti.com',
    'mariano@vintti.com',
    'mia@vintti.com'
  ]);

  const sales = document.getElementById('salesLink');

  if (!SALES_ALLOWED.has(currentUserEmail)) {
    if (sales) sales.style.display = 'none';
    return;
  }

  if (sales) sales.style.display = 'flex';
})();

window.addEventListener('pageshow', () => {
  const tableCard = document.querySelector('.table-card');
  if (!tableCard) return;                 // ⬅️ evita el error en index
  if (tableCard.classList.contains('exit-left')) {
    tableCard.classList.remove('exit-left');
    tableCard.style.opacity = '1';
    tableCard.style.transform = 'translateX(0)';
  }
});
// --- HR initials (dos letras) ---
const HR_INITIALS_BY_EMAIL = {
  'agostina@vintti.com':                'AC',
  'jazmin@vintti.com':                  'JP',
  'pilar@vintti.com':                   'PL',
  'josefina@vintti.com':                'JP',
  'constanza@vintti.com':               'CL',
  'julieta@vintti.com':                 'JG',
  'paz@vintti.com':                     'PL',
  'valentina@vintti.com':               'VV'
};

function initialsForHRLead(emailOrName) {
  const s = String(emailOrName || '').trim().toLowerCase();

  if (!s) return '—';

  if (HR_INITIALS_BY_EMAIL[s]) return HR_INITIALS_BY_EMAIL[s];

  // Distinción por nombre
  if (s.includes('pilar') && s.includes('flores'))     return 'PL'; // si la Pilar anterior es López
  // fallback histórico (si solo dice "Pilar", asumimos la de siempre)
  if (s === 'pilar' || s.includes('pilar')) return 'PL';

  if (s.includes('agostina') && s.includes('ferrari'))  return 'AF';
  if (s.includes('agostina')) return 'AC';
  if (s.includes('jazmin'))   return 'JP';
  if (s.includes('valentina')) return 'VV';
  if (s.includes('paz'))      return 'PZ';

  return '—';
}

// HTML visible (inicial + avatar). El select va encima, invisible, para que abra con nombres completos.
function hrDisplayHTML(email) {
  const initials = initialsForHRLead(email);
  const avatar   = typeof resolveUserAvatar === 'function'
    ? resolveUserAvatar({ email_vintti: email, email })
    : resolveAvatar(email);
  const nameTip  = displayNameForHR(email);

  // Mostramos SOLO el avatar cuando existe; las iniciales quedan como fallback
  // (ocultas), y reaparecen si la imagen falla (onerror).
  const img = avatar
    ? `<img class="lead-avatar" src="${avatar}" alt="" loading="lazy" onerror="this.style.display='none';var b=this.parentNode.querySelector('.lead-bubble');if(b)b.style.display='inline-flex';">`
    : '';
  const bubble = `<span class="lead-bubble"${avatar ? ' style="display:none;"' : ''}>${initials}</span>`;
  return `
    <div class="hr-lead lead-tip" data-tip="${escapeHtml(nameTip)}">
      ${bubble}
      ${img}
    </div>
  `;
}

function salesDisplayHTML(emailOrName) {
  const key      = String(emailOrName || '').toLowerCase();
  const initials = initialsForSalesLead(key);
  const bubbleCl = badgeClassForSalesLead(key);
  const avatar   = typeof resolveUserAvatar === 'function'
    ? resolveUserAvatar({ email_vintti: key, email: key })
    : resolveAvatar(key);
  const nameTip  = displayNameForSales(emailOrName);

  // Mostramos SOLO el avatar cuando existe; las iniciales quedan como fallback
  // (ocultas), y reaparecen si la imagen falla (onerror).
  const img = avatar
    ? `<img class="lead-avatar" src="${avatar}" alt="" loading="lazy" onerror="this.style.display='none';var b=this.parentNode.querySelector('.lead-bubble');if(b)b.style.display='inline-flex';">`
    : '';
  const bubble = `<span class="lead-bubble ${bubbleCl}"${avatar ? ' style="display:none;"' : ''}>${initials}</span>`;
  return `
    <div class="sales-lead lead-tip" data-tip="${escapeHtml(nameTip)}">
      ${bubble}
      ${img}
    </div>
  `;
}

// Celda completa: display visible + <select> (opciones con nombres completos)
function getHRLeadCell(opp) {
  const email = opp.opp_hr_lead || '';
  return `
    <div class="hr-lead-cell-wrap" style="position:relative;min-height:28px;">
      ${hrDisplayHTML(email)}
      <select class="hr-lead-dropdown"
              id="opp-hr-lead-${opp.opportunity_id}"
              data-id="${opp.opportunity_id}"
              style="position:absolute;inset:0;opacity:0;width:100%;height:100%;cursor:pointer;">
        ${generateHROptions(opp.opp_hr_lead)}
      </select>
    </div>
  `;
}


function showLoginAvatar(email) {
  const img = document.getElementById('login-avatar');
  if (!img) return;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const src = typeof resolveUserAvatar === 'function'
    ? resolveUserAvatar({ email_vintti: normalizedEmail, email: normalizedEmail })
    : resolveAvatar(email);
  if (src) {
    img.src = src;
    img.style.display = 'block';
  } else {
    img.removeAttribute('src');
    img.style.display = 'none';
  }
  hydrateAvatarForEmail(normalizedEmail).then((fetchedSrc) => {
    if (!fetchedSrc || !emailInputEl) return;
    if (String(emailInputEl.value || '').trim().toLowerCase() !== normalizedEmail) return;
    img.src = fetchedSrc;
    img.style.display = 'block';
  });
}

function showWelcomeAvatar(email) {
  const img = document.getElementById('welcome-avatar');
  if (!img) return;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const src = typeof resolveUserAvatar === 'function'
    ? resolveUserAvatar({ email_vintti: normalizedEmail, email: normalizedEmail })
    : resolveAvatar(email);
  if (src) {
    img.src = src;
    img.style.display = 'inline-block';
  } else {
    img.removeAttribute('src');
    img.style.display = 'none';
  }
  hydrateAvatarForEmail(normalizedEmail).then((fetchedSrc) => {
    if (!fetchedSrc) return;
    img.src = fetchedSrc;
    img.style.display = 'inline-block';
  });
}

// Mientras el usuario escribe el email en el login
const emailInputEl = document.getElementById('email');
emailInputEl?.addEventListener('input', () => {
  showLoginAvatar(emailInputEl.value);
});
emailInputEl?.addEventListener('blur', () => {
  showLoginAvatar(emailInputEl.value);
});

// Si ya había un email prellenado (autofill del navegador), refleja el avatar
if (emailInputEl && emailInputEl.value) {
  showLoginAvatar(emailInputEl.value);
}
function safePlay(id) {
  const el = document.getElementById(id);
  if (!el) return;
  try {
    el.currentTime = 0;
    const p = el.play();
    if (p && typeof p.catch === 'function') {
      p.catch(err => console.debug('🔇 Click sound blocked/failed:', err));
    }
  } catch (e) {
    console.debug('🔇 Click sound exception:', e);
  }
}
// Map de email -> avatar ya lo tienes en AVATAR_BY_EMAIL y resolveAvatar()

// Detecta email del sales lead si viene en el objeto; si no, infiere por el nombre
function emailForSalesLead(opp) {
  if (opp?.opp_sales_lead) return String(opp.opp_sales_lead).toLowerCase();
  if (opp?.sales_lead) return String(opp.sales_lead).toLowerCase();
  const name = (opp?.sales_lead_name || '').toLowerCase();
  if (name) {
    const match = (window.allowedSalesUsers || []).find(u => String(u.user_name || '').toLowerCase() === name);
    if (match?.email_vintti) return match.email_vintti;
  }
  if (name.includes('bahia'))   return 'bahia@vintti.com';
  if (name.includes('lara'))    return 'lara@vintti.com';
  if (name.includes('agustin')) return 'agustin@vintti.com';
  if (name.includes('mariano')) return 'mariano@vintti.com';
  if (name.includes('mia'))     return 'mia@vintti.com';
  if (name.includes('pilar'))   return 'pilar@vintti.com';
  return '';
}

// Iniciales pedidas: Bahía → BL, Lara → LR, Agustín → AR
// Iniciales de quien no este en la lista de arriba. Antes caia en '--' y por eso Pilar
// aparecia como "--" en la columna Sales Lead al pasar a ser AM: la lista tenia cinco
// nombres escritos a mano y ella no estaba. Con esto, alguien nuevo muestra algo
// razonable sin que haya que tocar codigo.
function initialsFallback(key = '') {
  const raw = String(key || '').trim().toLowerCase();
  if (!raw) return '--';
  const local = raw.includes('@') ? raw.split('@')[0] : raw;
  const partes = local.split(/[^a-z\u00e0-\u00ff]+/i).filter(Boolean);
  if (!partes.length) return '--';
  const letras = partes.length >= 2
    ? partes[0][0] + partes[1][0]
    : partes[0].slice(0, 2);
  return letras.toUpperCase();
}

function initialsForSalesLead(key) {
  if (key.includes('bahia')   || key.includes('bahia@'))   return 'BL';
  if (key.includes('lara')    || key.includes('lara@'))    return 'LR';
  if (key.includes('mariano')    || key.includes('marian@'))    return 'MS';
  if (key.includes('mia')) return 'MC';
  if (key.includes('agustin')) return 'AM';
  if (key.includes('pilar')) return 'PL';
  return initialsFallback(key);
}

// Clase de color de la burbuja
function badgeClassForSalesLead(key) {
  if (key.includes('bahia')   || key.includes('bahia@'))   return 'bl';
  if (key.includes('lara')    || key.includes('lara@'))    return 'lr';
  if (key.includes('mariano')    || key.includes('marian@'))    return 'ms';
  if (key.includes('mia')) return '';
  if (key.includes('agustin')) return 'am';
  return '';
}

function getSalesLeadCell(opp) {
  // email guardado o inferido
  const email = (emailForSalesLead(opp) || '').toLowerCase();
  const fullName = opp.sales_lead_name || ''; // para filtros

  return `
    <div class="sales-lead-cell-wrap" style="position:relative;min-height:28px;">
      ${salesDisplayHTML(email || fullName)}
      <span class="sr-only" style="display:none">${fullName}</span>
      <select class="sales-lead-dropdown"
              id="opp-sales-lead-${opp.opportunity_id}"
              data-id="${opp.opportunity_id}"
              style="position:absolute;inset:0;opacity:0;width:100%;height:100%;cursor:pointer;">
        ${window.generateSalesOptions(email)}
      </select>
    </div>
  `;
}


function getTypeBadge(type) {
  const t = String(type || '').toLowerCase();
  if (t.startsWith('new'))         return '<span class="type-badge N">N</span>';
  if (t.startsWith('replacement')) return '<span class="type-badge R">R</span>';
  return type || '';
}

window.getCurrentUserEmail = getCurrentUserEmail;
window.getCurrentUserId    = getCurrentUserId;

// --- evita duplicados por cambios rápidos / re-renders ---
window._negotiatingEmailSent = window._negotiatingEmailSent || new Set();
window._closeWinStageEmailSent = window._closeWinStageEmailSent || new Set();
window._closedLostStageEmailSent = window._closedLostStageEmailSent || new Set();
window._signedResigRefReminderTriggered = window._signedResigRefReminderTriggered || new Set();

/**
 * Obtiene info clave de la opp, resuelve el client_name desde accounts y envía email en HTML.
 */
async function sendNegotiatingReminder(opportunityId){
  try {
    // evita re-envíos en la misma sesión
    if (window._negotiatingEmailSent.has(opportunityId)) return;

    // 1) Traer detalles de la oportunidad
    const r = await fetch(`${API_BASE}/opportunities/${opportunityId}`, { credentials: 'include' });
    if (!r.ok) throw new Error(`GET opp ${opportunityId} failed ${r.status}`);
    const opp = await r.json();

    const hrEmail = String(opp.opp_hr_lead || '').toLowerCase().trim();
    if (!hrEmail) {
      console.warn('⚠️ No HR Lead email on opp', opportunityId);
      return; // sin HR lead asignada, no enviamos
    }

    // 2) Resolver nombre de cliente desde accounts (via account_id)
    const client = await resolveAccountName(opp);

    // 3) Rol/posición
    const role   = opp.opp_position_name || 'the role';

    // 4) Asunto + cuerpo en HTML (negritas reales)
    const subject = `Heads up: ${client} — ${role} moved to Negotiating ✨`;

    // pequeño escape por seguridad
    const esc = s => String(s || '').replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));

    const htmlBody = `
<div style="font-family:Inter, Arial, sans-serif; font-size:14px; color:#222; line-height:1.5;">
  <p>Hi there! 🌸</p>
  <p>
    Quick note to share that the opportunity
    <strong>${esc(client)} — ${esc(role)}</strong>
    has just moved to <strong>Negotiating</strong>. 🎉
  </p>
  <p>This is a reminder to:</p>
  <ul>
    <li>Request and upload the <strong>resignation letter</strong> 📝</li>
    <li>Collect and upload the <strong>references</strong> 📎</li>
  </ul>
  <p>Once both are in the hub, please check the box in the candidate overview page. 💕</p>
  <p style="margin-top:16px">— Vintti HUB</p>
</div>`.trim();

    // 5) Enviar email.
    // 🔸 En muchos backends el campo se llama "body" y si huele a HTML lo mandan como HTML.
    // 🔸 Para mayor compatibilidad añadimos también "body_html" y una pista "content_type".
    const payload = {
      to: [hrEmail, 'pgonzales@vintti.com'].filter((v, i, arr) => v && arr.indexOf(v) === i),
      subject,
      body: htmlBody,              // si tu /send_email usa esto, verá HTML
      body_html: htmlBody,         // alternativo común
      content_type: 'text/html',   // pista para el backend
      html: true                   // pista opcional
      // cc: ['jazmin@vintti.com'] // descomenta si quieres copia
    };

    const res = await fetch(`${API_BASE}/send_email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text().catch(()=> '');
      throw new Error(`send_email failed ${res.status}: ${errText}`);
    }

    // marca como enviado para no duplicar
    window._negotiatingEmailSent.add(opportunityId);
    console.info('✅ Negotiating reminder sent to', hrEmail);

  } catch (e) {
    console.error('❌ Failed to send negotiating reminder:', e);
  }
}

async function sendCloseWinStageEmail(opportunityId){
  try {
    if (window._closeWinStageEmailSent.has(opportunityId)) return;
    const res = await fetch(`${API_BASE}/reminders/close_win/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ opportunity_id: opportunityId })
    });

    if (!res.ok) {
      const errText = await res.text().catch(()=> '');
      throw new Error(`close_win trigger failed ${res.status}: ${errText}`);
    }

    const result = await res.json().catch(() => ({}));
    if (!result?.sent) {
      throw new Error(result?.reason || 'close_win_email_not_sent');
    }

    window._closeWinStageEmailSent.add(opportunityId);
    console.info('✅ Close Win stage email sent for opp', opportunityId);
  } catch (e) {
    console.error('❌ Failed to send Close Win stage email:', e);
  }
}

async function sendClosedLostStageEmail(opportunityId){
  try {
    if (window._closedLostStageEmailSent.has(opportunityId)) return;
    const res = await fetch(`${API_BASE}/reminders/closed_lost/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ opportunity_id: opportunityId })
    });

    if (!res.ok) {
      const errText = await res.text().catch(()=> '');
      throw new Error(`closed_lost trigger failed ${res.status}: ${errText}`);
    }

    const result = await res.json().catch(() => ({}));
    if (!result?.sent) {
      throw new Error(result?.reason || 'closed_lost_email_not_sent');
    }

    window._closedLostStageEmailSent.add(opportunityId);
    console.info('✅ Closed Lost stage email sent for opp', opportunityId);
  } catch (e) {
    console.error('❌ Failed to send Closed Lost stage email:', e);
  }
}

async function syncCloseWinCreditLoop(opportunityId){
  try {
    const res = await fetch(`${API_BASE}/opportunities/${opportunityId}/credit-loop/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include'
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`credit_loop sync failed ${res.status}: ${errText}`);
    }
    return await res.json().catch(() => ({}));
  } catch (e) {
    console.error('❌ Failed to sync Close Win Credit Loop:', e);
    return null;
  }
}

async function triggerSignedResigRefReminder(opportunityId){
  try {
    if (window._signedResigRefReminderTriggered.has(opportunityId)) return;

    const res = await fetch(`${API_BASE}/reminders/hr_lead_signed_resig_ref/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ opportunity_id: opportunityId, force: true })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`hr_lead_signed_resig_ref trigger failed ${res.status}: ${errText}`);
    }

    window._signedResigRefReminderTriggered.add(opportunityId);
    console.info('✅ Signed HR Lead resignation/reference reminder trigger processed for opp', opportunityId);
  } catch (e) {
    console.error('❌ Failed to trigger Signed HR Lead resignation/reference reminder:', e);
  }
}

/**
 * Hook: después de actualizar el stage, dispara mails automáticos por etapa.
 * (Usa tu patchOpportunityStage existente y solo añadimos la llamada)
 */
const _origPatchOpportunityStage = patchOpportunityStage;
patchOpportunityStage = async function(opportunityId, newStage, dropdownElement){
  // El overlay también se toma acá: estos mails / sync del Credit Loop son
  // requests extra después del PATCH y sin esto la pantalla se destapa mientras
  // todavía están corriendo.
  showOppBusy('Updating stage…', `Moving this opportunity to "${newStage}".`);

  try {
    const ok = await _origPatchOpportunityStage.call(this, opportunityId, newStage, dropdownElement);
    if (!ok) return ok;

    if (String(newStage) === 'Signed') {
      setOppBusyText('Almost there…', 'Sending the HR Lead reminder.');
      await triggerSignedResigRefReminder(opportunityId);
    }
    if (String(newStage) === 'Close Win') {
      setOppBusyText('Almost there…', 'Syncing Credit Loop and sending the email.');
      await syncCloseWinCreditLoop(opportunityId);
      await sendCloseWinStageEmail(opportunityId);
    }
    if (String(newStage) === 'Closed Lost') {
      setOppBusyText('Almost there…', 'Sending the Closed Lost email.');
      await sendClosedLostStageEmail(opportunityId);
    }
    return ok;
  } finally {
    hideOppBusy();
  }
};
if (typeof window !== 'undefined') {
  window.patchOpportunityStage = patchOpportunityStage;
}
// === Log out button ===
document.addEventListener('DOMContentLoaded', () => {
  const logoutFab = document.getElementById('logoutFab');
  if (!logoutFab) return;

  logoutFab.addEventListener('click', () => {
    // limpiar sesión local
    localStorage.removeItem('user_email');
    localStorage.removeItem('user_id');
    localStorage.removeItem('user_id_owner_email');
    localStorage.removeItem('user_avatar');

    sessionStorage.clear();

    // redirigir al login
    window.location.href = 'index.html';
  });
});

document.addEventListener('DOMContentLoaded', () => {
  const pathname = (window.location.pathname || '').toLowerCase();
  if (pathname.endsWith('/index.html') || pathname === '/' || pathname.endsWith('/docs/')) return;
  maybeShowBirthdayCelebration({
    delayMs: 700,
    onDismiss: () => queueMonthlyMoodRecap({ delayMs: 200 }),
  })
    .then((shown) => {
      if (!shown) return queueMonthlyMoodRecap({ delayMs: 700 });
      return shown;
    })
    .catch(() => queueMonthlyMoodRecap({ delayMs: 700 }));
});
