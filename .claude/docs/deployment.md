# Deploy, comandos y crons

## Common commands

### Frontend (from `frontend/`)
```bash
npm install
npm run dev      # Vite dev server on http://localhost:5173
npm run build    # Production bundle
npm run lint     # ESLint (flat config, eslint.config.js)
npm run preview
```
Note: `frontend/.npmrc` forces HTTP to bypass a local TLS MITM issue — remove once fixed.

### Backend (from `backend/`)
```bash
pip install -r requirements.txt   # loose deps; root requirements.txt has full pins
python app.py                     # runs on $PORT or 8080
```
No test suite is wired up in either frontend or backend.

## Producción

- Backend: AWS App Runner (`https://7m6mw95m8y.us-east-2.awsapprunner.com`), **Python 3.8**:
  `zoneinfo` u otra sintaxis 3.9+ tumba el boot y prod queda en la versión vieja (síntoma: 404
  en una ruta nueva).
- `docs/`: GitHub Pages en `vinttihub.vintti.com` (`CNAME` en la raíz).
- Env vars en `backend/.env` (gitignored) **y** en App Runner. Las específicas de cada módulo
  están en su doc (HubSpot, Apriora, Clay, Zapier, Google OAuth…).
- Los crons de GitHub Actions llegan con varias horas de atraso: la hora del cron no es la de
  llegada. Por eso los recordatorios corren cada hora y deciden con su propia tabla, y desde 2026-12-02 lo de menos de un día corre en `hub-cron-chain.yml` en vez de con `schedule`.

## Crons (`.github/workflows/`)

| Workflow | Cuándo (UTC) | Qué hace |
|---|---|---|
| `weekly-dashboard-audit.yml` | lunes 11:00 | `POST /dashboards/audit/run` |
| **`hub-cron-chain.yml`** | **todo lo de menos de un día** (desde 2026-12-02): cadena que se relanza sola (job de ~5 h 20 min, una vuelta cada 15 min, `gh workflow run` al final; el `schedule` `:07` sólo la rearranca si se corta). El `schedule` de GitHub se salteaba horas ("cada hora" corría cada 8-20 h) | ver abajo |
| ↳ cada 15 min | | `POST /sheets/candidates/import` |
| ↳ cada 30 min | | `POST /prospecting/hubspot/sync` → `sync-contacts` → `sync-deals` (HubSpot → Hub); `POST /hubspot/sync/opportunities`; push Hub → HubSpot `companies?limit=1000` → `contacts` → `deals` |
| ↳ cada hora | | `POST /prospecting/workflows/tick` (después de los syncs); `/reminders/stale_opps_slack/due`, `/second_interview_refs/due`, `/profile_completion/due`; `/weekly_sales_scores/due` sólo lun-mié UTC |
| `birthday-weekly-report.yml` | lunes | `POST /reminders/birthdays/weekly` |
| `daily-reminders.yml` | diario 12:00 | `/reminders/due` |
| `daily-digest.yml` | lun-vie 08:00 | digest de pendientes a Slack |
| `daily-turvo-sync.yml` | diario 10:00 | sync de Turvo |
| `monthly-ae-commissions.yml` | día 1, 11:00 | mail de comisiones AE |

Los 11 archivos que reemplaza la cadena (`hubspot-*-push`, `*-sync`, `prospecting-workflows`, `sheet-applicants-import`, los 4 recordatorios horarios) quedaron **sin `schedule`**, sólo con `workflow_dispatch` para correrlos a mano o en seco. Una tarea nueva de menos de un día va como función + línea `due` en el loop de la cadena, no como `schedule` propio. Apagar una de urgencia: comentar su línea en el loop.

Los crons propios autentican con `X-Audit-Token` (= `DASHBOARD_AUDIT_TOKEN`) y aceptan `?dry=1`.
