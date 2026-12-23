# Prospecting (CRM de los BDRs)

> Workflows y motor: `prospecting-workflows.md`. Corte de HubSpot: `hubspot.md`.

## Prospecting: el CRM de los BDRs (Clay → Hub, sin HubSpot)

`docs/prospecting.html` reemplaza a HubSpot para la prospección: Clay manda cada empresa
al Hub, los BDRs la trabajan ahí y los workflows que corría HubSpot viven en el backend.
Es un módulo **aparte** del CRM de clientes (`account`): otras empresas, otro volumen.
Código en `backend/prospecting/` (`constants.py`, `store.py`, `workflows.py`) +
`backend/routes/prospecting_routes.py`. Tablas autocreadas: `prospect_companies`,
`prospect_company_events` (historial por campo), `prospect_workflow_runs`.

**Quién puede qué** (resumen; el detalle y las fechas están en los bullets de abajo, todo en `constants.py`):

| Lista | Quiénes | Para qué |
|---|---|---|
| rol `BDR` (activo) | los BDRs | entrar; editar empresas/contactos; owner sólo en Recycled |
| `ADMIN_EMAILS` | pgonzales, lara | todo |
| `EXTRA_ACCESS_EMAILS` | mariano, justo, ana, agustin | entrar + Negocios, Workflows (lectura), Eliminar |
| `WORKFLOW_EDITORS` | pgonzales, manuela, mia, bahia, lara | editar workflows, Configuración, Test panel |
| `OWNER_MANAGERS` (= `PROPERTY_EDITORS`) | pgonzales, bahia, justo, ana, manuela, lara, mia | cambiar Prospecting Owner siempre; editar Propiedades |

- **Acceso**: `users.role` que contenga `BDR` (activo) **+ pgonzales y lara siempre**
  (`ADMIN_EMAILS`; lara desde el 2026-11-25 con el mismo acceso que la owner: también está en
  `WORKFLOW_EDITORS` y `OWNER_MANAGERS`) **+ `EXTRA_ACCESS_EMAILS`** (mariano, 2026-11-06: maneja los negocios; justo, ana y
  agustin (Morrone), 2026-11-09; no son owners ni ven Configuración). **Negocios y Workflows
  no son para los BDRs** (2026-11-09): sólo admin + `WORKFLOW_EDITORS` + `EXTRA_ACCESS_EMAILS`
  (`_is_staff()` en `prospecting_routes.py`, `_gate(cur, staff=True)` en las rutas `/deals*` y
  de lectura de workflows; `/me` → `can_see_deals` / `can_see_workflows`). La ficha de empresa
  y de contacto les llega con `deals` e `enrollments` vacíos. Paneles los siguen viendo. El sidebar no tiene Set hardcodeado: pregunta a `GET /prospecting/me`.
  La UI limitada de `crm.js` (abril, luca, felipe, felicitas) deja pasar el link por texto.
- **Prospecting Owner (2026-11-24, reemplaza la regla del líder del 2026-11-13)**:
  `OWNER_MANAGERS` (`constants.py`: pgonzales, bahia, justo, ana, manuela, lara, mia — mia desde el
  2026-11-25, encargada de los negocios de Vintti AI) lo cambian siempre,
  en cualquier status; cualquier otra persona con acceso (los BDRs) **sólo si la empresa está en
  Recycled** (status actual, antes del cambio). Ya no usa `users.lider`. Una regla:
  `store.can_change_owner()`, aplicada en el PATCH (403 `owner_locked`), la edición masiva (va a
  `failed`) y el alta manual (un BDR la crea a su nombre, sin elegir otro, desde el 2026-12-16; quien no es BDR ni manager, sin owner). `/me` → `can_manage_owner`; el front
  muestra el owner con candado. **Lo automático no está alcanzado**: Clay, workflows, sync e
  importación de HubSpot escriben el owner igual.
- **Clay**: columna "HTTP API" → `POST /prospecting/clay/webhook` con `X-Clay-Token`
  (= env `CLAY_WEBHOOK_TOKEN`, propia). Acepta snake_case o los nombres de la planilla de
  HubSpot (`_ALIASES` en `store.py`). Match por `clay_record_id`, si no por `company_merge.Finder`.
  **Un re-envío nunca pisa lo que trabaja el BDR** (status, owner, start date, Not ICP,
  semana): esos sólo se rellenan si están vacíos.
  **`"recycle": true` (2026-11-25)**: para las tablas «Recycle» de Clay (empresas que ya existen y se
  reasignan; acepta también `"recycled"`). Si la empresa existe, **pisa owner y semana** (`RECYCLE_OVERWRITE_FIELDS` en `store.py`); `lead_source` ya se pisa siempre. El resto de
  BDR_FIELDS sigue con «sólo vacíos». Si no existe, se crea como siempre: una sola tabla de Clay
  manda juntas nuevas y recicladas (la respuesta dice `created`/`updated`). Riesgo aceptado por la
  owner: una «nueva» cuyo dominio ya existía se reasigna sin aviso. Los cambios disparan workflows.
  **`"is_dummy": true` en el body la crea como prueba** (2026-10-15): así se prueba la columna
  de Clay directo contra App Runner —Clay no llega a `localhost` sin túnel, y la owner no quiere
  túnel— sin que los BDRs vean nada; se borra con "Borrar dummies". El match por dominio es
  **dentro del mismo `is_dummy`**, y como `clay_record_id` es único en toda la tabla, la misma
  fila de Clay mandada del otro lado se rechaza con un mensaje en vez de convertirse. El
  simulador (`scripts/clay_webhook_simulator.py`) manda dummies por defecto (`--real` lo apaga).
  Ojo: el backend local de la owner escribe en la RDS de producción.
  **Body de Clay = el mapeo que iba a HubSpot** (2026-11-03): además de los básicos manda
  `lead_source`, `open_jobs` (columna `Totaljobsfound`), `tier`, `remote_jobs` (checkbox
  "Remote Jobs" → se guarda `Yes`/`No`, el "Remote?" de HubSpot) y `prospecting_owner_id`
  (columna `Value` del round robin). `tier` y `remote_jobs` son columnas autocreadas y CLAY_FIELDS.
- **El owner llega como ID del Hub** (2026-10-28): igual que con HubSpot, Clay reparte las
  empresas con un **round robin** de IDs, que ahora son `users.user_id` del BDR, mandados
  en `prospecting_owner_id`. `resolve_owner()` (`store.py`) los convierte en el email del
  BDR; también acepta un email, pero **sólo si es de un BDR**. Si no coincide con nadie, la
  empresa entra sin owner y la celda de Clay muestra `owner_warning`. Antes se guardaba
  cualquier texto ("abril acosta") y la empresa no le aparecía a nadie. Los IDs se ven en
  el botón **BDR IDs (Clay)** de `prospecting.html` (sólo admin). Hay **un solo owner**:
  "Prospecting Owner Apollo" salió de `FIELDS` y de la UI. La columna queda en la tabla,
  sin uso. Los workflows guardados que la nombraban los limpia
  `scripts/drop_owner_apollo_from_workflows.py`.

### Contactos y llegadas

- **Contactos (2026-10-07)**: `prospect_contacts`, N por empresa, los carga el BDR desde la ficha
  (`docs/prospecting-company.html?id=`, layout tipo HubSpot) o la pestaña *Contacts*. Las ~90
  propiedades salen de **`backend/prospecting/contact_fields.py`** (única definición). Sólo las
  que se filtran seguido son columna propia; el resto vive en **`props` JSONB**, así sumar una no
  requiere ALTER. Su historial va a `prospect_company_events` con `contact_id`, y por eso aparece
  también en la actividad de la empresa. **Country/Continent** (`country_continent`, enum,
  2026-11-03) es la de HubSpot, para el workflow «freelance/independent en LatAm → Lead Life
  DQL»: no es el «Pais» de la empresa, que Clay manda con el nombre del país.
- **Contactos desde Calendly vía Zapier (2026-10-28)**: Zapier **empuja**, no se consulta. El
  Zap *Calendly · Invitee Created* → *Webhooks by Zapier · POST* pega a
  `POST /prospecting/zapier/calendly` con `X-Zapier-Token` (= env `ZAPIER_WEBHOOK_TOKEN`, propia).
  Todo en `backend/prospecting/inbound.py`; cada llegada queda en `prospect_inbound_contacts`
  (autocreada). Email ya existente → se actualiza: **sólo Meeting Date & Time se pisa**, las UTM
  y el resto sólo se rellenan si están vacíos (el primer canal no se pierde). Dominio (website
  del form, si no el del mail; nunca `FREE_EMAIL_DOMAINS`) de **una sola** empresa → contacto
  creado ahí. *(Lo que sigue sobre la bandeja quedó superado: desde el 2026-11-04 el contacto se crea sin empresa, ver «Contactos SIN empresa».)* Si no → bandeja **"Unassigned from Calendly"** de la pestaña Contacts, con
  **Link** / **Discard**; y cuando Clay carga después una empresa con ese dominio, el webhook de
  Clay los asocia solo (`attach_pending_for_company`). Es una bandeja aparte y no
  `company_id` NULL porque de esa columna cuelgan el historial, el motor y los JOINs. Una
  pregunta del form se mapea en Zapier con la clave exacta de `contact_fields.py`; un valor
  inválido no frena la llegada, vuelve en `warnings`. `"is_dummy": true` = prueba, como Clay.
  Son **dos Zaps** al mismo endpoint: el de reservas (*Invitee Created or Rescheduled*) y el del
  formulario sin reserva (*Routing Form Submission* → Delay), que manda `origin_detail =
  "Abandoned Calendar"` (`ABANDONED_ORIGIN_DETAIL`). Esa llegada **nunca trae reunión**: se tira
  la fecha que venga (era la hora del form y, como la reunión se pisa siempre, borraba la real), y
  si el mail ya tiene reunión no se marca. Agendar después no borra la marca (fill-if-empty).
  **Tercer Zap: Google Calendar de mia (2026-12-18)**, para las Intro Calls de Vintti AI que se
  agendan con la página de citas de Google («vintti.ai - 30 min with Mia»), sin Calendly. *New
  Event* → Filter (Summary) → Formatters que sacan mail/nombre/empresa/«What are you looking for»
  de la Description → **Webhooks POST al mismo endpoint** (antes de HubSpot/Slack) con `email`,
  `first_name`, `last_name`, `company_name`, `what_looking_for`, `meeting_datetime` (inicio del
  evento), `event_name`, `lead_life = "MQL (AE)"` y `vintti_ai = true`, **sin `intent`**. Sin
  código nuevo: el workflow #21 sella `date_of_meeting_scheduled` y el #13 («Meeting Scheduled -->
  Deal created», grupo 2: `intent` vacío + `vintti_ai`) toma la rama Vintti AI → negocio en
  `vintti_ai` / Intro Call, owner mia. Como Calendly: sin empresa no hay negocio hasta que se la
  asignen, y un contacto existente no pisa `vintti_ai` ni `lead_life` (fill-if-empty).
  **Del Hub a HubSpot al instante (2026-12-18)**: todo lo que entra por esta ruta (Calendly y
  Google Calendar) entra primero al Hub y, después del commit, `_push_contact_to_hubspot_async`
  corre en un hilo `hubspot_contacts_push.push(contact_id=…)`: el mismo envío que el cron (por
  email, sin dummies ni @vintti.com, sin `HUBSPOT_CONTACT_PUSH_ENABLED` en seco), nunca levanta
  y, si falla, lo manda el cron. Por eso los Zaps ya no llevan el paso «HubSpot · Create or
  Update Contact». Los negocios siguen esperando `MIN_AGE_HOURS` del envío de negocios.
  **Reagenda = intro call nueva (2026-12-21, definición de Manu)**: `inbound._rebook_day()`. Si un
  contacto existente llega con reunión nueva y su reunión anterior **ya pasó** (más de 1 día),
  «Date of Meeting Scheduled» = hoy (AR) y cuenta en el mes nuevo. Mover una reunión que todavía
  no ocurrió no cuenta. Antes la fecha sólo se movía por el wf #21 (que ahora sólo rellena: ver
  `historical-decisions.md`). Scheduled By no cambia (rellenar solamente): la reagenda queda a
  nombre de quien agendó la primera. HubSpot guarda la primera fecha (`CONTACT_FILL_ONLY`).
  Una reagenda vía HubSpot o a mano no pasa por acá.
- **Desplegables con buscador (2026-11-05)**: `docs/assets/js/prospecting-select-search.js`
  (en `prospecting.html` y `prospecting-company.html`) reemplaza la lista nativa de todo
  `<select>` simple con 8+ opciones por un panel que filtra al tipear (sin acentos, por palabras,
  también por el `<optgroup>`). Elige poniendo el valor y disparando `change` con bubbles: los
  listeners de siempre no cambian. `data-nosearch` lo excluye.
- **Qualified / SQL exigen contacto**: si la empresa queda en esos status sin un contacto con
  `REQUIRED_ON_QUALIFIED` completos, `contact_incomplete = TRUE`. El PATCH responde
  `needs_contact` y la página abre «Completá el contacto». Se recalcula en cada cambio de
  contacto o de status (`recompute_contact_incomplete`).
- **Fusionar contactos (2026-11-27)**: botón «Fusionar» en el panel del contacto (mismo permiso que
  Eliminar, `can_delete`), nunca automático. `store.merge_candidates` (mismo nombre, primero misma
  empresa; o búsqueda), `merge_preview` (sugiere cuál queda: mail de dominio de empresa — no en
  `inbound.FREE_EMAIL_DOMAINS` — > más datos > más viejo) y `merge_contacts(keep, drop, choices)`:
  lo vacío en el que queda se copia solo; en conflictos gana el que queda salvo `choices[k] =
  "other"` (también `email`). Mueve `prospect_deal_contacts`, historial (`company_events.contact_id`),
  inscripciones (si los dos están en el mismo workflow, se cierra la del que se va), `prospect_wf_match`
  de workflows de contacto y la bandeja de inbound; borra el otro con DELETE directo. Su mail va a
  la propiedad **Other emails** (`additional_emails`): la búsqueda y Calendly (`inbound._find_contact`)
  la miran. Id de HubSpot: si el que queda no tiene, se lo pasa; si tiene, el del otro va a
  `prospect_deleted_records` con `merged_into` (el sync de contactos no lo recrea; el de negocios,
  `resolve_links`, lo traduce al que quedó). Rutas `GET /contacts/<id>/merge-candidates`,
  `GET …/merge-preview?other=`, `POST …/merge`.
  **La fusión no dispara workflows (2026-12-10)**: `merge_contacts` corre adentro de
  `engine.silenced()` (contextvar: `emit_event` y `tick` no hacen nada, incluido lo que llaman
  `update_contact` → `prop_sync` y `set_contact_company` → negocios) y la ruta ya no llama a
  `_run_instant`. Para que tampoco inscriba el cron, `engine.filter_snapshot` antes y
  `absorb_new_matches` después marcan como «ya cumplía» (`prospect_wf_match`) a los registros que
  la fusión hizo cumplir; lo que ya cumplía antes y esperaba al cron no se toca. Las inscripciones
  existentes se mueven y siguen; una meta/desinscripción que el que queda pase a cumplir la cierra
  el próximo tick.
  **Lista general «Duplicados»** (botón en la barra de Contactos, con la cantidad de grupos; mismo
  permiso): `store.duplicate_groups()` — mismo nombre y apellido normalizados + (misma empresa, o uno
  sin empresa, o mismo dominio de mail no gratuito), agrupados con union-find, primero los que tienen
  negocios; `GET /contacts/duplicates`. «Revisar fusión» abre la misma vista previa
  (`mergePreview(aId, bId, flow)` en `prospecting-contacts.js`, compartida con el panel del contacto).
  «No son duplicados» → `POST /contacts/duplicates/dismiss` guarda los pares en
  `prospect_contact_not_dup` (autocreada) y no vuelven a aparecer.

### Empresas duplicadas (2026-12-22, puertas 2026-12-23)

- **Toda alta de empresa pasa por `company_merge.Finder`** (un INSERT nuevo en `prospect_companies` sin él vuelve a
  crear repetidas). `door_match()` = «la que llega ya está»: mismo sitio (en `SHARED_DOMAINS`, además nombre o
  LinkedIn) → mismo LinkedIn si coincide el nombre o a alguna le falta el sitio → sin sitio ni LinkedIn, mismo nombre
  exacto entre las que tampoco tienen. Mismo LinkedIn con otro nombre Y otro sitio: entra y va a «A revisar».
  Gana la activa, después la más vieja. «Confidential» / «Stealth» no prueban nada (`_GENERIC`).

  | Puerta | Si ya está |
  |---|---|
  | Clay `store.upsert_from_clay` | la actualiza; si coincidió por LinkedIn o la fila se fusionó, no le cambia el sitio |
  | A mano `store.create_company` | 409 con la existente y `why`; sin sitio ni LinkedIn no se crea |
  | CSV `csv_import.classify` | asigna / saltea (ver «Importar CSV») |
  | Contacto o negocio de HubSpot `hubspot_companies.ensure_companies` | la vincula; si no está, crea sólo ésa |
  | `scripts/import_hubspot_companies.py` | la adopta o anota el id repetido |

- **Dos llegadas a la vez**: `lock_keys()` (`pg_advisory_xact_lock` por sitio / LinkedIn / nombre, ordenados). En un
  lote (Clay, CSV) se toman todos al principio: si no, dos lotes cruzados se traban.
- **`domain` sigue a `website`** también en `update_company` y Clay. `normalize_domain` saca invisibles, puerto y
  letras raras; sin punto («aa») → None.
- Buscar por LinkedIn usa `store.LINKEDIN_KEY_SQL` con el índice `ix_prospect_companies_linkedin`: la expresión tiene
  que ser idéntica o lee toda la tabla (~3 s).
- **Por qué había**: Clay, alta manual y CSV frenan por dominio; HubSpot cruza por SU id, y tiene empresas
  repetidas (Monkedia: dos ids, mismo dominio). 822 dominios repetidos en el Hub.
- **Cuándo dos que ya están se fusionan solas: `same_company`** (más estricta): mismo dominio **y** (mismo LinkedIn,
  o mismo nombre normalizado / uno contenido en el otro), o las reglas de LinkedIn / nombre de arriba. Dominio solo NO alcanza (`linktr.ee` tenía 65 filas;
  `SHARED_DOMAINS`).
- **El sync y la importación de empresas ya no crean la segunda**: el id de HubSpot repetido se anota en
  `prospect_deleted_records` con `merged_into` (stat `duplicada en HubSpot (no se crea)`). Contactos y negocios de
  HubSpot traducen ese id con `merged_ids()`; Clay, por `clay_record_id`, con `merged_by_clay()`. HubSpot no se toca.
- **Botón «Duplicados» en Empresas** (permiso de Eliminar): *Para decidir* (2+ que no están en Recycled: elige una
  persona), *Se limpian solas* (1 activa + Recycled → queda la activa; todas Recycled → la mejor), *A revisar*
  (sólo comparten dominio o LinkedIn; nunca en la limpieza; se pide aparte porque lee toda la tabla).
  Rutas `/companies/duplicates` (`?count=1`, `?review=1`), `…/merge`, `…/clean` (`{groups}`, hasta 25: revalida
  cada grupo con las filas tomadas), `…/dismiss` (`prospect_company_not_dup`). El botón no tiene cron.
- **Al pasar a Recycled se fusiona sola (2026-12-23, pedido de la owner)**: `merge_recycled()`, cada hora después del
  tick (`t_dups` en `hub-cron-chain.yml` → `POST /prospecting/companies/duplicates/auto`, `?dry=1`). Mira las que
  pasaron a Recycled por cualquier vía en los últimos 7 días (y desde `AUTO_SINCE`, 24-dic: lo anterior queda en el
  botón) y siguen ahí. Usa `door_match`: **alcanza el mismo sitio** aunque cambien nombre y LinkedIn (6S Marketing /
  Major Tom). Queda la activa; si todas están en Recycled, la mejor. Nunca fusiona dos activas, ni pares de
  «No son duplicadas», ni dummies. Actor `auto-recycled` en la actividad.
- **LinkedIn al fusionar** (`best_linkedin`, en toda fusión): si el de la que queda no se parece a su sitio y el de la
  que se va sí (`majortom.com` ~ `itsmajortom`), pasa ése. El nombre no cambia.
- **Fusión** (`merge_companies` / `merge_auto`): no dispara workflows (`engine.silenced` + `absorb_new_matches`).
  Pasan contactos, negocios, bandeja e historial; sólo se completa lo vacío y **nunca** status, owner, start date,
  semana, Not ICP ni Lead Source. Las inscripciones de la EMPRESA que se va **no** pasan (un «60 días → Recycled»
  a medias reciclaría a la que queda); las de sus contactos sí. La fila borrada queda en `snapshot`.
- **`prospect_company_events.merged_from`**: cambios propios de la fusionada. Toda consulta que use el historial de
  una empresa como dato (reglas, `load_history`, `property_history`) lleva `AND merged_from IS NULL`.

### Importación y sync desde HubSpot

- **Importación masiva desde HubSpot (2026-11-03)**: `backend/scripts/import_hubspot_companies.py`
  (dry-run por defecto, `--apply`, `--limit`, `--resume`) trae las ~165 k empresas por la API,
  en lotes de 500, `lead_source='HubSpot'`, `created_at` = createdate. Cruza por
  `hubspot_company_id` (índice parcial en `ensure_schema()`) y adopta por dominio sólo filas de
  Clay sin id; en lo existente **sólo rellena vacíos**. **No pasa por `upsert_from_clay`** (un
  evento por campo = horas) ni dispara workflows: en cada lote anota en `prospect_wf_match` las
  que ya cumplen un workflow por condiciones, así el cron no las inscribe en masa. Los workflows
  por horario no tienen memoria: el resumen avisa cuántas importadas cumplirían.
  **El owner sale de «Prospecting Owner (HubSpot)»** (el PO HubSpot = el PO del Hub), nunca de
  `hubspot_owner_id`, y se cruza con un BDR activo por email **o por nombre** (`OwnerResolver`):
  el mail del owner en HubSpot no siempre es el `email_vintti`. La primera corrida no lo hacía y
  dejó sin owner empresas de BDRs activas (Valeria Arias, Semana 30). `--audit` lo diagnostica y
  `--repair-owners` lo corrige sin pisar un owner que puso una persona o un workflow.
- **APAGADO el 2026-12-23** (`hubspot_companies.COMPANY_SYNC_ENABLED = False`, decisión de la owner: creaba repetidas).
  Las empresas viajan sólo Hub → HubSpot; siguen contactos y negocios. `POST /prospecting/hubspot/sync` responde
  `disabled` (`?dry=1` sigue). Lo de abajo describe cómo era, y `_process_page` lo sigue usando `ensure_companies`.
- **Sync HubSpot → Hub de empresas (2026-11-04)**, mientras los BDRs sigan usando HubSpot. Sólo
  en esa dirección (el Hub no escribe empresas en HubSpot). Cron cada 30 min
  `.github/workflows/prospecting-hubspot-sync.yml` → `POST /prospecting/hubspot/sync`
  (X-Audit-Token; `?dry=1`; `GET /prospecting/hubspot/sync/last`). Código en
  `backend/prospecting/hubspot_companies.py`, que también tiene el mapeo que usa la importación
  (una sola definición). Incremental por `hs_lastmodifieddate` (marca en `hubspot_sync_state`,
  clave `prospect_companies`, 10 min de solape, se congela si hubo errores), hasta 2000 empresas
  o ~200 s por corrida. **HubSpot gana sólo cuando su valor cambió** respecto de la foto
  `prospect_companies.hubspot_seen` (patrón de `hubspot_model_seen`): lo editado en el Hub no se
  pisa cada 30 min. Sin foto (las importadas) la base es el `raw_payload` de la importación; el
  owner, el valor actual del Hub si nadie lo tocó después. Un valor de HubSpot que no se puede
  traducir (status fuera de la lista, PO que no es BDR activo) no se aplica ni vacía nada.
  Empresa nueva en HubSpot → se crea (o adopta la de Clay del mismo dominio). **Los cambios son
  cambios reales** (decisión de la owner): historial `source='hubspot_sync'`, `emit_event()` y
  `tick()`, así que disparan workflows. `python scripts/import_hubspot_companies.py --sync
  [--apply]` corre lo mismo sin tope, para ponerse al día.
- **Contactos de HubSpot (2026-11-04)**: importación `backend/scripts/import_hubspot_contacts.py`
  (dry-run por defecto; correr DESPUÉS de las empresas) + sync cada 30 min (segundo paso del mismo
  cron → `POST /prospecting/hubspot/sync-contacts`, marca `prospect_contacts`), lógica en
  `backend/prospecting/hubspot_contacts.py`. Mapeo contra `contact_fields.py` por nombre o label
  (el catálogo salió de la planilla de HubSpot); el *value* interno de un desplegable se traduce al
  label, `a;b` → lista, owners por `OwnerResolver`; un valor que no valida se omite (queda en
  `raw_payload`), nunca frena el contacto. **Empresa**: asociación de HubSpot (Primary primero) →
  `hubspot_company_id`; si no, dominio del mail de una sola empresa; si no, *(superado: hoy queda sin empresa, ver «Contactos SIN empresa»)* **la bandeja
  «Unassigned contacts»** (`prospect_inbound_contacts`, `source='hubspot'`, único por
  `hubspot_contact_id`), que ahora tiene filtro por origen y búsqueda; `inbound.link()` usa el
  `source` de la fila y le pega al contacto su id y foto de HubSpot. Al crear una empresa, el sync
  de empresas llama a `attach_pending_for_company()`. Mismas reglas que empresas: foto
  `prospect_contacts.hubspot_seen`, los cambios disparan workflows, la importación blinda los
  workflows de contacto por condiciones. Un contacto que en HubSpot cambia de empresa **no se
  mueve** (sale en el reporte).
- **Fecha de creación del contacto (2026-12-10)**: `prospect_contacts.created_at` (DEFAULT NOW(),
  todo alta del Hub la tiene). El sync y la importación la fijan desde `createdate` de HubSpot:
  contacto nuevo → la de HubSpot; contacto que ya existía y se vincula → `LEAST(...)`, queda la más
  antigua. Los anteriores a este cambio los corrige `scripts/backfill_contact_created_at.py` (en seco
  por defecto, lee `raw_payload->>'createdate'`, sólo mueve hacia atrás). En la tabla de Contactos
  es la columna «Fecha de creación» (sólo lectura, ordenable, va en vistas y CSV): no está en
  `CONTACT_FIELDS` a propósito (sería editable, se empujaría a HubSpot y duplicaría la columna en el
  INSERT de la importación); vive en `ctCatalog()`, `views.CONTACT_EXTRA_COLUMNS`/`SORT_EXTRA`,
  `store.order_sql` y `_EXPORT_EXTRA`.
  En la ficha del contacto va primera en la primera sección (`createdField()` en
  `prospecting-contacts.js`, sin `data-k`: no se guarda ni cuenta en «n de m»); la encuentra el buscador
  de propiedades con «fecha», «creación», «created» o «create date».
- **Sync de contactos/empresas trabado (arreglado 2026-11-24)**: el 17-nov HubSpot modificó ~58.600
  empresas a la vez; el sync volvía 10 min atrás (`OVERLAP`) en cada corrida, releía las mismas 2.000 y la
  marca no pasaba nunca. Ahora una corrida que quedó `partial`/`running` sigue desde la marca exacta
  (`hubspot_companies._start_from()`, también contactos). Y un contacto cuyo mail ya es de otro contacto del
  Hub (atado a otro id de HubSpot: fusionado o recreado allá) se saltea con aviso en vez de ser error: con
  errores la marca se congela. Un mail que ya es de otro contacto (dummies incluidas) o al que cambia uno existente se
  saltea, no es error (2026-12-23, justo@vintti.com la tuvo trabada dos días). Además se sumaron a `contact_fields.py` las opciones de HubSpot que faltaban
  (Lead Life «PQL (BDRs)», «MQL (Event)», «MQL (MKT) - LM», eventos, Model…) y Marketing contact status se
  traduce a la etiqueta. Lo perdido antes lo completa `scripts/backfill_contacts_from_raw.py` (en seco por
  defecto; re-mapea `raw_payload`, sólo rellena vacíos, blinda workflows). Para ponerse al día con empresas:
  `python scripts/import_hubspot_companies.py --sync --catch-up --apply`: aplica los datos pero **no dispara
  workflows**, blinda como la importación (`hubspot_companies.shield()`). Sin `--catch-up`, cada cambio de hace
  días inscribía en workflows y la corrida iba a ~3.000 empresas/hora. Se corta con Ctrl+C y sigue desde la marca.
- **Contactos SIN empresa, como en HubSpot (2026-11-04, decisión de la owner)**:
  `prospect_contacts.company_id`, `prospect_company_events.company_id` y
  `prospect_wf_enrollments.company_id` son nullable (`ensure_schema()`). Un contacto sin empresa
  está en la tabla (filtro **Company: No company**), se edita, tiene historial y corre workflows
  de contacto. Se crea desde cero con **New contact** de la pestaña Contacts
  (`POST /prospecting/contacts`, `company_id` opcional) y la empresa se elige, cambia o quita en
  su ficha (`PATCH /prospecting/contacts/<id>/company` → `store.set_contact_company()`, que
  también mueve sus inscripciones abiertas). **Sin empresa, el buscador va en el campo «Company name»** del panel (2026-11-25):
  la propiedad de texto no asocia nada y además se veía vacía al reabrir (en `get_contact()` `company_name`
  es la empresa del Hub por el JOIN y pisa la de `props`). Con empresa, el bloque «Empresa» va arriba y
  Company name queda de sólo lectura. Se le asocia sola cuando llega una empresa con su
  dominio (única) — `store.attach_contacts_for_company()` en el webhook de Clay y el sync de
  empresas — o cuando HubSpot le asocia una que ya está en el Hub. **Motor**: un contacto sin
  empresa se alcanza por `tick(contact_ids=[…])` (`_scope_sql` / `_enr_scope_sql`); **nunca
  pasar `company_id=None` esperando "ese contacto"**: sin alcance, `tick()` es la corrida global
  (por eso `_run_instant()` y la edición masiva separan los ids). `advance()` /
  `_close_by_conditions()` van con LEFT JOIN y dummy = `COALESCE(ct.is_dummy, c.is_dummy)`.
  Acciones sobre la empresa (editar/copiar `company.*`, inscribir la empresa, IA a un campo de
  la empresa) no hacen nada y lo dicen en el log; condiciones `company.*` = falsas.
  **Fin de la bandeja «Unassigned contacts»**: HubSpot y Calendly crean el contacto sin empresa;
  lo que quedaba pendiente lo pasa `backend/scripts/migrate_inbound_to_contacts.py` (dry-run por
  defecto). `prospect_inbound_contacts` queda como registro de llegadas de Calendly.

### Negocios (deals)

- **Fecha de entrada a cada etapa (2026-11-06)**: `prospect_deals.stage_dates` JSONB
  `{"<pipeline>:<etapa>": ts}`, la **última** entrada (como `hs_v2_date_entered_*`). La sellan
  `create_deal`, `move_stage` y `reflect()` (`deals.STAMP_STAGE`); el sync / la importación de
  HubSpot la pisan con la fecha real de HubSpot **después** del move (`_merge_stage_dates`).
  Candidate Signed no tiene esa propiedad en HubSpot. En condiciones: `deal.entered_<pipeline>_<etapa>`
  («Date entered "NDA Sent (Proceso De Contratación)"», tipo datetime; `objects.entered_key()`, la
  misma clave en `engine.deals_of()`). Backfill ya aplicado: `scripts/backfill_deal_stage_dates.py`
  (historial del Hub → etapa actual → HubSpot).
- **Propiedades sincronizadas contacto ↔ negocio ↔ empresa (2026-11-06)**: reemplaza las dos
  subcarpetas de workflows de HubSpot que copiaban propiedades entre objetos. **No son workflows**
  (no editan negocios): una tabla `LINKS` en `backend/prospecting/prop_sync.py` + `propagate()`,
  enganchado al final de `store.update_contact`, `store.update_company` y `deals.update_deal` (cubre
  UI, edición masiva, workflows, popup y syncs). Políticas del doc de la owner: `contact` (contacto →
  sus negocios **abiertos**, pisa: Origin, LinkedIn del contacto), `deal` (negocio → todos sus
  contactos, pisa: MQL/SQL Lost Reason, Model, Role Hired), `common` (el último cambio gana entre
  contacto y negocios abiertos; la **empresa sólo rellena vacíos**, nunca se pisa lo de Clay). Un
  negocio cerrado no recibe cambios del contacto, pero lo suyo sí viaja. Anti-loop: lo que escribe
  lleva `source = "sync:<obj>:<id>"` y eso no se re-propaga; dispara `emit_event` (las condiciones lo
  ven en el próximo tick). Un valor que no entra en el destino (otra lista) se saltea. Negocio nuevo
  o contacto recién asociado → `pull_into_deal()` rellena los vacíos del negocio. **Se llena solo
  sin HubSpot** (`deals.after_stage()`, en create/move/reflect): Lead Life (Deal) por etapa
  (`LEAD_LIFE_BY_STAGE`), First Deep Dive Date (Deal) al entrar a Deep Dive, y en el contacto First /
  Last Deep Dive Date = la primera y la última de sus negocios; Credit Loop / Credits Won / Expiring
  al Close Win desde `account_credit_loop` (`deals._credit_values`). Closed Lost antes de SQL pide
  **MQL (AE) Lost Reason** en vez de SQL (`deals.lost_before_sql()` → `form_for(before_sql=)`).
  El de SQL (key `lost_reason`) se muestra como **«SQL (AE) Lost Reason»** desde 2026-12-17
  (antes «Lost Reason» a secas, que parecía el general y confundía a los AE).
  Propiedades nuevas: negocio `mql_lost_reason`, `lead_life_deal`, `first_deep_dive_date`,
  `follow_up_date`, `credit_loop`, `credits_won`, `credits_expiring_date`; contacto `credit_loop`,
  `sql_lost_reason`, `role_hired` (mismo `name` que HubSpot). Datos existentes:
  `scripts/backfill_prop_sync.py` (en seco reporta diferencias; `--apply` completa sólo las nuevas
  vacías, primero desde HubSpot). Lead Life del contacto NO está en el mapa (lo manejan workflows).
  **2026-11-27**: + Role to Hire (`common`). **SQL Date la manda el negocio** (no va en `LINKS`):
  al contacto va la **última** de sus negocios (2026-12-22, pedido de la owner; antes la primera), para
  que los workflows usen una sola propiedad «SQL Date»; la ficha lista todas si hay más de una
  (`deals.contact_sql_dates`, `sql_dates` en `GET /contacts/<id>`); el contacto sólo rellena negocios abiertos sin fecha
  (`fill_sql_date_from_contact`, y en `pull_into_deal`) **que ya llegaron a SQL, y nunca con la fecha
  de otro negocio suyo** (`contact_sql_date_fits`, 2026-12-22: el SQL es del negocio, no del lead).
  Caso Gianluca Pavlovic: su 2º negocio, en Intro Call, heredó la SQL Date del 1º, el envío la mandó a
  HubSpot y una automatización de allá marcó negocio y contacto SQL (AE). Para sacar una fecha heredada:
  `scripts/fix_inherited_sql_date.py --deal X --contact Y` (en seco / `--apply`; HubSpot + Hub, sin
  workflows del Hub). `summary_for_contacts()` (reemplaza a
  `deep_dive_dates_for_contacts`, que sigue adentro) calcula en el contacto, sobre TODOS sus
  negocios: SQL Date, First/Last Deep Dive, First/Last Closed Win y Closed Lost Date (fecha del
  negocio o, si falta, `stage_dates`) y los checks First Intro Call Completed (≥ SQL), Deep Dive
  Completed (≥ Deep Dive), NDA Signed (≥ NDA Signed o `nda_signed_date`), que sólo se prenden.
  Nunca vacía lo que vino de HubSpot. Corre en `after_stage` (toda etapa), al asociar contactos y
  cuando cambia en el negocio una de `SUMMARY_DEAL_KEYS`. Owner no se sincroniza (BDR ≠ AE).
  Datos existentes: `scripts/backfill_contact_summaries.py` (en seco / `--apply`).
- **Negocios (deals, 2026-11-04)**: el pipeline de ventas de HubSpot (*Proceso De Contratación*
  y *Vintti AI Pipeline*) como tablero por etapa en la sección Negocios (`prospecting-deals.js`):
  arrastrar = cambiar de etapa, tabla, filtros, export, panel del negocio, tarjeta en la ficha de
  la empresa y lista en el panel del contacto. Tablas en `backend/prospecting/deals.py`
  (`prospect_deal_stages` sembrada de HubSpot con labels/orden/% — sin HubSpot, de
  `deal_fields.DEFAULT_STAGES` —, `prospect_deals`, `prospect_deal_contacts`, y
  `prospect_company_events.deal_id`); catálogo en `deal_fields.py`. **Cambiar de etapa abre
  «Propiedades dependientes», igual que HubSpot** (pedido de la owner): `STAGE_FORMS` = (campo,
  obligatorio) por etapa, en el orden de HubSpot; el popup muestra todos (`GET
  /deals/<id>/stage-form`, `POST /deals/stage-form` para uno nuevo), **prellenados** de la empresa /
  contacto (`PREFILL`), y lo cargado **rellena los vacíos** de la empresa y el contacto
  (`deals.fill_related`, con historial y workflows). **Toda escritura de negocio (`_deal_write`: crear, editar, mover de etapa, asociar empresa/contactos) corre además el tick al instante de su empresa y sus contactos** (`_tick_deal_records`, 2026-12-02): lo que copia `prop_sync` (SQL Date…) no dispara nada por sí solo, y antes sólo corría si `fill_related` rellenaba un vacío (Accountants Group pasó a SQL sin empresa en el negocio y sin vacíos en el contacto → ni el wf 14 ni el 5, y el cron no pasó por horas). Sólo los obligatorios frenan (409
  `needs_fields`). SQL y NDA Sent salieron de las capturas de la owner (2026-11-04); NDA Signed y Closed
  Lost, de lo que el sync de oportunidades ya sabía que HubSpot exige. **Candidate Signed, Closed
  Won y Closed Lost de un negocio CON oportunidad se mueven sólo desde Opportunities**
  (`OPPORTUNITY_OWNED_STAGES`; el server responde 400): ahí nacen el hire, el MKT Collab y el motivo,
  que el hub le empuja a HubSpot. `deals.copy_closing_values()` copia al negocio esos mismos valores
  con la misma regla del push (`hire_values_for_opportunity`; se pisa todo menos Role Hired; MKT
  Collab / Closed Win Date / fecha de cierre sólo al ganar; Closed Lost: motivo, detalle y fecha).
  Corre en `reflect(values=True)`: el cron y al abrir un negocio, no en cada carga del tablero. Role to hire + Model se
  exigen además desde Deep Dive si faltan (sin eso no hay oportunidad). Las opciones de los
  desplegables salen de las propiedades de deal de HubSpot (`prospect_deal_field_options`, se
  siembra con las etapas); sin opciones, el campo va como texto. La propiedad «Company Name» del
  negocio es `company_name_deal`: `company_name` en las lecturas es la empresa asociada del Hub. **Los filtros de historial de EMPRESA excluyen `deal_id`**
  (`objects.history_filter`, `engine` y `property_history`): si no, el owner de un negocio contaría
  como owner de la empresa en un workflow. **Workflows de negocios todavía no**: el catálogo va en
  `options.deals`, aparte de `objects`, para que el editor de workflows no lo ofrezca.
  **Puente al hub** (`deal_to_hub.py`, la regla del sync de HubSpot): **SQL** crea o vincula la
  cuenta (`_find_existing_account` y compañía de `hubspot_routes.py`) y sella `account.sql_date`
  una vez; **Deep Dive o más** crea la oportunidad (`_insert_opportunity_from_deal`, sales lead del
  pipeline, Role to hire → puesto, to-dos, mail de Credit Loop, Slack de Sourcing después del
  commit) con el mismo **freno**: si la cuenta tiene opps sin negocio atado, queda «esperando
  decisión» y la ficha ofrece **Vincular** / **Es nueva, creala**. Etapas siguientes empujan la opp
  sólo hacia adelante (NDA Sent, NDA Signed → Sourcing); Signed / Close Win / Closed Lost los mueve
  la recruiter en Opportunities y `deals.reflect()` (al abrir el tablero y en el cron) lo trae al
  negocio, sin retroceder. **`reflect()` corre los workflows de los negocios que movió (2026-12-03)**
  con `deals.tick_deal_records()` (empresa del negocio + de sus contactos; contactos sin empresa
  por `contact_ids`; nunca la global), después de copiar los valores de cierre y con SAVEPOINT.
  Antes no los corría: Arcady Media pasó a Closed Won desde su opp y «Closed Win → ACTIVE CLIENT»
  quedó esperando al cron horario. `_deal_write` usa la misma función. **Negocio sin empresa**
  (y su contacto con empresa): **se asocia solo** (`deals.adopt_contact_company`, decisión de la
  owner 2026-12-03, source `auto:empresa_del_contacto`) si todos sus contactos son de UNA empresa,
  de prueba con prueba, y `company_fits()`: el nombre se parece o el mail de un contacto es del
  dominio de la empresa. Corre en `set_contacts` (también al crear), en `store.set_contact_company`
  (a un contacto le ponen empresa) y en el sync / importación de HubSpot. **No en cada guardado**:
  un «Quitar» hecho a mano no se deshace solo. Lo que no pasa el control queda con el aviso de
  la ficha («Asociar <empresa del contacto>», un click) y en la bandeja «Faltan datos», sin los
  Closed Lost. Los que ya existían: `scripts/adopt_deal_companies.py` (en seco / `--apply`). Al
  2026-12-03: 199, de los que 194 se asocian y 5 no pasan el control porque el contacto está en
  otra empresa (Swordpoint → WinGen con mail @swordpoint.ai).
  Las opps que crea nacen con `hubspot_deal_id` NULL: el sync de HubSpot
  no las toca. Un negocio dummy no crea nada. **Negocio importado de HubSpot (desde 2026-11-25)**:
  movido por una persona en el Hub, también crea cuenta y opp (Delancy CPA pasó a SQL / Deep Dive en
  el Hub con HubSpot en Intro Call y no se creaba nada). Nacen **con el `hubspot_deal_id`** del
  negocio, así `/hubspot/sync/opportunities` las encuentra por ese id cuando HubSpot se pone al día
  (no duplica, no retrocede); si el sync la creó primero, `_opp_by_hubspot_deal()` la ata. Lo que
  viene sólo de HubSpot (sync de negocios) no llama a `deal_to_hub.run()`: ahí crea el sync de opps. **El día del corte**:
  ver la checklist completa en `hubspot.md` → «Corte de HubSpot: el «interruptor»». **HubSpot → Hub**: importación
  `backend/scripts/import_hubspot_deals.py` (dry-run por defecto, después de empresas y contactos) +
  tercer paso del cron (`POST /prospecting/hubspot/sync-deals`, marca `prospect_deals`), lógica en
  `hubspot_deals.py`: sólo los 2 pipelines, etapa por `hubspot_stage_id`, empresa/contactos por
  asociación, foto `hubspot_seen` (clave `__stage` para la etapa); con oportunidad, HubSpot no hace
  retroceder la etapa. De paso se arregló el mail de Credit Loop del sync de oportunidades
  (`payload` sin definir → NameError tragado, no salía nunca).
- **Negocios duplicados Hub ↔ HubSpot (fusión automática, 2026-11-27)**: `find_adoptable` sólo mira
  al CREAR el negocio de HubSpot; si ése llegó antes que su contacto (Siana Marketing: HubSpot 9/11
  sin contacto ni empresa, workflow #13 del Hub el 10/11), el par se escapaba. `prospecting/deal_merge.py`
  (`find_pairs` + `merge`, antes en `scripts/merge_duplicate_deals.py`, que ahora lo importa) corre al
  final de cada `hubspot_deals.sync()` no-dry (stat `duplicados_fusionados`, SAVEPOINT por par).
  `merge()` también pasa la empresa si el que queda no tiene (`D.set_company`) y recalcula
  `pull_into_deal` + `summary_for_contacts`. **Empresa asignada tarde (2026-12-10)**: el workflow #13
  exige `company.name`; si el contacto entra por Calendly sin empresa, HubSpot trae su negocio ese día
  y el #13 recién crea el suyo cuando una persona le pone la empresa (Powertranz #612/#651: 9 días;
  también Apparel Works, Intio Capital, Boyum). Fuera de la ventana de 3 días → no se fusionaban.
  `find_pairs` tiene una **segunda pasada** anclada en la reunión: negocio de HubSpot creado a ≤3 días
  de la `date_of_meeting_scheduled` (más reciente) de sus contactos + negocio del Hub con ese contacto
  creado desde esa fecha (`find_adoptable(created_after=)`). Un re-agendado cambia la fecha → siguen
  siendo dos. Fusión puntual (incluso cerrados o fuera de ventana): `scripts/merge_duplicate_deals.py
  --pair KEEP DROP [--apply]`; se niega si los dos tienen id de HubSpot u oportunidad. **No es del
  Hub**: Trace #666/#669 — HubSpot creó uno por pipeline (Hiring y, al marcar Vintti AI, otro en Vintti
  AI); los dos llegan por el sync con su id y no se fusionan desde acá.

### Tabla, vistas y paneles

- **Edición masiva (2026-10-29)**: tildar empresas (tabla) o contactos (pestaña Contacts) →
  **Editar** → una propiedad y un valor para todos. `POST /prospecting/companies/bulk` y
  `/contacts/bulk` con `ids` o con `filters` (los mismos params del GET: «Seleccionar las N que
  coinciden con los filtros» manda los filtros, no los ids). Filtran con `_company_where()` /
  `_contact_where()` de `store.py`, los mismos de las listas: no armar otro WHERE. Cada registro
  va por `update_company()` / `update_contact()` (historial por campo, igual que de a uno) dentro
  de un **SAVEPOINT**: un valor inválido salta ese registro sin abortar el lote. Workflows: un
  `emit_event()` por registro y un `tick()` por empresa. Lo usa cualquiera con acceso (como la
  edición de a uno); inscribir en workflow sigue siendo de `WORKFLOW_EDITORS`. Empresas: sólo
  `EDITABLE_FIELDS`; contactos: todo el catálogo menos `email` (único). Tope `BULK_MAX` = 1000.
  **«o las primeras [N]» (2026-12-03)**: con la página tildada y el filtro con más registros, la barra
  ofrece elegir N (hasta `min(total, 20000)`); manda `filters` + `limit` + `limit_sort` y `_bulk_target_ids()` toma
  **los N de arriba en el orden que tenía la tabla al elegirlos** (`company_ids()` / `contact_ids()`
  con `sort` → `order_sql()`; hasta 2026-12-10 eran los N de id más bajo, y con la tabla ordenada no
  coincidían con lo que se veía). Sirve
  para corregir de a tandas: lo editado deja de cumplir el filtro y la siguiente tanda avanza sola.
  Vale igual para Eliminar, Exportar y «Por segmento». **Desde 2026-12-10 N llega a 20.000**
  (pedido de Manuela, para exportar de una): cada acción tiene su máximo — Exportar `EXPORT_MAX`
  20.000, «Por segmento» `views.SEGMENT_MAX` 20.000 (era 5.000; la lista de vistas manda los ids al navegador, ~120 KB por segmento lleno), Editar/Eliminar `BULK_MAX` 1.000 — y el menú
  «Acciones» deshabilita la que no da («Máximo N por vez»). `_bulk_target_ids()` **rechaza** (400) un
  `limit` mayor al de la acción; antes lo recortaba en silencio (8.000 + Editar = tocaba 1.000). El JS
  repite los topes en `SELECT_MAX` / `SEGMENT_MAX` / `BULK_MAX` de `prospecting.js` (`ACTION_MAX`):
  si cambia uno, cambiar el otro.
- **Eliminar (2026-11-06)**: Acciones → «Eliminar» (tildados o todos los del filtro), desde el
  2026-11-09 todos menos los BDRs (`_gate(cur, staff=True)` = admin + `WORKFLOW_EDITORS` +
  `EXTRA_ACCESS_EMAILS`, `can_delete` de `/me`; también el `DELETE /contacts/<id>` del panel).
  «Registros eliminados» sigue en Configuración. `POST /prospecting/companies/delete` y `/contacts/delete`, mismos `ids` / `filters` que la
  edición masiva. **Borrar una empresa NO borra sus contactos** (como HubSpot): las FK de `company_id`
  son ON DELETE CASCADE, así que `store.delete_companies()` primero los deja sin empresa y suelta su
  historial e inscripciones (`company_id = NULL`). Un contacto borrado cierra sus inscripciones
  abiertas (`contact_id` no tiene FK). Todo queda en `prospect_deleted_records`, que además es la
  **lista de bloqueo**: `upsert_from_clay` (clay_record_id o dominio) y los syncs de HubSpot
  (`hubspot_id`) no lo recrean. Calendly sí (un lead que vuelve a agendar es nuevo). Configuración →
  «Registros eliminados» → «Permitir que vuelva» lo saca de la lista.
- **Ex-owners en los filtros** (2026-12-02): `store.list_former_owners()` = quien ya no es BDR activo
  pero tiene empresas o contactos a su nombre (Victoria, Abril…). Va en `options().former_owners` y en
  `Ctx.filter_owners`: se puede FILTRAR por ellos (condiciones y ramas, «· ya no es BDR» en el chip),
  nunca asignarlos (acciones y desplegables de owner siguen con `list_bdrs`).
- **Alta manual de empresas (2026-11-06)**: botón «Nueva empresa» (sección Empresas) y «Crear
  empresa "…"» al final del buscador de empresa del panel del contacto (queda asociada al guardar).
  Un solo modal, `ProspectingContacts.newCompanyModal()`. `POST /prospecting/companies` →
  `store.create_company()`: cualquiera con acceso, `lead_source = 'Manual'`, owner sólo BDR activo,
  **ya está (sitio o LinkedIn) → 409 con la existente** («Usar esta»); exige sitio o LinkedIn. La lista de borrados no la frena (lo
  decide una persona). Cada campo con valor queda como cambio desde vacío y pasa por
  `_run_instant()`, así el owner dispara el workflow 2 igual que con Clay.
- **Importar CSV (2026-11-25)**: Empresas → «Importar CSV» → `POST /prospecting/companies/import`
  (`backend/prospecting/csv_import.py`). **Mapeo de columnas como HubSpot**: al elegir el archivo, el dry devuelve
  `headers`, `mapping` sugerido (alias de `_ALIASES`/`_EXTRA_ALIASES` → label de la propiedad → palabra clave),
  `fields` y un ejemplo por columna; la persona cambia cada columna o la marca «No importar» y se vuelve a revisar
  mandando `mapping`. Una propiedad va a una sola columna. Sin columna de website ni de LinkedIn no se clasifica nada.
  El lector usa el formato CSV estándar (del Sniffer sólo el separador, sobre la fila de títulos): con la muestra
  cortando un texto multilínea adivinaba `doublequote=False` y partía celdas en filas falsas (2026-12-07).
  Por fila, contra las reales, por **dominio** y si no, por **LinkedIn de la empresa** (`store.normalize_linkedin_company`
  → `company/<slug>`; 2026-12-07): sin website y sin LinkedIn → error; dominio o LinkedIn repetido en el archivo →
  salteada; en «Registros eliminados» (sólo por dominio) → salteada; no existe → se crea (`create_company` + el resto con `update_company` sin validar, como
  Clay; sin nombre → error); existe **sin owner, con owner inactivo (no está en `list_users`) o en Recycled** → se asigna owner (y semana), el resto sólo rellena
  vacíos; existe con owner → salteada («ya es de X»). **Owner**: un BDR importa a su nombre; `can_manage_owner`
  elige el BDR en el desplegable y puede mapear una columna «Prospecting Owner» por fila (ID del Hub, email o
  nombre si no es ambiguo; con varias columnas candidatas se sugiere la que más reconoce, y en empate la de IDs);
  la fila sin owner usa el desplegable. Status/start date del CSV no se importan. Cada fila con SAVEPOINT y
  `_run_instant` (workflow 2 como en «Nueva empresa»). Tope 2000 filas. Si `OPTS.bdrs` llegó vacío, el modal
  vuelve a pedir `/options`.
  **Import en tandas (2026-11-30)**: el import real va en tandas de 100 filas a aplicar (`rows: [desde, hasta]`,
  números de fila; el backend clasifica el CSV entero y aplica/devuelve sólo el rango, con eco `rows_range`).
  Motivo: ~860 filas en un request pasaron los 120 s del balanceador de App Runner → «Could not reach» y se
  perdió el detalle (gunicorn, con timeout 300, igual commiteó). Sin `rows_range` (backend viejo) el JS toma la
  respuesta como el import completo. Las pills del resultado filtran la tabla por acción.
  **Valores de lista mal escritos (2026-12-10)**: antes Lead Source «clay» frenaba la fila al crear
  (`create_company` valida enums) y Size / Origin mal escritos se guardaban tal cual. Ahora el dry devuelve
  `fixes` (`csv_import.value_fixes`: por columna con `options` enum/multi, cada valor distinto que no es
  opción + cuántas filas + `suggestion`) y el modal los muestra en «Valores que no coinciden con el Hub»
  con un desplegable (sugerida preseleccionada, o «Dejar vacío»). La página manda `value_map`
  `{campo: {valor: opción o ""}}` (`clean_value_map` descarta lo que no sea opción) y `apply_mapping` lo
  aplica; sin entrada usa la sugerencia. **Ninguna fila falla por un valor de lista**: va la opción o queda
  vacío (Lead Source vacío → «Manual», como antes). `suggest_option()`: igual sin mayúsculas/acentos/símbolos →
  rango numérico si la lista es de rangos (Size: «5,001-10,000» → 5000+) → difflib ≥ 0.85 → todas las palabras
  de una opción en el valor → el valor es parte de UNA opción («sales nav» → Sales Navigator/LinkedIn) →
  difflib ≥ 0.6. Cambiar un reemplazo no pide volver a revisar (no cambia la acción de cada fila).
- **Exportar a CSV (2026-10-29)**: Acciones → «Exportar a CSV», con las columnas que se elijan
  (arranca con las de la tabla). `POST /prospecting/companies/export` y `/contacts/export`, mismos
  `ids` / `filters` que la edición masiva (`_bulk_target_ids()`), tope `EXPORT_MAX` = 20000. El
  catálogo de columnas lo da `store.export_fields()` (también en `/options` → `export_fields`);
  en contactos la empresa del Hub sale como `hub_company`, porque `company_name` ya es una
  propiedad del contacto. CSV con BOM (acentos en Excel), fechas con hora en hora Argentina.
- **Editar en la celda (2026-10-30)**: en Contactos todas las propiedades se editan con un click
  en la tabla (menos Name, que abre el panel, y Company, que es el link); en Empresas además de
  Owner/Status/Not ICP, Start Date, Semana y Lead Source. Lo de Clay sigue de lectura (decisión de
  la owner). Un solo `inlineEdit()` en `prospecting.js`, con los controles de
  `ProspectingContacts.fieldControl()`; guarda por los PATCH de siempre (historial y workflows).
- **Orden por columna (2026-10-30)**: click en el título → menú con las formas según el tipo
  (A→Z, menor→mayor, más recientes, **orden de la lista** para Size/Status/Lead Life, owner por
  **nombre**, Sí/No primero). Un solo `store.order_sql(obj, sort)` para empresas y contactos;
  `sort` = `<campo>:<asc|desc|list_asc|list_desc>` (`views.SORT_MODES`), vacíos siempre al final.
  El texto se ordena con `COLLATE "es-x-icu"`: la intercalación de la base (en_US) ignora los
  espacios y ponía «Agustina» antes que «Agustin Penna». Las vistas de contactos guardan `sort`.
- **Historial por propiedad (2026-10-29)**: el reloj junto a la etiqueta de cada campo (ficha de
  la empresa, vista rápida, panel del contacto) abre quién la cambió, cuándo y de qué a qué
  (`GET /prospecting/<companies|contacts>/<id>/history?field=` → `store.property_history()`,
  sobre el mismo `prospect_company_events` de la actividad, sin su tope de 300). Clay no registra
  campo por campo al crear una empresa: el «valor al crearse» es el `old_value` del cambio más
  viejo o el actual. Front compartido en `prospecting-history.js` (botón `data-hist`).
  La edición masiva escribe sus eventos con `source = "bulk:<n registros>"` (y el `actor` de
  siempre): historiales y actividad la muestran con la etiqueta «Edición masiva · n».
- **«Por segmento» + vistas de contactos (2026-10-29)**: Acciones → «Por segmento» crea una vista
  nueva sólo con lo seleccionado (`POST /prospecting/views/segment`), con las columnas que se
  elijan. Es **fija**: `config.segment_ids` guarda los ids de ese momento, también con «todas las
  del filtro». La tabla la pide con `segment=<view id>` y `_company_filters()` /
  `_contact_filters()` lo traducen a `ids` vía `views.segment_ids_of()` (sólo vistas propias o
  compartidas; si no, vacío). Los demás filtros y la edición/export funcionan dentro del segmento.
  Guardar la vista sin `segment_ids` no lo borra (`views.update()` lo conserva). Las vistas tienen
  `object` (`company` | `contact`): las de contacto van en la tira de la pestaña Contacts (columnas
  elegibles y filtros búsqueda / Lead Life / Owner guardados con la barra «Unsaved changes»; el
  orden de esa tira va en `prospect_view_prefs.contact_tabs`, `PUT /views/tabs` con
  `object: "contact"`). Las columnas también se mueven arrastrando el encabezado de la tabla
  (`bindHeaderDrag()`, empresas y contactos); en «Todos los contactos» quedan en el navegador y no entran en las pestañas de empresas. En `/contacts`,
  `company_name` sigue siendo la empresa del Hub (la leen workflows y fichas); la propiedad del
  contacto viaja como `contact_company_name` y la del Hub también como `hub_company`.
- **Vistas de contactos al nivel de Empresas (2026-11-06)**: la tira de Contactos tiene `+` (crear
  desde la vista actual o en blanco, compartida o no), botón **Columns** y **Advanced filters**. La
  vista guarda búsqueda / Lead Life / Owner / **Company** (`any`/`none`; faltaba en
  `CONTACT_FILTER_KEYS` y se perdía al guardar) + filtros avanzados + columnas + orden. Los avanzados
  son condiciones de workflow de CONTACTO (`conditionsPanel(..., "contact")`, validadas en
  `_contact_filters()` y `views._clean_contact_config()`); `_contact_where()` los mete como
  `ct.id IN (SELECT … FROM prospect_contacts WHERE <compile_conditions(…, "contact")>)` porque el
  compilador escribe sin alias. Verificado: mismo resultado que `engine.matching_ids()`.
- **Paneles (métricas de BDRs, 2026-11-06)**: sección «Paneles» del menú, los reportes de HubSpot
  que la owner pasa de a uno. `GET /prospecting/panels/<key>?from=&to=` (cualquiera con acceso) →
  `backend/prospecting/panels.py` (`PANELS`) devuelve **filas a nivel registro**, y
  `docs/assets/js/prospecting-panels.js` agrupa por período (mes / semana / trimestre) y persona:
  barra, celda del ranking y detalle salen de las mismas filas. En vivo, sin caché.
  **Sin Mia ni Valentina Cadirola en ninguna métrica (Vintti AI; owner, 2026-12-22)**:
  `panels.VINTTI_AI_PEOPLE`, por Scheduled By o Prospecting Owner. **Sólo por persona**: un lead de
  Vintti AI que agenda una BDR le cuenta a ella (no filtrar por el check `vintti_ai` ni por el
  pipeline; la owner lo descartó). Vale para Paneles, «Faltan datos», Outbound Review y Weekly Sales
  Scores. Las cuadraturas «exactas» con HubSpot de abajo son anteriores a esto. En `people_order`
  las dos conservan su lugar para no correr colores. **SQLs by BDR** =
  contactos distintos por SQL Date del negocio asociado × Scheduled By, con los 5 filtros del reporte
  de HubSpot: Scheduled By conocido y fuera de `EXCLUDED_SCHEDULERS` (bahia, agustin, mariano,
  mia, valentinacadirola), email fuera de `@vintti.com` («Internal Team»), Meeting Date & Time conocido
  (HubSpot pedía > 2026-01-01; acá el corte lo da Desde/Hasta) y negocio con SQL Date. Cuadra exacto
  con HubSpot (ene–nov 2026: 6/8/12/12/19/14/14/6/9/16/2). **No hay datos antes de dic-2025**: «SQL
  Date» arranca el 25-11-2025. Cada BDR tiene un color fijo en el ranking (`PALETTE`, por email).
  **SQLs by BDR · VinttiKids** = el mismo panel con `team="vinttikids"`: además Scheduled By ∈
  `panels.team_members(cur, "vinttikids")`. Ídem **NextGen**. **Equipos (2026-12-17)**: salen
  del líder del Dream Team (`users.lider`, `panels.team_map()`): Anita (ana@) = VinttiKids, Justo = NextGen
  (`constants.TEAM_LEADS`); la lista fija `panels.TEAMS` es sólo respaldo para quien no tiene a
  Ana/Justo de líder (los que ya no son BDR: Abril, Victoria…). Misma regla en Intro calls / Lead
  Quality por equipo, Outbound Review, el export y el Slack de Weekly Sales Scores. Un BDR que no
  aparece se arregla en **Configuración → «Equipos de BDRs»** (`GET/PATCH /prospecting/bdr-teams`,
  `_can_configure`): escribe `users.lider` (también mueve Dream Team, PTO y offboarding); no hay
  «quitar equipo» (lider NULL rompe aprobaciones de PTO). Un equipo nuevo = una entrada en
  `TEAM_LEADS` + sus paneles en `PANELS` (back y front).
  **Roster (2026-12-17)**: SQLs / Intro calls / Lead Quality x BDR (general y por equipo) mandan
  `roster` = BDRs activos (`panels.roster()`: `store.list_bdrs`, del equipo si hay `team`, sin los
  excluidos del panel); el front (`CountByBdr`) los muestra con 0 al final del mapa de calor y en
  el filtro de BDRs aunque no tengan filas. Quien no tiene SQLs no tiene color (`people_order`): gris. **El color de cada persona es el mismo en todos los paneles**:
  sale de `people_order` (quienes tienen algún SQL, por fecha de su primer SQL; 24 colores en `PALETTE`), no de las filas
  del panel; alguien nuevo va al final y no corre a nadie.
  **Weekly Sales Scores** (Slack, lunes 07:00 AR) usa `sqls_by_bdr` y `TEAMS`: cambiar el panel cambia el mensaje (ver `notifications.md`).
  **Se ven de a uno** (2026-11-06): barra ‹ selector › arriba (`PANELS` del front con `title` +
  `group`; el grupo es un `<optgroup>` y se lee arriba del nombre). Los 3 de SQLs van en el grupo
  «SQLs - Monthly YTD». Cada panel se arma la primera vez que se muestra y después sólo se oculta
  (conserva sus filtros); el último visto queda en `localStorage` (`pp_current_v1`). ← / → también
  cambian de panel.
  **Intro Calls** (grupo «Intro Calls - Monthly YTD», 2026-11-07): `panels.intro_calls()` + equipos,
  contactos por **Date of Meeting Scheduled** × Scheduled By, sin negocios: Scheduled By conocido y
  fuera de `EXCLUDED_SCHEDULERS`, fuera de Internal Team, Meeting Date & Time conocido, Date of
  Meeting Scheduled conocido. Ene–oct 2026 = 17/26/28/35/45/26/30/26/36/54, igual que HubSpot (el
  contacto 4230 tenía la fecha vieja: en HubSpot cambió y la importación no la aplicó; corregido a mano
  el 2026-11-07). **Incidente 2026-12-03**: ~28 contactos con reuniones de ene–may 2026 (BDRs que ya
  no están) quedaron con Date of Meeting Scheduled = 2/3 dic y aparecieron en la semana del 30/11.
  Arreglo: `scripts/restore_meeting_scheduled_20261203.py` (valor anterior del historial, blinda
  workflows) y después `scripts/clear_hubspot_dms_20261203.py` (HubSpot). Sus eventos llevan
  `source='repair_…'`, que `_rebooked_intros()` ignora. Ver `historical-decisions.md`. En
  el front es el mismo panel (`CountByBdr`) con `METRICS.sql` / `METRICS.intro`; las filas traen
  `date` (la dimensión). `people_order` une SQLs e intro calls (sin los excluidos): 28 personas, 32
  colores en `PALETTE`.
  **Lead Quality** (subtítulo «Reasons why intro call were not SQL», 2026-11-07): `panels.lead_quality()`
  = contactos con **MQL (AE) Lost Reason** por mes de Meeting Date & Time (UTC); Scheduled By conocido y
  fuera de `LQ_EXCLUDED_SCHEDULERS` (bahia, agustin, mariano y, desde el 2026-12-22, mia y valentinacadirola). «Lead Life alguna vez Closed Lost» no se aplica: todos los
  que tienen motivo lo cumplen. **Cuenta el motivo del Hub, incluido el copiado del negocio por
  `prop_sync`** (decisión de la owner): da 175 contra 162 de HubSpot, cuyos contactos no tienen el
  motivo que sí tiene su negocio (`deal_lost_reason`). El panel general desglosa por motivo
  (`groupKey: "reason"`, colores fijos `REASON_PALETTE` en el orden de `MQL_LOST_REASONS`), también por
  equipo (= «Lead Quality - VinttiKids/NextGen» de HubSpot, todos los motivos); «Lead
  Quality x BDR» (+ VinttiKids / NextGen) desglosa por persona con un desplegable de motivo que
  arranca en Timing. Dos paneles leen el mismo endpoint: el DOM y las preferencias van por `uid`.
  **«Descargar todo» (2026-12-03)**: botón en la barra ‹ › (`exportAll()` de `prospecting-panels.js`).
  Un CSV con las filas de `sqls_by_bdr`, `intro_calls`, `lead_quality` y `not_icp_reason`, con
  columnas «Métrica» y «Equipo». Usa el Desde/Hasta del panel visible (`inst.range()`; si no
  tiene, va de 1-ene a hoy), y Not ICP sale completo. Los endpoints de equipo no se repiten como
  filas: sólo arman el mapa `scheduled_by` → equipo, porque el backend filtra el equipo sólo por
  Scheduled By (`TEAMS`). Si eso cambia, «Equipo» deja de cuadrar. Not ICP toma el equipo por
  `owner` con el mismo mapa. Sólo frontend, sin endpoint nuevo.
  **«Faltan datos» (2026-12-03)**: lo que no cuenta en un panel por un campo vacío.
  `panels.metric_gaps()` / `contact_gaps()` / `deal_gaps()`. **Las reglas replican los WHERE de
  `intro_calls` / `sqls_by_bdr` / `lead_quality`**: si cambia un filtro, cambiar `_contact_gaps` /
  `_deal_gap` (mismo archivo). Paridad verificada: nada que hoy cuenta figura como faltante.
  Reglas (desde `GAPS_SINCE` = 2026-01-01):
  - **Intro call**: contacto con reunión (Meeting o Date of Meeting Scheduled) → exige Scheduled By,
    Meeting Date & Time y Date of Meeting Scheduled.
  - **SQL**: contacto con negocio con SQL Date → exige Scheduled By y Meeting.
  - **SQL del negocio** (sólo staff): negocio en SQL … Closed Win, o Closed Lost que pasó por ahí
    (`stage_dates`), sin SQL Date. La posición de la etapa sale de `prospect_deal_stages.position`.
    Se sugiere la primera entrada a esas etapas y la persona la aplica con un click. **Sin BDR no
    se avisa (2026-12-15)**: si `_deal_gap` no encuentra a quién atribuirlo (o es de
    `EXCLUDED_SCHEDULERS`) devuelve None, porque sin Scheduled By nunca contaría. Antes salía
    «Sin BDR» igual: 12 negocios de referral / website organic / AI con contactos de Lara o
    Mariano, ninguno de una ex-BDR. Las atribuidas a ex-BDRs se quedan (decisión de la owner).
  - **Lead Quality**: con MQL (AE) Lost Reason → exige Scheduled By y Meeting. Si es Closed Lost
    con reunión y sin SQL → exige el motivo.
  **Atribución** (decisión de la owner): Scheduled By; si falta, el owner del contacto y si no, el PO
  de la empresa, sólo si es BDR (`users.role` con BDR). Sin BDR (inbound) no se avisa. Al
  2026-12-03 eran 78 registros. **Ese respaldo sólo para outbound (2026-12-10)**: sin Scheduled By,
  se pide sólo si Origin = Outbound o Conversion Channel empieza con «Outbound» (`_is_outbound`;
  en negocios, `has_outbound` = algún contacto lo es). Antes 56 de 58 avisos eran de MKT (Website
  Organic, Event…) por ser de la empresa de una BDR, y Manuela les cargó Scheduled By: se vaciaron
  #9597, #9578 (Jack Guan, duplicados) y #9577. Con Scheduled By cargado no cambia nada (ya cuenta
  en los paneles). Se muestra en tres lugares:
  - en la ficha del contacto y del negocio, `metric_gaps` en GET y al guardar (`_with_gaps`, con
    SAVEPOINT: nunca rompe la ficha), con un banner y links al campo;
  - al guardar, un toast «Ahora cuenta» o «Todavía falta»;
  - en la bandeja (`GET /prospecting/panels/gaps`, botón de la barra ‹ ›): una BDR ve lo suyo sin
    negocios; staff ve todo, con filtro por BDR.
  Las fichas disparan `prospecting:gaps-changed` y Paneles recarga la bandeja y el panel visible.
  **Inicio y fin de cada BDR (2026-11-13)**: tabla `prospect_bdr_tenure` (email, inicio, fin,
  `end_reason` = `left` | `role_change`), autocreada y **sembrada con la tabla «Status of Contract» de
  la owner** (`panels.SEED_TENURE`, `ON CONFLICT DO NOTHING`: lo corregido nunca se pisa). Motivo
  sembrado: `role_change` si sigue activa en el Hub (Ana y Justo → BDM, Manuela → SOA). Cada panel la
  devuelve en `tenure`; en el mapa de calor por persona (no en Lead Quality por motivo) el período de
  inicio lleva una línea a la izquierda, el de fin a la derecha, lo de afuera va rayado en gris (con su
  número igual) y el nombre lleva «hasta ago ’26» / «→ BDM». Se edita en «Altas y bajas» (staff,
  `PUT /prospecting/panels/tenure`). No usa `users.ingreso_vintti_date`: no coincide con la realidad.
  **Sólo cuadra porque las propiedades tipo `user` aceptan gente que ya no está**: el sync de
  contactos resolvía Scheduled By contra usuarios ACTIVOS y descartaba a los ex-BDRs (93 contactos).
  Ahora, si no matchea a nadie del Hub, guarda el email del owner de HubSpot (activos y archivados) y
  su nombre en `prospect_people`. Contact Owner y Follow Up Task Owner aceptan **cualquier persona activa
  del Hub** (tipo `user` desde el 2026-11-24; antes `owner` = sólo BDRs y se perdían ~5.000 owners de Justo,
  Bahía, Mariano…), pero sin ese respaldo de ex-empleados (`hubspot_contacts.ACTIVE_ONLY`). Backfill ya
  aplicado: `scripts/backfill_scheduled_by.py` (blinda los workflows por condiciones).
  **Owner anterior (2026-12-01)**: el owner de HubSpot que ya no está en el Hub queda como texto en
  «Contact Owner anterior (HubSpot)» (contactos) y
  «Prospecting Owner anterior (HubSpot)» (empresas, `props`). El owner real se reasigna libre. Lo
  llena `scripts/backfill_empty_from_hubspot.py` (ver hubspot.md); el sync entrante no lo escribe.
  **Campos «Marketing (HubSpot)» y propiedades nuevas de empresa/negocio (2026-12-01)**: ver hubspot.md.
  **Not ICP Reason** (grupo «Rendimiento de Islas», 2026-11-10): `panels.not_icp_reason()` = TODAS
  las empresas con motivo (sin fecha, como HubSpot), por motivo × Prospecting Owner; sin owner =
  «Sin owner» (gris). En el front es otro componente, `ByCategory` (barras apiladas por owner + mapa
  de calor owner × motivo, drawer de empresas con `kind: "company"`). **Not ICP Reason <> BDR** = las
  mismas filas con `pivot: true`: una barra por owner (A→Z, «Sin owner» al final) y tramos por motivo.
  **Not ICP Reason <> Semana** = `dim: "week"`: una barra por «Semana» de la empresa (`week_label`,
  normalizada a «Semana N»; vacía = «Sin semana» al final), tramos por motivo, mapa de calor semana ×
  motivo en el color de cada motivo. El filtro de BDRs sigue siendo por owner. Cuadra con HubSpot
  semana por semana (38–46: 479/657/1114/1284/849/794/648/539/401).
  **Not ICP Reason - Lead Source** = `seg: "source"`: barras por motivo, tramos y mapa de calor por
  Lead Source. `lead_source = 'HubSpot'` es el relleno de la importación cuando HubSpot no tenía valor:
  se muestra como «Sin valor», igual que el reporte.
  **(Estado al 2026-11-13) Hasta deployar la lista de 6 motivos, el sync de prod sigue descartando los 4 nuevos**: después del
  deploy, volver a correr `scripts/backfill_not_icp_reason.py --apply` (es idempotente; el 2026-11-13
  ya recuperó 82 más). Los owners que no agendaron
  nada se suman al FINAL de `people_order`. Cuadra exacto con HubSpot (2054/1858/1474/738/384/299)
  **sólo desde que `NOT_ICP_REASONS` tiene los 6 motivos de HubSpot** («Otro», no «Other»): con 3,
  la importación y el sync descartaban el resto y 4676 empresas quedaron sin motivo. Las recuperó
  `scripts/backfill_not_icp_reason.py` (ya aplicado; trae de HubSpot en vivo, sólo rellena vacíos,
  actualiza `hubspot_seen` y blinda el workflow 7 «Not ICP conocido → DQL»: 275 de esas no estaban en
  DQL y así siguen, igual que en HubSpot).
- **Outbound Performance Review (2026-11-30)**: la planilla de la owner («Outbound Weekly» /
  «Outbound Monthly»), en vivo. **Sección propia del menú «Outbound Review»**, no dentro de Paneles
  (pedido de la owner, 2026-11-30): `SECTIONS` de `prospecting.js` con `requires: "can_see_deals"`,
  contenedor `#prOutboundView`, `ProspectingPanels.showOutbound()` (el componente `OutboundReview`
  vive en `prospecting-panels.js` y reusa su drawer). Selector Weekly / Monthly adentro; cada uno
  guarda su rango. **Sólo staff**: `panels.STAFF_PANELS` hace que `/panels/<key>` use
  `_gate(cur, staff=True)`. Los BDRs no lo ven. `panels.outbound_review()` **reusa `intro_calls()` y
  `sqls_by_bdr()` tal cual** y les agrega `team`, el Lead Source de la empresa (`source_bucket`),
  `meeting_date`, `is_sql` y `reason`; el front (`OutboundReview`) cuenta por Semana ISO o por mes.
  Filas: **BDRs total** = `panels.team_bdrs()`: usuarios con rol BDR cuyo `users.lider` es Ana
  (VinttiKids) o Justo (NextGen) (`TEAM_LEADS`), activos el último día del período. Rango =
  `prospect_bdr_tenure` si está cargado; si no, alta en `admin_user_access.created_at` hasta el día
  ANTERIOR a `deactivated_at` (2026-11-30: Abril, desactivada el 16-nov, seguía contando con la
  lista fija de `TEAMS` y sin fin en «Altas y bajas»; Paula, nueva de Ana, no contaba). El equipo de
  cada SQL / intro call también sale de `users.lider` (fallback: `TEAMS`).
  **Selección tipo planilla**: click en una celda = su detalle; arrastrar, Shift/Cmd+click o click en
  el nombre de la fila / la semana = varias celdas → barra con suma (o Lead Quality recalculado sobre
  la unión) y «Ver detalle» con los registros sin repetir (`selAgg()`; mezcla SQL + intro = `OR_M.mix`). **SQLs / Intro Calls (= MQLs)** son
  los mismos de sus paneles. **Lead Quality % (last 30 days)** (definición de la owner, 2026-12-01) = (SQLs + «Timing») / Intro
  Calls de los 30 días que terminan el último día del período (o hoy). Cada uno con la fecha de su
  panel: SQL Date, Meeting Date & Time (los Timing son las filas de `lead_quality()` con motivo Timing)
  y Date of Meeting Scheduled. Los totales de Team Development son Ana + Justo (sin quien no es de
  ningún equipo); el de Prospecting & Workflows, sólo Apollo + Clay. No cuadra exacto con la
  planilla en las semanas 46–47 ni por equipo: la planilla es una foto semanal.
  **Prospecting & Workflows** = por el Lead Source
  de la empresa (`SOURCE_BUCKETS`: Apollo, Apollo (Claude), Requested from Apollo → Apollo; Clay →
  Clay). Vacío / «HubSpot» / sin empresa = «Sin source»; el resto (Recycle …, Manual, Other, SN) =
  «Otros · sin clasificar». **Pendiente de la owner**: qué cuenta como «MKT workflows» y «Comeback
  workflows» (no hay ningún Lead Source que los identifique) y adónde van las variantes Recycle. Se
  muestran como filas «pendiente».
- **Menú de secciones (2026-11-03)**: el título de la página es un desplegable «Empresas ▾» con
  Empresas, Contactos, Negocios y Workflows (`SECTIONS` / `showSection()` en `prospecting.js`);
  debajo, como pestañas subrayadas, sólo las vistas de esa sección (la tira de contactos
  `#prCtTabs` vive ahí, ya no en la tarjeta).
  Cambiar de sección no descarta nada y la última queda en `localStorage`. **Configuración** (2026-11-03) junta «BDR IDs
  (Clay)» y el «Test panel», que antes eran botones del header sólo para pgonzales: la ven
  pgonzales, mia, manuela y bahia (`can_configure` de `/prospecting/me` = admin o `WORKFLOW_EDITORS`;
  `POST /dummy/seed` y `DELETE /dummy` piden lo mismo con `_gate(cur, settings=True)`).
- **Vistas guardadas por persona (2026-10-14)** — sólo tipo Tabla por decisión de la owner (un kanban u
  otro tipo sería un `type` nuevo en `config`), como las de HubSpot: el `+` de las pestañas
  crea una vista con filtros, **filtros avanzados**, columnas en el orden que se arrastren,
  orden de filas y tamaño de página. Todo en `backend/prospecting/views.py`: tablas
  `prospect_saved_views` (privada salvo `shared`; compartida = otros la agregan y la
  duplican, **sólo la dueña la edita**, lo frena el server) y `prospect_view_prefs`
  (pestañas que ve cada uno y en qué orden). Desde el 2026-11-06 hay UNA sola fija, «Companies» (`sys:all`), siempre primera: no se oculta ni se arrastra; My companies / Unassigned se arman como vistas propias. Desde el 2026-11-09 «Recycled» (`sys:recycled`, status Recycled) y «This Week» (`sys:week`: owner = quien mira + `week="__current__"`, que `_company_where()` traduce a la «Semana N» ISO de hoy en hora AR, sin importar mayúsculas) son fijas para todos, en ese orden (`SYSTEM_TABS` en `views.py` + `SYS_TABS` / `SYS_OVERRIDES` en `prospecting.js`).
  Los filtros avanzados son condiciones de workflow: el param `advanced` de
  `GET /prospecting/companies` pasa por `rules.validate_conditions()` +
  `compile_conditions()`, la misma lista blanca. En el front reusa `conditionsEditor()` de
  `prospecting-workflows.js` con la clave `"ext"` (`conditionsPanel()`), así el editor de
  workflows no cambió. Owner `__me__` = quien mira la vista. Las fijas siguen guardando
  columnas en `localStorage`.


### Propiedades editables

- **Propiedades editables desde la página (2026-11-25)**: Configuración → **Propiedades**
  (`docs/assets/js/prospecting-properties.js`) crea, edita, ordena, oculta y borra propiedades de
  empresas, contactos y negocios. Editan `PROPERTY_EDITORS` (= `OWNER_MANAGERS`: pgonzales, bahia,
  justo, ana, manuela, lara, mia); `/me` → `can_edit_properties`, y la sección Configuración se les
  muestra sólo con ese ítem si no son `can_configure`. Backend: `backend/prospecting/properties.py`
  + `/prospecting/properties*`. Tabla `prospect_properties` (autocreada): fila de una de fábrica =
  **override** (nombre, descripción, opciones, tipo texto ↔ desplegable, obligatoria, oculta, orden,
  grupo); fila `is_custom` = propiedad nueva, con su valor en `props` JSONB (para empresas se agregó
  `prospect_companies.props`; `objects.sql_expr` / `store._sort_value` la leen con `storage="props"`,
  `store.flatten_company()` la aplana en listas, ficha, export y `engine.load_company`).
  **Cómo llega al código**: `properties.refresh(cur)` reconstruye EN EL LUGAR `FIELDS`,
  `FIELDS_BY_KEY`, `EDITABLE_FIELDS` (ahora lista), `CONTACT_FIELDS*`, `DEAL_FIELDS*`, los grupos y los
  sets de `objects.OBJECTS`, desde una copia del catálogo de código + la tabla. Lo llama `_Db` en cada
  request (una consulta compara versión; sólo reconstruye si cambió, así se enteran todos los
  workers). **No copies esos catálogos a otra estructura al importar**: no se actualizaría. Los
  scripts sueltos (importaciones) no pasan por `_Db` y ven sólo el catálogo de fábrica.
  - Al pasar a desplegable un campo que ya tiene datos, la lista se precarga con los valores existentes.
  - **Obligatoria frena sólo lo manual** (decisión de la owner): `check_create` / `check_patch` en las
    rutas de alta y PATCH de empresa / contacto / negocio y en la edición masiva (no deja VACIAR una
    obligatoria; lo que ya faltaba no frena). Clay, HubSpot, Calendly, workflows y `prop_sync` no.
    No reemplaza `REQUIRED_ON_QUALIFIED` ni `STAGE_FORMS`.
  - **Desplegables**: un desplegable de empresa se valida contra su lista sólo a mano
    (`update_company(validate=True)`); Clay/HubSpot guardan lo que llegue y se ve igual. En contactos y
    negocios la lista valida siempre (como antes): si se quita una opción, el sync de HubSpot descarta
    ese valor (`avisos`). Las opciones editadas de un negocio ganan sobre las de HubSpot
    (`options_locked` en `deals.field_defs`). Renombrar / unificar opciones (`renames`) hace UPDATE de
    los registros con un evento `source='property_edit'` por registro, sin disparar workflows; los
    filtros de workflows/vistas que nombraban el valor viejo NO se reescriben (la respuesta los lista).
  - **Las de fábrica no se borran, se ocultan** (siguen en el catálogo con `hidden`, así los workflows
    que las usan siguen validando). Las que el código usa a mano (`properties._locked_keys()`: BDR_FIELDS,
    `prop_sync.LINKS`, `PREFILL`, `STAGE_FORMS`, `REQUIRED_ON_QUALIFIED`, columnas…) no se ocultan ni
    cambian de tipo; las opciones de `prospecting_status` no se editan. **Excepción (2026-12-15)**:
    una bloqueada de fábrica de texto (`_type_switchable()`, menos las de identidad de `_TYPE_FIXED`)
    puede pasar texto ↔ desplegable (nunca a `multi`): el valor sigue siendo el mismo string. Si queda
    como desplegable se marca `loose_options`: `clean_contact_value(strict=False)` (HubSpot, Calendly,
    `prop_sync`, PREFILL, y `update/create_contact` / `update/create_deal` con `source != "user"`)
    guarda igual un valor fuera de la lista; sólo lo manual se limita. Semana (`week_label`) está
    escrita a mano en el drawer (`prospecting.js`) y en la ficha (`prospecting-company.js`): ahí se
    lee el tipo del catálogo para mostrar el select. «Traer valores cargados» trae hasta 2000 valores
    distintos y las opciones se pueden pegar en bloque («Pegar varias», una por línea). Una nueva se borra (archiva) sólo
    si ningún workflow ni vista guardada la nombra (`usages()`, 409). Claves nuevas: slug único entre los
    tres objetos, fijo aunque se renombre.
  - En el front: columnas de empresa por catálogo (`syncCompanyColumns()` en `prospecting.js`; las nuevas
    se editan en la celda), tarjeta **Propiedades** en la vista rápida y la ficha
    (`ProspectingContacts.companyPropsHtml/companyPropsPatch`, con Lead Source), y el alta de empresa
    pide las nuevas y las obligatorias (`extraCompanyFields()`).
