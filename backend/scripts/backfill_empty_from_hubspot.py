#!/usr/bin/env python3
"""Pasada HubSpot -> Hub que SÓLO RELLENA VACÍOS (pedido de la owner, 2026-12-01, después de
la auditoría completa de `audit_hubspot_coverage.py`). Se puede correr varias veces.

1. Campo del Hub vacío y HubSpot con un valor válido -> se copia. Nunca pisa un valor del Hub.
   No rellena:
   - un campo que una persona vació a propósito en el Hub (hay un evento que lo dejó vacío);
   - en negocios, la fecha/motivos de Closed Lost si el negocio no está en Closed Lost en el
     Hub, ni la de Closed Won si no está ganado (el Hub va adelantado en ~90 negocios);
   - Lead Source ni los campos de Prospecting de empresas (status, owner, start date, semana,
     Not ICP): los maneja el Hub.
2. Contact Owner de contactos y Prospecting Owner de empresas de gente que ya no está en el
   Hub: el sync los dejaba vacíos. Ahora quedan en «… anterior (HubSpot)» (`owner_anterior`,
   `prospecting_owner_anterior`). El owner del Hub sigue libre para asignarle a otra persona;
   como un vacío del Hub nunca borra HubSpot, HubSpot la conserva hasta que se asigne a alguien.
   Follow Up Task Owner no (la owner: «no es importante»).

NADIE SE INSCRIBE EN WORKFLOWS (pedido de la owner): escribe directo (columna o `props`) + un
evento `hubspot_backfill`, SIN `update_*` (no dispara «cambia una propiedad» ni prop_sync), y en
la misma transacción marca «ya cumplía» a lo tocado y sus vecinos en cada workflow por
condiciones. Primero calcula todo; después escribe + marca y commitea una sola vez.

    cd backend
    python scripts/backfill_empty_from_hubspot.py                      # en seco, todo
    python scripts/backfill_empty_from_hubspot.py --only deals         # contacts,deals,companies
    python scripts/backfill_empty_from_hubspot.py --out /ruta          # en seco + plan.json + CSV
    python scripts/backfill_empty_from_hubspot.py --plan /ruta/plan.json --simulate  # prueba escritura
    python scripts/backfill_empty_from_hubspot.py --plan /ruta/plan.json --apply     # escribe
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import socket
import sys
import time
from collections import Counter
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
try:
    from dotenv import load_dotenv
    load_dotenv(BACKEND / ".env")
except Exception:
    pass

import psycopg2  # noqa: E402
from psycopg2.extras import Json, RealDictCursor, execute_values  # noqa: E402

from db import get_connection  # noqa: E402
from prospecting import engine  # noqa: E402
from prospecting import hubspot_companies as hs_companies  # noqa: E402
from prospecting import hubspot_contacts as hs_contacts  # noqa: E402
from prospecting import hubspot_deals as hs_deals  # noqa: E402
from prospecting import properties  # noqa: E402
from prospecting import store  # noqa: E402
from prospecting.deals import _flatten as flatten_deal  # noqa: E402
from prospecting.rules import has_conditions  # noqa: E402
from utils.hubspot import HubSpotClient  # noqa: E402

SOURCE = "hubspot_backfill"
# Propiedades de empresa creadas el 2026-12-01 (viven en `props`): campo del Hub -> HubSpot.
COMPANY_PROPS = {"phone": "phone", "address": "address", "zip": "zip", "annual_revenue": "annualrevenue",
                 "timezone": "timezone", "origin": "origin", "tipo_de_vacantes_abiertas": "tipo_de_vacantes_abiertas"}
# Campos CREADOS el 2026-12-01: traerlos es una importación (como la de contactos, sin evento por
# campo; si no, ~600 mil eventos de historial). (tipo, campo).
NEW_FIELDS = {("company", k) for k in COMPANY_PROPS} | {("deal", k) for k in (
    "deal_type", "deal_revenue", "deal_currency", "company_size", "last_deep_dive_deal", "last_closed_win_date")} | {
    ("contact", k) for k in (
        "lifecycle_stage", "source", "inbound_mql", "blocked_from_mkt_emails", "deep_dive_call_completed",
        "scheduled_by_new_crm", "pain_point", "job_title", "ln_current_position", "industry", "city", "country",
        "time_zone", "tofu_2_1_sent", "new_tofu_5_sent", "new_tofu_6_sent", "new_tofu_7_sent")} | {
    ("contact", f"{k}_{i}_sent") for k, n in (("tofu", 6), ("mofu", 5), ("bofu", 6), ("coldtofu", 3))
    for i in range(1, n + 1)}
COMPANY_FIELDS_ONLY: set = set()  # --company-fields
# Follow Up Task Owner NO (la owner, 2026-12-01: «no es importante»).
CONTACT_LEGACY = {"owner_email": "owner_anterior"}
COMPANY_LEGACY = "prospecting_owner_anterior"
# Prospecting (status, owner, start date, semana, Not ICP) lo maneja el Hub: no se rellena desde
# HubSpot (además Start Date dispararía «Libre prospección después de 60 días»).
COMPANY_SKIP = {"lead_source", "name", "domain", "hubspot_company_id", "prospecting_status",
                "prospecting_owner_email", "prospecting_start_date", "week_label", "not_icp_reason"}
# Negocios: campos que dependen de la etapa (sólo si el negocio del Hub está en esa etapa).
DEAL_ONLY_IF_STAGE = {
    "closed_lost_date": "closed_lost", "lost_reason": "closed_lost", "lost_reason_detail": "closed_lost",
    "mql_lost_reason": "closed_lost", "closed_win_date": "closed_won",
}


def _read(client, obj, ids, props, tries=6):
    """batch_read con reintentos: HubSpot a veces tarda más de 30 s en contestar."""
    for i in range(tries):
        try:
            return client.batch_read(obj, ids, props)
        except Exception as exc:  # noqa: BLE001 — timeout / 5xx / 429
            if i == tries - 1:
                raise
            print(f"  HubSpot falló ({type(exc).__name__}); reintento {i + 1}…", flush=True)
            time.sleep(5 * (i + 1))


def _connect():
    """Conexión con keepalive: con red inestable (hotspot) un socket muerto dejaba el script
    esperando para siempre (2026-12-01). Así se entera en ~1 min y reintenta."""
    conn = get_connection()
    try:
        sk = socket.fromfd(conn.fileno(), socket.AF_INET, socket.SOCK_STREAM)
        sk.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        idle = getattr(socket, "TCP_KEEPIDLE", None) or getattr(socket, "TCP_KEEPALIVE", None)
        if idle:
            sk.setsockopt(socket.IPPROTO_TCP, idle, 20)
        if hasattr(socket, "TCP_KEEPINTVL"):
            sk.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 10)
        if hasattr(socket, "TCP_KEEPCNT"):
            sk.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 3)
    except OSError:
        pass
    return conn


def _empty(v) -> bool:
    return v is None or v == "" or v == []


def _legacy_text(email, name) -> str | None:
    email = (email or "").strip().lower() if email and "@" in str(email) else None
    name = (name or "").strip() or None
    if email and name:
        return f"{name} ({email})"
    return email or name


def _bounds(txt):
    m = re.fullmatch(r"\s*(\d+)\s*(?:-\s*(\d+)|(\+))?\s*", str(txt or "").replace(",", ""))
    if not m:
        return None
    lo = int(m.group(1))
    return lo, (float("inf") if m.group(3) else int(m.group(2)) if m.group(2) else lo)


def _range_fit(raw, options: list):
    """Rango/número de HubSpot -> la opción del Hub que lo contiene entero, o None."""
    b = _bounds(raw)
    if b is None:
        return None
    hits = [o for o in options if _bounds(o) and _bounds(o)[0] <= b[0] and b[1] <= _bounds(o)[1]]
    return hits[0] if len(hits) == 1 else None


def _cleared(cur, kind: str, ids: list[int]) -> set:
    """(id, campo) que una persona dejó vacío en el Hub: no se rellenan."""
    if not ids:
        return set()
    col = {"contact": "contact_id", "deal": "deal_id", "company": "company_id"}[kind]
    extra = " AND contact_id IS NULL AND deal_id IS NULL" if kind == "company" else ""
    cur.execute(
        f"SELECT DISTINCT {col} AS rid, field FROM prospect_company_events "
        f"WHERE {col} = ANY(%s) AND field IS NOT NULL AND NULLIF(new_value, '') IS NULL "
        f"AND NULLIF(old_value, '') IS NOT NULL AND source <> %s{extra}",
        (ids, SOURCE),
    )
    return {(r["rid"], r["field"]) for r in cur.fetchall()}


def _related(cur, writes: list[tuple]) -> dict:
    """Registros cuyo «cumple / no cumple» puede cambiar con el relleno: los tocados y sus
    vecinos (un workflow de contacto mira `company.*` y `deal.*`)."""
    ids = {"contact": set(), "deal": set(), "company": set()}
    for _t, rid, company_id, _c, _p, kind in writes:
        ids[kind].add(rid)
        if company_id:
            ids["company"].add(company_id)
    if ids["deal"]:
        cur.execute("SELECT contact_id FROM prospect_deal_contacts WHERE deal_id = ANY(%s)", (sorted(ids["deal"]),))
        ids["contact"] |= {r["contact_id"] for r in cur.fetchall()}
    if ids["company"]:
        cur.execute("SELECT id FROM prospect_contacts WHERE company_id = ANY(%s)", (sorted(ids["company"]),))
        ids["contact"] |= {r["id"] for r in cur.fetchall()}
        cur.execute("SELECT id FROM prospect_deals WHERE company_id = ANY(%s)", (sorted(ids["company"]),))
        ids["deal"] |= {r["id"] for r in cur.fetchall()}
    return ids


def _filter_wfs(cur) -> list[dict]:
    return [wf for wf in engine.enabled_workflows(cur)
            if wf["trigger"].get("type") == "filter" and has_conditions(wf["trigger"].get("conditions"))]


def _matches(cur, wfs: list[dict], rel: dict, now) -> dict:
    """{workflow_id: ids relacionados que cumplen sus condiciones AHORA}."""
    out = {}
    for wf in wfs:
        mine = rel.get(engine.obj_of(wf)) or set()
        if mine:
            out[wf["id"]] = {h for h in engine.matching_ids(cur, wf["trigger"]["conditions"], now, False, None,
                                                            engine.obj_of(wf)) if h in mine}
    return out


def _shield(cur, wfs: list[dict], before: dict, after: dict, now, stats: Counter) -> None:
    """NADIE SE INSCRIBE por el relleno (pedido de la owner): un workflow por condiciones
    inscribe sólo al que pasa de «no cumplía» a «cumple» (engine._sync_filter). Se marca «ya
    cumplía» SÓLO a quien empezó a cumplir por el relleno (cumple después y no antes, en la misma
    transacción): lo que ya cumplía por otra razón (p. ej. pasaron los 60 días) sigue su curso
    normal con el cron. Va en la MISMA transacción que las escrituras."""
    names = {wf["id"]: wf["name"] for wf in wfs}
    for wid, ids in after.items():
        new = sorted(ids - before.get(wid, set()))
        if new:
            execute_values(
                cur,
                "INSERT INTO prospect_wf_match (workflow_id, record_id, matching, changed_at) VALUES %s "
                "ON CONFLICT (workflow_id, record_id) DO UPDATE SET matching = TRUE, changed_at = EXCLUDED.changed_at",
                [(wid, h, True, now) for h in new],
                page_size=1000,
            )
            stats[f"workflow #{wid} ({names[wid][:45]}): empezarían a cumplir por el relleno, marcados"] += len(new)


def _dumps(v) -> str:
    return json.dumps(v, default=str)


def _write_all(cur, writes: list[tuple], stats: Counter) -> None:
    """Escribe TODO en bloque (una tabla temporal + un UPDATE por campo): fila por fila eran
    ~10 mil idas y vueltas y, con la red inestable, la transacción quedaba colgada con miles de
    filas bloqueadas (2026-12-01). El UPDATE vuelve a exigir que el campo siga vacío: si alguien
    lo completó entre el cálculo y la escritura, gana el Hub. Evento sólo de lo escrito."""
    rows = []
    for table, rid, cid, cols, props, kind in writes:
        for storage, d in (("col", cols), ("props", props)):
            for k, v in d.items():
                rows.append((kind, table, rid, cid, k, storage, _dumps(v), store._fmt(v), (kind, k) in NEW_FIELDS))
    if not rows:
        return
    cur.execute("CREATE TEMP TABLE _bf (kind TEXT, tbl TEXT, rid INT, cid INT, field TEXT, storage TEXT, "
                "val JSONB, ev TEXT, noev BOOLEAN) ON COMMIT DROP")
    cur.execute("CREATE TEMP TABLE _bf_done (tbl TEXT, rid INT, field TEXT) ON COMMIT DROP")
    execute_values(cur, "INSERT INTO _bf VALUES %s", rows, page_size=2000)
    cur.execute("CREATE INDEX ON _bf (tbl, storage, field)")
    cur.execute("CREATE INDEX ON _bf (tbl, rid)")
    # Columnas: un UPDATE por campo.
    cur.execute("SELECT DISTINCT tbl, field FROM _bf WHERE storage = 'col' ORDER BY tbl, field")
    for g in cur.fetchall():
        tbl, field = g["tbl"], g["field"]
        cur.execute("SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute "
                    "WHERE attrelid = %s::regclass AND attname = %s AND NOT attisdropped", (tbl, field))
        ty = cur.fetchone()["t"]
        cur.execute(
            f"WITH u AS (UPDATE {tbl} t SET {field} = (b.val #>> '{{}}')::{ty} FROM _bf b "
            f"WHERE b.tbl = %s AND b.field = %s AND b.storage = 'col' AND t.id = b.rid "
            f"AND NULLIF(t.{field}::text, '') IS NULL RETURNING t.id) INSERT INTO _bf_done SELECT %s, id, %s FROM u",
            (tbl, field, tbl, field),
        )
    # props: UNA escritura por registro con todos sus campos (sólo los que siguen vacíos).
    cur.execute("SELECT DISTINCT tbl FROM _bf WHERE storage = 'props'")
    for tbl in [r["tbl"] for r in cur.fetchall()]:
        cur.execute(
            f"""
            WITH x AS (
                SELECT b.rid, jsonb_object_agg(b.field, b.val) AS patch, array_agg(b.field) AS fields
                  FROM _bf b JOIN {tbl} t ON t.id = b.rid
                 WHERE b.tbl = %s AND b.storage = 'props'
                   AND (t.props -> b.field IS NULL OR t.props ->> b.field = ''
                        OR t.props -> b.field IN ('[]'::jsonb, 'null'::jsonb))
                 GROUP BY b.rid),
            u AS (UPDATE {tbl} t SET props = COALESCE(t.props, '{{}}'::jsonb) || x.patch FROM x
                   WHERE t.id = x.rid RETURNING t.id, x.fields)
            INSERT INTO _bf_done SELECT %s, id, unnest(fields) FROM u
            """,
            (tbl, tbl),
        )
    cur.execute("SELECT tbl, field, COUNT(*) AS n FROM _bf_done GROUP BY tbl, field")
    for r in cur.fetchall():
        stats[f"escritos: {r['tbl']}.{r['field']}"] += r["n"]
    cur.execute(
        """
        INSERT INTO prospect_company_events (company_id, actor, source, field, old_value, new_value, contact_id, deal_id)
        SELECT CASE WHEN b.kind = 'company' THEN b.rid ELSE b.cid END, NULL, %s, b.field, NULL, b.ev,
               CASE WHEN b.kind = 'contact' THEN b.rid END, CASE WHEN b.kind = 'deal' THEN b.rid END
          FROM _bf b JOIN _bf_done d ON d.tbl = b.tbl AND d.rid = b.rid AND d.field = b.field
         WHERE NOT b.noev
        """,
        (SOURCE,),
    )
    stats["eventos hubspot_backfill"] += cur.rowcount


class Run:
    def __init__(self, conn, apply: bool):
        self.conn, self.apply = conn, apply
        self.cur = conn.cursor(cursor_factory=RealDictCursor)
        self.lines: list[dict] = []
        self.writes: list[tuple] = []  # (tabla, id, company_id, columnas, props, tipo)

    def reconnect(self):
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass
        self.conn = _connect()
        self.cur = self.conn.cursor(cursor_factory=RealDictCursor)

    def note(self, obj, rid, name, field, value, tipo):
        self.lines.append({"objeto": obj, "hub_id": rid, "nombre": name, "campo": field,
                           "valor": value if not isinstance(value, list) else "; ".join(map(str, value)),
                           "tipo": tipo})



# --------------------------------------------------------------------------- #
def contacts(run: Run, client: HubSpotClient) -> Counter:
    cur, stats = run.cur, Counter()
    from prospecting.contact_fields import CONTACT_COLUMNS, CONTACT_FIELDS_BY_KEY

    mapping = hs_contacts.load_mapping(cur, client)
    cols = ["id", "company_id", "hubspot_contact_id", "props", "first_name", "last_name"] + \
        [c for c in CONTACT_COLUMNS if c not in ("first_name", "last_name")]
    cur.execute(f"SELECT {', '.join(dict.fromkeys(cols))} FROM prospect_contacts "
                "WHERE NOT is_dummy AND NULLIF(hubspot_contact_id, '') IS NOT NULL")
    rows = cur.fetchall()
    cleared = _cleared(cur, "contact", [r["id"] for r in rows])
    run.conn.rollback()
    recs = {str(x["id"]): x for x in _read(client, "contacts", [r["hubspot_contact_id"] for r in rows],
                                                        mapping.properties())}
    touched = []
    for r in rows:
        rec = recs.get(str(r["hubspot_contact_id"]))
        if rec is None:
            stats["id que ya no existe en HubSpot"] += 1
            continue
        before = store._flatten_contact(r)
        data, invalid, _ = mapping.map(rec)
        p = rec.get("properties") or {}
        if "company_size" in invalid:
            # HubSpot tiene rangos propios («2-10», «21-50», «60»): entra sólo si cae ENTERO
            # dentro de un rango del Hub. «No data», «Small» o «5000-10000» no se adivinan.
            fit = _range_fit(p.get("company_size"), CONTACT_FIELDS_BY_KEY["company_size"].get("options") or [])
            if fit:
                data["company_size"] = fit
                invalid = invalid - {"company_size"}
        col_patch, prop_patch = {}, {}
        for k, v in data.items():
            if k in invalid or _empty(v) or k == "email" or not _empty(before.get(k)):
                continue
            if (r["id"], k) in cleared:
                stats[f"{k}: vaciado a mano en el Hub (se respeta)"] += 1
                continue
            (col_patch if CONTACT_FIELDS_BY_KEY[k]["storage"] == "col" else prop_patch)[k] = v
            stats[f"{k}: rellenado"] += 1
            run.note("contacto", r["id"], before.get("name"), k, v, "relleno")
        for k, legacy in CONTACT_LEGACY.items():
            if k not in invalid:
                continue
            prop = next((x for x in mapping.fields.get(k, []) if p.get(x) not in (None, "")), None)
            if prop is None:
                continue
            resolver = mapping._resolver(prop, CONTACT_FIELDS_BY_KEY[k]["type"])
            txt = _legacy_text(*resolver.describe(store._clean_text(p[prop]) or ""))
            if txt and before.get(legacy) != txt:
                prop_patch[legacy] = txt
                stats[f"{legacy}: guardado"] += 1
                run.note("contacto", r["id"], before.get("name"), legacy, txt, "owner anterior")
        for k in invalid - set(CONTACT_LEGACY):
            if _empty(before.get(k)):
                stats[f"{k}: valor de HubSpot que el Hub no acepta (no se copia)"] += 1
        if col_patch or prop_patch:
            touched.append(r["id"])
            run.writes.append(("prospect_contacts", r["id"], r["company_id"], col_patch, prop_patch, "contact"))
    stats["contactos tocados"] = len(touched)
    return stats


# --------------------------------------------------------------------------- #
def deals(run: Run, client: HubSpotClient) -> Counter:
    cur, stats = run.cur, Counter()
    from prospecting.deal_fields import DEAL_COLUMNS

    mapping = hs_deals.load_mapping(cur, client)
    cur.execute("SELECT * FROM prospect_deals WHERE NOT is_dummy AND NULLIF(hubspot_deal_id, '') IS NOT NULL")
    rows = [flatten_deal(r) for r in cur.fetchall()]
    cleared = _cleared(cur, "deal", [r["id"] for r in rows])
    run.conn.rollback()
    props = sorted({x for pl in mapping.fields.values() for x in pl})
    recs = {str(x["id"]): x for x in _read(client, "deals", [r["hubspot_deal_id"] for r in rows], props)}
    touched = []
    for r in rows:
        rec = recs.get(str(r["hubspot_deal_id"]))
        if rec is None:
            stats["id que ya no existe en HubSpot"] += 1
            continue
        data, invalid, _ = mapping.map(rec)
        col_patch, prop_patch = {}, {}
        for k, v in data.items():
            if k in invalid or _empty(v) or not _empty(r.get(k)):
                continue
            need = DEAL_ONLY_IF_STAGE.get(k)
            if need and r.get("stage_key") != need:
                stats[f"{k}: el negocio no está en {need} en el Hub (no se copia)"] += 1
                continue
            if (r["id"], k) in cleared:
                stats[f"{k}: vaciado a mano en el Hub (se respeta)"] += 1
                continue
            (col_patch if k in DEAL_COLUMNS else prop_patch)[k] = v
            stats[f"{k}: rellenado"] += 1
            run.note("negocio", r["id"], r.get("name"), k, v, "relleno")
        for k in invalid:
            if _empty(r.get(k)):
                stats[f"{k}: valor de HubSpot que el Hub no acepta (no se copia)"] += 1
        if col_patch or prop_patch:
            touched.append(r["id"])
            run.writes.append(("prospect_deals", r["id"], r.get("company_id"), col_patch, prop_patch, "deal"))
    stats["negocios tocados"] = len(touched)
    return stats


# --------------------------------------------------------------------------- #
def companies(run: Run, client: HubSpotClient, log) -> Counter:
    cur, stats = run.cur, Counter()
    mapping, owner_prop, metas = hs_companies.resolve_mapping(client)
    owner = hs_companies.OwnerResolver(owner_prop, client.list_owners(), store.list_bdrs(cur))
    fields = [c for c in hs_companies.sync_fields(mapping) if c not in COMPANY_SKIP]
    if COMPANY_FIELDS_ONLY:
        fields = [c for c in fields if c in COMPANY_FIELDS_ONLY]
    owner_or = "" if COMPANY_FIELDS_ONLY else " OR NULLIF(prospecting_owner_email, '') IS NULL"
    cprops = {k: v for k, v in COMPANY_PROPS.items() if not COMPANY_FIELDS_ONLY or k in COMPANY_FIELDS_ONLY}
    if cprops:
        owner_or += "".join(f" OR NULLIF(props->>'{k}', '') IS NULL" for k in cprops)
    empty_any = " OR ".join(f"NULLIF({c}::text, '') IS NULL" for c in fields)
    # Sólo QUÉ campo está vacío, no el texto: bajar descripciones/keywords de ~165 k empresas
    # tardaba más de 25 minutos (2026-12-01).
    flags = ", ".join([f"(NULLIF({c}::text, '') IS NULL) AS \"e_{c}\"" for c in fields]
                      + [f"(NULLIF(props->>'{k}', '') IS NULL) AS \"e_{k}\"" for k in cprops])
    cur.execute(
        f"SELECT id, name, hubspot_company_id, props->>'{COMPANY_LEGACY}' AS legacy, {flags} "
        f"FROM prospect_companies "
        f"WHERE NOT is_dummy AND NULLIF(hubspot_company_id, '') IS NOT NULL "
        f"AND ({empty_any}{owner_or})"
    )
    rows = []
    for r in cur.fetchall():
        d = {"id": r["id"], "name": r["name"], "hubspot_company_id": r["hubspot_company_id"],
             COMPANY_LEGACY: r["legacy"]}
        d.update({c: (None if r[f"e_{c}"] else "(tiene valor)") for c in list(fields) + list(cprops)})
        rows.append(d)
    cleared = _cleared(cur, "company", [r["id"] for r in rows])
    run.conn.rollback()
    log(f"empresas con algún vacío: {len(rows)}")
    props = sorted({x for c in fields for x in mapping.get(c, [])} | {owner_prop["name"]} | set(cprops.values()))
    meta = {m["name"]: m for m in metas}
    from prospecting.constants import FIELDS_BY_KEY
    touched = []
    for i in range(0, len(rows), 1000):
        chunk = rows[i:i + 1000]
        recs = {str(x["id"]): x for x in _read(client, "companies", [r["hubspot_company_id"] for r in chunk], props)}
        for r in chunk:
            rec = recs.get(str(r["hubspot_company_id"]))
            if rec is None:
                stats["id que ya no existe en HubSpot"] += 1
                continue
            before = r
            data, _ = hs_companies.map_company(rec, mapping, owner)
            invalid = data.get("_invalid") or set()
            col_patch, prop_patch = {}, {}
            for k in fields:
                v = data.get(k)
                if k in invalid or _empty(v) or not _empty(before.get(k)):
                    continue
                if (r["id"], k) in cleared:
                    stats[f"{k}: vaciado a mano en el Hub (se respeta)"] += 1
                    continue
                col_patch[k] = v
                stats[f"{k}: rellenado"] += 1
                run.note("empresa", r["id"], r.get("name"), k, v, "relleno")
            hp = rec.get("properties") or {}
            for k, hs_name in cprops.items():
                raw = hp.get(hs_name)
                if raw in (None, "") or not _empty(before.get(k)):
                    continue
                opts = {str(o.get("value")): o.get("label") for o in (meta.get(hs_name) or {}).get("options") or []}
                try:
                    v = store.clean_contact_value(FIELDS_BY_KEY[k], opts.get(str(raw), raw))
                except ValueError:
                    stats[f"{k}: valor de HubSpot que el Hub no acepta (no se copia)"] += 1
                    continue
                if _empty(v):
                    continue
                prop_patch[k] = v
                stats[f"{k}: rellenado"] += 1
                run.note("empresa", r["id"], r.get("name"), k, v, "relleno")
            for k in invalid & set(fields):
                if _empty(before.get(k)):
                    stats[f"{k}: valor de HubSpot que el Hub no acepta (no se copia)"] += 1
            if "prospecting_owner_email" in invalid and not COMPANY_FIELDS_ONLY:
                raw = store._clean_text((rec.get("properties") or {}).get(owner_prop["name"])) or ""
                txt = _legacy_text(*owner.describe(raw)) if raw else None
                if txt and before.get(COMPANY_LEGACY) != txt:
                    prop_patch[COMPANY_LEGACY] = txt
                    stats[f"{COMPANY_LEGACY}: guardado"] += 1
                    run.note("empresa", r["id"], r.get("name"), COMPANY_LEGACY, txt, "owner anterior")
            if col_patch or prop_patch:
                touched.append(r["id"])
                run.writes.append(("prospect_companies", r["id"], r["id"], col_patch, prop_patch, "company"))
        log(f"  {min(i + 1000, len(rows))}/{len(rows)} empresas revisadas")
    stats["empresas tocadas"] = len(touched)
    return stats


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--only", default="contacts,deals,companies")
    ap.add_argument("--out", help="carpeta para backfill_cambios.csv y plan.json")
    ap.add_argument("--plan", help="plan.json de una corrida anterior: no relee HubSpot")
    ap.add_argument("--simulate", action="store_true", help="en seco: escribe, blinda y deshace")
    ap.add_argument("--company-fields", help="sólo estos campos de empresa (p. ej. size); sin owners anteriores")
    args = ap.parse_args()
    if args.company_fields:
        COMPANY_FIELDS_ONLY.update(x.strip() for x in args.company_fields.split(",") if x.strip())
    only = {x.strip() for x in args.only.split(",") if x.strip()}
    t0 = time.time()

    def log(msg):
        print(f"[{time.time() - t0:6.0f}s] {msg}", flush=True)

    client = HubSpotClient()
    conn = _connect()
    try:
        run = Run(conn, args.apply)
        # Sin properties.ensure_schema(): su ALTER TABLE espera un lock exclusivo de
        # prospect_companies y frena al Hub mientras tanto (2026-12-01: 13 min). La columna existe.
        properties.refresh(run.cur, force=True)  # los campos «anterior» tienen que estar en el catálogo
        conn.commit()
        result = {}
        if args.plan:
            plan = json.loads(Path(args.plan).read_text())
            run.writes = [tuple(w) for w in plan["writes"]]
            run.lines = plan["lines"]
            log(f"plan leído: {len(run.writes)} registros ({args.plan})")
        else:
            out = Path(args.out) if args.out else None
            if out:
                out.mkdir(parents=True, exist_ok=True)
            for key, label, fn in (("contacts", "contactos", lambda: contacts(run, client)),
                                   ("deals", "negocios", lambda: deals(run, client)),
                                   ("companies", "empresas", lambda: companies(run, client, log))):
                if key not in only:
                    continue
                part = out / f"plan_{key}.json" if out else None
                if part and part.exists():
                    # Ya calculado en una corrida anterior que se cortó después: no se repite.
                    saved = json.loads(part.read_text())
                    run.writes += [tuple(w) for w in saved["writes"]]
                    run.lines += saved["lines"]
                    result[label] = Counter(saved["stats"])
                    log(f"{label}: retomado de {part}")
                    continue
                for attempt in range(4):
                    n_w, n_l = len(run.writes), len(run.lines)
                    try:
                        log(f"{label}…")
                        result[label] = fn()
                        break
                    except (psycopg2.OperationalError, psycopg2.InterfaceError) as exc:
                        del run.writes[n_w:], run.lines[n_l:]
                        if attempt == 3:
                            raise
                        log(f"  se cortó la base ({str(exc).strip()[:80]}); reconecto y repito {label}")
                        time.sleep(10)
                        run.reconnect()
                        properties.refresh(run.cur, force=True)
                        run.conn.commit()
                if part:
                    part.write_text(_dumps({"writes": run.writes[n_w:], "lines": run.lines[n_l:],
                                            "stats": dict(result[label])}))
            conn = run.conn
            conn.rollback()
            if args.out:
                Path(args.out).mkdir(parents=True, exist_ok=True)
                (Path(args.out) / "plan.json").write_text(_dumps({"writes": run.writes, "lines": run.lines}))
                log(f"plan guardado: {Path(args.out) / 'plan.json'} (aplicarlo con --plan … --apply)")
        if run.writes and (args.apply or args.simulate):
            # Escrituras + blindaje en UNA transacción, en bloque. Con --simulate (en seco) se hace
            # igual y se deshace: muestra cuántos quedarían marcados «ya cumplía».
            log(f"escribiendo {len(run.writes)} registros…")
            run.cur.execute("SET LOCAL lock_timeout = '10s'")
            run.cur.execute("SET LOCAL idle_in_transaction_session_timeout = '60s'")
            now = engine.utcnow()
            wfs = _filter_wfs(run.cur)
            rel = _related(run.cur, run.writes)
            before = _matches(run.cur, wfs, rel, now)
            result["escritura"] = Counter()
            _write_all(run.cur, run.writes, result["escritura"])
            log("marcando «ya cumplía» en los workflows…")
            result["workflows (nadie se inscribe)"] = Counter()
            _shield(run.cur, wfs, before, _matches(run.cur, wfs, rel, now), now,
                    result["workflows (nadie se inscribe)"])
            if args.apply:
                conn.commit()
            else:
                conn.rollback()
            log("listo")
        print("\n" + ("ESCRITO" if args.apply else "EN SECO (no se escribió nada)"))
        for obj, st in result.items():
            print(f"\n== {obj}")
            for k, v in sorted(st.items(), key=lambda x: -x[1]):
                print(f"  {v:>6}  {k}")
        if args.out:
            out = Path(args.out)
            out.mkdir(parents=True, exist_ok=True)
            with open(out / "backfill_cambios.csv", "w", newline="") as fh:
                w = csv.DictWriter(fh, fieldnames=["objeto", "hub_id", "nombre", "campo", "valor", "tipo"])
                w.writeheader()
                w.writerows(run.lines)
            print(f"\ndetalle: {out / 'backfill_cambios.csv'} ({len(run.lines)} filas)")
    finally:
        run.conn.close()


if __name__ == "__main__":
    main()
