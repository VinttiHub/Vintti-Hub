"""Chequeo Hub vs HubSpot de contactos y negocios. SÓLO LECTURA (2026-12-01).

Desde el 2026-12-01 ventas trabaja sólo en el Hub, y Marketing sigue usando HubSpot (los
dashboards de marketing/funnel leen HubSpot en vivo). Antes de construir el envío
Hub → HubSpot, esto mide cuánto le falta a HubSpot y en qué campos difiere. No escribe
nada en ningún lado: del lado de HubSpot sólo hace GET y `batch/read`.

Compara en el «idioma del Hub»: el registro de HubSpot pasa por el mismo mapeo del sync
entrante (`ContactMapping` / `DealMapping`: value → label, owner id → email) y se compara
contra el valor del Hub, normalizado por tipo de campo (fechas, fecha-hora en UTC al minuto,
listas ordenadas, números).

Categorías por registro:
- `al_dia`, `con_diferencias`
- `falta`: no está en HubSpot (sin id y, en contactos, tampoco por email).
- `existe_sin_atar`: el email ya es un contacto de HubSpot pero el Hub no tiene su id.
- `id_roto`: el Hub tiene un id de HubSpot que ya no existe (borrado o fusionado allá).
- `sin_email`: contacto sin id ni email (no hay cómo deduplicar al crearlo).
- `interno`: mails @vintti.com (no se comparan ni se van a mandar).

Lo usa `scripts/compare_hub_hubspot.py`.
"""
from __future__ import annotations

import re
from collections import Counter
from datetime import date, datetime, timedelta, timezone

from prospecting import hubspot_contacts as hs_contacts
from prospecting import hubspot_deals as hs_deals
from prospecting import store
from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY
from prospecting.deal_fields import CLOSED_LOST, DEAL_FIELDS_BY_KEY, STAGE_RANK
from prospecting.deals import _flatten as flatten_deal
from prospecting.rules import parse_datetime

# Los que leen los dashboards de marketing/funnel, más los básicos de identidad.
CONTACT_COMPARE = [
    "email", "first_name", "last_name", "owner_email", "lead_life", "date_of_meeting_scheduled",
    "meeting_datetime", "mql_source", "origin", "conversion_channel", "mql_ae_lost_reason",
    "company_name", "position", "phone_number", "linkedin_url",
    # Scheduled By (2026-12-21): sin él, el reporte «Intro calls by BDR» de HubSpot no contaba
    # las intro calls que se agendan en el Hub (Calendly, Google Calendar, carga a mano).
    "scheduled_by",
]
# Montos y datos del hire NO: ésos los manda el push de oportunidades (hubspot_push_values.py).
DEAL_COMPARE = [
    "name", "owner_email", "close_date", "sql_date", "lead_life_deal", "origin",
    "conversion_channel", "lost_reason", "lost_reason_detail", "mql_lost_reason",
]
# Campos que el envío Hub -> HubSpot sólo RELLENA (si HubSpot los tiene vacíos), nunca pisa
# (decisión de la owner, 2026-12-01). Date of Meeting Scheduled: HubSpot tiene la PRIMERA
# reunión y el Hub la última; los dashboards anclan el MQL en esa fecha, pisarla movería
# MQLs viejos al mes actual. Company name: a veces HubSpot es el bueno («hola» vs
# «E-solutions»). Close date: no está claro cuál es el bueno (12 negocios distintos).
# Scheduled By va con Date of Meeting Scheduled: en una reagenda el Hub tiene quién agendó la
# última reunión y HubSpot quién agendó la primera; pisarlo dejaría la fecha vieja con el BDR
# nuevo (2026-12-21: 448 iguales, 8 vacíos en HubSpot, 3 distintos y los 3 son reagendas).
CONTACT_FILL_ONLY = {"date_of_meeting_scheduled", "meeting_datetime", "company_name", "scheduled_by"}
DEAL_FILL_ONLY = {"close_date"}
INTERNAL_DOMAIN = "@vintti.com"
# También subdominios (avisos@olympics.vintti.com apareció en el envío, 2026-12-02).
INTERNAL_SUBDOMAIN = ".vintti.com"


def hubspot_moved(seen, key: str, hs_enc, hub_enc) -> bool:
    """¿El valor de HubSpot cambió desde la última foto del sync (`hubspot_seen`) y el Hub
    todavía no lo tiene? Entonces el envío Hub → HubSpot NO lo pisa: lo trae el sync en la
    vuelta siguiente (misma regla que el sync: «HubSpot gana sólo cuando cambia»).

    Sin esto, un cambio hecho en HubSpot antes de que corra el sync se perdía: el envío
    escribía encima el valor viejo del Hub. Caso real: Joan (contacto 266700283222), Mia lo
    pasó a DQL en HubSpot el 2026-12-02 11:52 y el envío de las 17:37 lo volvió a MQL (BDRs)
    porque el sync no había corrido en el medio.

    Los valores llegan ya codificados como los guarda el sync (`_enc` / `_enc_any`). Sin foto
    para ese campo no se sabe si cambió: no frena (el Hub gana, como antes)."""
    if not isinstance(seen, dict) or key not in seen:
        return False
    return hs_enc != seen[key] and hs_enc != hub_enc


def is_internal(email: str) -> bool:
    e = (email or "").strip().lower()
    return e.endswith(INTERNAL_DOMAIN) or e.endswith(INTERNAL_SUBDOMAIN)
_AR = timezone(timedelta(hours=-3))


# --------------------------------------------------------------------------- #
# Normalización
# --------------------------------------------------------------------------- #
def _norm(v, ftype: str | None):
    """Valor comparable (texto) o None. Mismo resultado para el mismo dato venga de donde venga."""
    if v is None or v == "" or v == []:
        return None
    if isinstance(v, (list, tuple)):
        parts = sorted(str(x).strip() for x in v if str(x).strip())
        return "; ".join(parts) or None
    if ftype == "datetime":
        dt = v if isinstance(v, datetime) else parse_datetime(str(v))
        if dt is None:
            return str(v).strip()
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_AR)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    if ftype == "date":
        if isinstance(v, datetime):
            return v.date().isoformat()
        if isinstance(v, date):
            return v.isoformat()
        return str(v).strip()[:10]
    if ftype == "number":
        try:
            return format(float(v), "g")
        except (TypeError, ValueError):
            return str(v).strip()
    if isinstance(v, bool):
        return "true" if v else "false"
    text = " ".join(str(v).split())
    if ftype in ("user", "email") or "@" in text and " " not in text:
        text = text.lower()
    return text or None


def _accepts(meta: dict | None, value) -> bool:
    """¿HubSpot acepta este valor del Hub en esa propiedad? Sólo mira desplegables."""
    if not meta or meta.get("type") != "enumeration" or not meta.get("options"):
        return True
    if meta.get("fieldType") == "booleancheckbox":
        return True
    known = set()
    for o in meta["options"]:
        known.add(str(o.get("value") or "").strip().lower())
        known.add(str(o.get("label") or "").strip().lower())
    parts = value if isinstance(value, (list, tuple)) else [p for p in str(value).split(";")]
    return all(str(p).strip().lower() in known for p in parts if str(p).strip())


def _columns(cur, table: str, drop=("raw_payload", "hubspot_seen")) -> str:
    cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name = %s", (table,))
    return ", ".join(r["column_name"] for r in cur.fetchall() if r["column_name"] not in drop)


def _mapped(mapping, rec: dict) -> dict:
    """El registro de HubSpot en el idioma del Hub. Lo que el mapeo no sabe traducir (un owner
    que ya no está en el Hub, una opción desconocida) queda marcado con su valor crudo: si no,
    se vería como «HubSpot vacío» y no lo es."""
    data, invalid, _ = mapping.map(rec)
    props = rec.get("properties") or {}
    for k in invalid:
        prop = next((p for p in mapping.fields.get(k, []) if props.get(p) not in (None, "")), None)
        raw = str(props.get(prop) or "")
        # Owner que el Hub no acepta (ya no es BDR activo): igual se compara por su email.
        resolver = getattr(mapping, "_owner", None)
        if resolver is None and hasattr(mapping, "_resolver") and prop:
            resolver = mapping._resolver(prop, "owner")
        email = resolver.describe(raw)[0] if resolver is not None and raw else None
        data[k] = email.lower() if email and "@" in email else f"(sin traducir) {raw}"
    return data


_URL_PREFIX = re.compile(r"^(https?://)?(www\.)?", re.I)


def _same_key(text: str | None) -> str | None:
    """Clave para decidir si dos valores son EL MISMO dato escrito distinto (2026-12-01):
    mayúsculas («Role Fit» / «Role fit», «jorge» / «Jorge») y URLs con http/https, www. o
    barra final. Sólo decide si hay diferencia; lo que se muestra y se manda es el valor real."""
    if text is None:
        return None
    t = text.strip().casefold()
    if "/" in t and "." in t and " " not in t:
        t = _URL_PREFIX.sub("", t).rstrip("/")
    return t


def _diffs(hub: dict, hs: dict, keys: list[str], defs: dict) -> list[dict]:
    out = []
    for k in keys:
        ftype = (defs.get(k) or {}).get("type")
        a, b = _norm(hub.get(k), ftype), _norm(hs.get(k), ftype)
        if _same_key(a) == _same_key(b):
            continue
        kind = "hubspot_vacio" if b is None else "hub_vacio" if a is None else "distinto"
        out.append({"campo": k, "hub": a, "hubspot": b, "tipo": kind})
    return out


# --------------------------------------------------------------------------- #
# Contactos
# --------------------------------------------------------------------------- #
def compare_contacts(cur, client, *, limit: int | None = None, log=None) -> dict:
    mapping = hs_contacts.load_mapping(cur, client)
    keys = [k for k in CONTACT_COMPARE if k in mapping.fields]
    props = sorted({p for k in keys for p in mapping.fields[k]} | {"email"})

    sql = f"SELECT {_columns(cur, 'prospect_contacts')} FROM prospect_contacts WHERE NOT is_dummy ORDER BY id"
    if limit:
        sql += f" LIMIT {int(limit)}"
    cur.execute(sql)
    rows = [store._flatten_contact(r) for r in cur.fetchall()]
    if log:
        log(f"contactos del Hub: {len(rows)}")

    cats, field_diffs, rejected = Counter(), Counter(), Counter()
    lines: list[dict] = []
    todo = []
    for r in rows:
        email = (r.get("email") or "").strip().lower()
        if is_internal(email):
            cats["interno"] += 1
            continue
        if not r.get("hubspot_contact_id") and not email:
            cats["sin_email"] += 1
            lines.append(_line(r, "sin_email"))
            continue
        todo.append((r, email))

    by_id = {str(x["id"]): x for x in client.batch_read(
        "contacts", [r["hubspot_contact_id"] for r, _ in todo if r.get("hubspot_contact_id")], props)}
    if log:
        log(f"  leídos por id en HubSpot: {len(by_id)}")
    need_email = [e for r, e in todo if e and str(r.get("hubspot_contact_id") or "") not in by_id]
    by_email = {}
    for x in client.batch_read("contacts", need_email, props, id_property="email"):
        e = ((x.get("properties") or {}).get("email") or "").strip().lower()
        if e:
            by_email[e] = x
    if log:
        log(f"  encontrados por email: {len(by_email)}")

    for r, email in todo:
        hid = str(r.get("hubspot_contact_id") or "")
        rec, cat = by_id.get(hid), None
        if rec is None:
            rec = by_email.get(email) if email else None
            if hid:
                cat = "id_roto"
            elif rec is not None:
                cat = "existe_sin_atar"
            else:
                cat = "falta"
        # Valores del Hub que HubSpot rechazaría al mandarlos.
        for k in keys:
            v = r.get(k)
            if v not in (None, "", []) and not _accepts(mapping.meta.get(mapping.fields[k][0]), v):
                rejected[f"{k} = {v}"] += 1
        if rec is None:
            cats[cat] += 1
            lines.append(_line(r, cat))
            continue
        data = _mapped(mapping, rec)
        diffs = _diffs(r, data, keys, CONTACT_FIELDS_BY_KEY)
        if cat is None:
            cat = "con_diferencias" if diffs else "al_dia"
        cats[cat] += 1
        for d in diffs:
            field_diffs[f"{d['campo']} · {d['tipo']}"] += 1
            lines.append(_line(r, cat, rec["id"], d))
        if not diffs and cat != "al_dia":
            lines.append(_line(r, cat, rec["id"]))

    return {
        "total_hub": len(rows),
        "categorias": dict(cats),
        "diferencias_por_campo": dict(field_diffs.most_common()),
        "valores_que_hubspot_rechazaria": dict(rejected.most_common(40)),
        "campos_sin_propiedad_en_hubspot": [k for k in CONTACT_COMPARE if k not in mapping.fields],
        "propiedades_usadas": {k: mapping.fields[k] for k in keys},
        "lineas": lines,
    }


def _line(r: dict, cat: str, hs_id=None, d: dict | None = None, **extra) -> dict:
    out = {"hub_id": r.get("id"), "email": r.get("email"), "nombre": r.get("name"),
           "categoria": cat, "hubspot_id": hs_id or r.get("hubspot_contact_id") or r.get("hubspot_deal_id"),
           "campo": None, "hub": None, "hubspot": None, "tipo": None}
    if d:
        out.update(d)
    out.update(extra)
    return out


# --------------------------------------------------------------------------- #
# Negocios
# --------------------------------------------------------------------------- #
def compare_deals(cur, client, *, limit: int | None = None, log=None) -> dict:
    mapping = hs_deals.load_mapping(cur, client)
    defs = mapping.defs
    keys = [k for k in DEAL_COMPARE if k in mapping.fields]
    props = sorted({p for k in keys for p in mapping.fields[k]} | {"pipeline", "dealstage", "dealname"})
    stage_index = hs_deals._stage_index(cur)  # (pipeline id, stage id) -> (pipeline_key, stage_key)
    cur.execute("SELECT DISTINCT pipeline_key FROM prospect_deal_stages WHERE hubspot_pipeline_id IS NOT NULL")
    hs_pipelines = {r["pipeline_key"] for r in cur.fetchall()}

    sql = (f"SELECT d.*, s.hubspot_pipeline_id AS _hs_pipeline, s.hubspot_stage_id AS _hs_stage "
           f"FROM prospect_deals d LEFT JOIN prospect_deal_stages s "
           f"ON s.pipeline_key = d.pipeline_key AND s.stage_key = d.stage_key "
           f"WHERE NOT d.is_dummy ORDER BY d.id")
    if limit:
        sql += f" LIMIT {int(limit)}"
    cur.execute(sql)
    rows = [flatten_deal(r) for r in cur.fetchall()]
    cur.execute("SELECT dc.deal_id, ct.id AS contact_id, ct.hubspot_contact_id FROM prospect_deal_contacts dc "
                "JOIN prospect_contacts ct ON ct.id = dc.contact_id")
    hub_contacts: dict[int, list] = {}
    for c in cur.fetchall():
        hub_contacts.setdefault(c["deal_id"], []).append(c)
    if log:
        log(f"negocios del Hub: {len(rows)}")

    ids = [r["hubspot_deal_id"] for r in rows if r.get("hubspot_deal_id")]
    by_id = {str(x["id"]): x for x in client.batch_read("deals", ids, props)}
    assoc = client.batch_associations("deals", "contacts", list(by_id)) if by_id else {}
    if log:
        log(f"  leídos en HubSpot: {len(by_id)}")

    cats, field_diffs, missing_by_stage = Counter(), Counter(), Counter()
    lines: list[dict] = []
    missing_sql_plus = 0
    for r in rows:
        if r["pipeline_key"] not in hs_pipelines:
            cats["pipeline_sin_hubspot"] += 1
            continue
        line_base = {"id": r["id"], "email": None, "name": r.get("name"), "hubspot_deal_id": r.get("hubspot_deal_id")}
        hid = str(r.get("hubspot_deal_id") or "")
        rec = by_id.get(hid)
        contacts = hub_contacts.get(r["id"], [])
        no_hs_contact = sum(1 for c in contacts if not c["hubspot_contact_id"])
        if rec is None:
            cat = "id_roto" if hid else "falta"
            cats[cat] += 1
            missing_by_stage[f"{r['pipeline_key']} / {r['stage_key']}"] += 1
            if STAGE_RANK.get(r["stage_key"], -1) >= STAGE_RANK["sql"] or r["stage_key"] == CLOSED_LOST:
                missing_sql_plus += 1
            lines.append(_line(line_base, cat, etapa=r["stage_key"],
                               contactos_sin_hubspot=no_hs_contact, contactos=len(contacts)))
            continue

        data = _mapped(mapping, rec)
        diffs = _diffs(r, data, keys, defs)
        p = rec.get("properties") or {}
        hs_stage = stage_index.get((str(p.get("pipeline") or ""), str(p.get("dealstage") or "")))
        hub_stage = f"{r['pipeline_key']}:{r['stage_key']}"
        hs_stage_txt = f"{hs_stage[0]}:{hs_stage[1]}" if hs_stage else f"(otro) {p.get('pipeline')}:{p.get('dealstage')}"
        if not r.get("_hs_stage"):
            diffs.append({"campo": "etapa", "hub": hub_stage, "hubspot": hs_stage_txt, "tipo": "etapa_sin_equivalente"})
        elif hs_stage_txt != hub_stage:
            diffs.append({"campo": "etapa", "hub": hub_stage, "hubspot": hs_stage_txt, "tipo": "distinto"})
        hub_set = {str(c["hubspot_contact_id"]) for c in contacts if c["hubspot_contact_id"]}
        hs_set = {t for t, _ in assoc.get(hid, [])}
        if hub_set - hs_set:
            diffs.append({"campo": "contactos", "hub": ", ".join(sorted(hub_set - hs_set)), "hubspot": None,
                          "tipo": "asociacion_faltante"})
        if no_hs_contact:
            diffs.append({"campo": "contactos", "hub": f"{no_hs_contact} sin id de HubSpot", "hubspot": None,
                          "tipo": "contacto_no_esta_en_hubspot"})
        cat = "con_diferencias" if diffs else "al_dia"
        cats[cat] += 1
        for d in diffs:
            field_diffs[f"{d['campo']} · {d['tipo']}"] += 1
            lines.append(_line(line_base, cat, hid, d))

    return {
        "total_hub": len(rows),
        "categorias": dict(cats),
        "faltan_y_llegaron_a_sql_o_mas": missing_sql_plus,
        "faltan_por_etapa": dict(missing_by_stage.most_common()),
        "diferencias_por_campo": dict(field_diffs.most_common()),
        "campos_sin_propiedad_en_hubspot": [k for k in DEAL_COMPARE if k not in mapping.fields],
        "propiedades_usadas": {k: mapping.fields[k] for k in keys},
        "lineas": lines,
    }


def compare(conn, client=None, *, limit: int | None = None, log=None) -> dict:
    """Los dos reportes. Abre y cierra su cursor; no escribe (rollback al final por las dudas)."""
    from psycopg2.extras import RealDictCursor
    from utils.hubspot import HubSpotClient

    client = client or HubSpotClient()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    try:
        return {
            "generado": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "contactos": compare_contacts(cur, client, limit=limit, log=log),
            "negocios": compare_deals(cur, client, limit=limit, log=log),
        }
    finally:
        conn.rollback()
        cur.close()
