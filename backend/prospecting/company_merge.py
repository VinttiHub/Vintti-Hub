"""Empresas duplicadas: detección y fusión (2026-12-22, pedido de Manuela).

Por qué había: Clay, el alta manual y el CSV frenan por dominio, pero HubSpot cruza por SU id:
dos empresas de HubSpot con el mismo dominio entraban como dos filas del Hub (822 dominios).

`same_company()` es la única definición de «la misma empresa». La usan la lista de duplicados,
la limpieza masiva y el sync / importación de HubSpot (que ya no crea la segunda).

La fusión no dispara workflows y nunca toca HubSpot: el id de la que se va queda en
`prospect_deleted_records.merged_into`, así los syncs lo traducen a la que quedó.
"""
from __future__ import annotations

import logging
import re
import time
import unicodedata

from psycopg2.extras import Json

from prospecting import store
from prospecting.constants import BDR_FIELDS, CLAY_FIELDS, FIELDS, STATUS_RECYCLED

# Webs que comparten miles de empresas: el dominio solo no dice nada.
SHARED_DOMAINS = {
    "linktr.ee", "facebook.com", "instagram.com", "google.com", "sites.google.com", "youtube.com", "medium.com",
    "substack.com", "linkedin.com", "twitter.com", "x.com", "tiktok.com", "shopify.com", "amazon.com", "bit.ly",
    "com.com", "wixsite.com", "wix.com", "squarespace.com", "wordpress.com", "godaddysites.com", "github.com",
    "notion.site", "calendly.com", "yelp.com", "etsy.com", "apple.com", "apps.apple.com", "play.google.com",
    "beacons.ai", "carrd.co", "msha.ke", "tinyurl.com", "business.site",
}
_SUFFIXES = {"inc", "incorporated", "llc", "llp", "ltd", "limited", "co", "corp", "corporation", "company", "pc",
             "plc", "pllc", "lp", "the", "and", "group"}
MIN_CONTAINED = 5  # largo mínimo del nombre corto para que «uno contenido en el otro» valga

# Lo que trabaja el BDR es de cada fila: nunca se copia de la que se va.
_NEVER_COPY = set(BDR_FIELDS) | {"name", "lead_source", "hubspot_company_id", "prospecting_owner_anterior",
                                 "created_at"}


# --------------------------------------------------------------------------- #
# La regla
# --------------------------------------------------------------------------- #
def norm_name(name) -> str:
    """Nombre comparable: sin acentos, puntuación ni Inc / LLC / The…"""
    s = unicodedata.normalize("NFKD", str(name or "")).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"\b([a-z])\.(?=[a-z]\b)", r"\1", s)  # P.C. -> pc., L.L.C. -> llc.
    words = re.sub(r"[^a-z0-9]+", " ", s).split()
    return "".join(w for w in words if w not in _SUFFIXES) or "".join(words)


def is_shared(domain) -> bool:
    from prospecting.inbound import FREE_EMAIL_DOMAINS
    return domain in SHARED_DOMAINS or domain in FREE_EMAIL_DOMAINS


def same_company(a: dict, b: dict) -> bool:
    """Mismo dominio Y (mismo LinkedIn, o el mismo nombre / uno contenido en el otro).
    En un dominio compartido (linktr.ee) el nombre contenido no alcanza: tiene que ser igual."""
    dom = a.get("domain")
    if not dom or dom != b.get("domain"):
        return False
    la, lb = store.normalize_linkedin_company(a.get("linkedin_url")), store.normalize_linkedin_company(b.get("linkedin_url"))
    if la and la == lb:
        return True
    na, nb = norm_name(a.get("name")), norm_name(b.get("name"))
    if not na or not nb:
        return False
    if na == nb:
        return True
    short, long_ = sorted((na, nb), key=len)
    return not is_shared(dom) and len(short) >= MIN_CONTAINED and short in long_


def is_active(c: dict) -> bool:
    return c.get("prospecting_status") != STATUS_RECYCLED


def _score(c: dict) -> tuple:
    """Cuál conviene que quede: activa > más negocios > más contactos > más datos > la más vieja."""
    filled = sum(1 for k in CLAY_FIELDS if c.get(k) not in (None, ""))
    return (is_active(c), c.get("deal_count") or 0, c.get("contact_count") or 0, filled, -c["id"])


def kind_of(rows: list[dict]) -> str:
    """`auto` = la limpieza masiva la resuelve; `decide` = elige una persona.
    `auto` exige que TODAS coincidan entre sí (no sólo en cadena A~B~C)."""
    if sum(1 for r in rows if is_active(r)) > 1:
        return "decide"
    if any(not same_company(a, b) for i, a in enumerate(rows) for b in rows[i + 1:]):
        return "decide"
    return "auto"


# --------------------------------------------------------------------------- #
# La lista
# --------------------------------------------------------------------------- #
class _Union:
    def __init__(self):
        self.p: dict = {}

    def find(self, x):
        while self.p.setdefault(x, x) != x:
            self.p[x] = self.p[self.p[x]]
            x = self.p[x]
        return x

    def join(self, a, b):
        self.p[self.find(a)] = self.find(b)

    def groups(self, ids) -> list[list]:
        out: dict = {}
        for i in ids:
            out.setdefault(self.find(i), []).append(i)
        return list(out.values())


_COLS = ", ".join(["id", "domain", "prospecting_status", "prospecting_owner_email", "prospecting_start_date",
                   "week_label", "created_at", "is_dummy"] + list(CLAY_FIELDS))


def _load(cur, ids: list[int]) -> dict:
    """{id: fila con contact_count y deal_count}, por id."""
    cur.execute(f"SELECT {_COLS} FROM prospect_companies WHERE id = ANY(%s) ORDER BY id", (ids,))
    rows = {r["id"]: {**r, "contact_count": 0, "deal_count": 0} for r in cur.fetchall()}
    for table, key in (("prospect_contacts", "contact_count"), ("prospect_deals", "deal_count")):
        cur.execute(f"SELECT company_id, COUNT(*) AS n FROM {table} WHERE company_id = ANY(%s) GROUP BY company_id",
                    (ids,))
        for r in cur.fetchall():
            rows[r["company_id"]][key] = r["n"]
    return rows


def _card(c: dict) -> dict:
    return {k: c.get(k) for k in ("id", "name", "domain", "linkedin_url", "prospecting_status",
                                  "prospecting_owner_email", "prospecting_start_date", "week_label", "lead_source",
                                  "created_at", "contact_count", "deal_count")}


def duplicate_groups(cur, review: bool = True) -> list[dict]:
    """[{kind, suggested_keep, ids, owners, companies}] sin dummies ni pares descartados.

    kind: `decide` (2+ activas), `auto` (la limpieza masiva) o `review` (sólo comparten dominio o
    LinkedIn: puede ser otra empresa; en éstos va una fila por empresa ya agrupada).
    `review=False` (el contador del botón) saltea esos: el LinkedIn obliga a leer toda la tabla."""
    # Primero los dominios repetidos (sale del índice) y después sus filas: en una sola consulta
    # Postgres elige leer la tabla entera (~540 MB).
    cur.execute("SELECT domain FROM prospect_companies WHERE domain <> '' GROUP BY domain HAVING COUNT(*) > 1")
    doms = [r["domain"] for r in cur.fetchall()]
    cur.execute("SELECT id FROM prospect_companies WHERE domain = ANY(%s) AND NOT is_dummy", (doms,))
    ids = {r["id"] for r in cur.fetchall()}
    if review:
        cur.execute(
            """
            SELECT ARRAY_AGG(id) AS ids FROM prospect_companies
             WHERE NOT is_dummy AND linkedin_url IS NOT NULL
             GROUP BY lower(substring(linkedin_url from '/((?:company|school|showcase)/[^/?#]+)'))
            HAVING COUNT(*) > 1
               AND lower(substring(linkedin_url from '/((?:company|school|showcase)/[^/?#]+)')) IS NOT NULL
            """
        )
        for r in cur.fetchall():
            ids.update(r["ids"])
    ids = sorted(ids)
    if not ids:
        return []
    rows = _load(cur, ids)
    ids = list(rows)
    cur.execute("SELECT a_id, b_id FROM prospect_company_not_dup")
    apart = {(r["a_id"], r["b_id"]) for r in cur.fetchall()}
    by_dom: dict = {}
    by_li: dict = {}
    for i, r in rows.items():
        if r["domain"]:
            by_dom.setdefault(r["domain"], []).append(i)
        li = store.normalize_linkedin_company(r["linkedin_url"])
        if li:
            by_li.setdefault(li, []).append(i)

    def pairs(members):
        for n, a in enumerate(members):
            for b in members[n + 1:]:
                if (a, b) not in apart:  # los ids vienen ordenados: a < b
                    yield a, b

    safe, weak = _Union(), _Union()
    for dom, members in by_dom.items():
        shared = is_shared(dom)
        for a, b in pairs(members):
            if same_company(rows[a], rows[b]):
                safe.join(a, b)
                weak.join(a, b)
            elif not shared:
                weak.join(a, b)
    for members in by_li.values():
        for a, b in pairs(members):
            weak.join(a, b)

    out = []
    for g in safe.groups(ids):
        if len(g) > 1:
            cs = sorted((rows[i] for i in g), key=_score, reverse=True)
            out.append(_group(kind_of(cs), cs, g))
    for g in weak.groups(ids) if review else []:
        units: dict = {}
        for i in g:
            units.setdefault(safe.find(i), []).append(rows[i])
        if len(units) > 1:
            cs = sorted((max(u, key=_score) for u in units.values()), key=_score, reverse=True)
            out.append(_group("review", cs, g))
    # Primero lo que genera el problema: dos BDRs con la misma empresa.
    order = {"decide": 0, "auto": 1, "review": 2}
    out.sort(key=lambda g: (order[g["kind"]], -min(g["owners"], 2), g["companies"][0]["name"].lower()))
    return out


def _group(kind: str, cs: list[dict], ids: list[int]) -> dict:
    owners = {c["prospecting_owner_email"] for c in cs if is_active(c) and c["prospecting_owner_email"]}
    return {"kind": kind, "suggested_keep": cs[0]["id"], "ids": sorted(ids), "owners": len(owners),
            "companies": [_card(c) for c in cs]}


def summary(groups: list[dict]) -> dict:
    """Cantidades para la pantalla; `auto_drop` = empresas que se van con la limpieza masiva."""
    out = {"decide": 0, "auto": 0, "review": 0, "auto_drop": 0}
    for g in groups:
        out[g["kind"]] += 1
        if g["kind"] == "auto":
            out["auto_drop"] += len(g["companies"]) - 1
    return out


def dismiss(cur, ids: list, actor: str | None) -> int:
    """«No son duplicadas»: todos los pares del grupo."""
    ids = sorted({int(i) for i in ids or []})
    n = 0
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            cur.execute("INSERT INTO prospect_company_not_dup (a_id, b_id, dismissed_by) VALUES (%s, %s, %s) "
                        "ON CONFLICT DO NOTHING", (a, b, actor))
            n += cur.rowcount
    return n


# --------------------------------------------------------------------------- #
# La fusión
# --------------------------------------------------------------------------- #
def merge_companies(cur, keep_id: int, drop_ids: list, actor: str | None) -> dict:
    """Fusiona `drop_ids` en `keep_id` sin disparar workflows (como store.merge_contacts)."""
    from prospecting import engine

    keep_id = int(keep_id)
    drop_ids = sorted({int(i) for i in drop_ids or []} - {keep_id})
    if not drop_ids:
        raise ValueError("Elegí al menos otra empresa.")
    now = engine.utcnow()
    before = engine.filter_snapshot(cur, [keep_id] + drop_ids, [], now)
    with engine.silenced():
        res = _merge(cur, keep_id, drop_ids, actor)
    engine.absorb_new_matches(cur, before, [keep_id], [], now)
    return res


def _lock(cur, ids: list[int]) -> dict:
    # Orden fijo de locks (dos fusiones cruzadas no se trancan).
    cur.execute("SELECT id FROM prospect_companies WHERE id = ANY(%s) ORDER BY id FOR UPDATE", (sorted(ids),))
    cur.fetchall()
    return _load(cur, list(ids))


def _merge(cur, keep_id: int, drop_ids: list[int], actor: str | None) -> dict:
    locked = _lock(cur, [keep_id] + drop_ids)
    if len(locked) != len(drop_ids) + 1:
        raise LookupError("company")
    if len({bool(r["is_dummy"]) for r in locked.values()}) > 1:
        raise ValueError("Una empresa de prueba no se fusiona con una real.")
    cur.execute("SELECT * FROM prospect_companies WHERE id = ANY(%s)", ([keep_id] + drop_ids,))
    full = {r["id"]: store.flatten_company(r) for r in cur.fetchall()}
    keep = full[keep_id]
    # De la mejor a la peor: si dos tienen el dato que falta, gana la mejor.
    drops = [full[i] for i in sorted(drop_ids, key=lambda i: _score(locked[i]), reverse=True)]

    # 1. Lo que a la que queda le falta.
    patch = {}
    for f in FIELDS:
        k = f["key"]
        if k in _NEVER_COPY or not store._merge_empty(keep.get(k)):
            continue
        v = next((d.get(k) for d in drops if not store._merge_empty(d.get(k))), None)
        if v is not None:
            patch[k] = v

    # 2. Contactos (uno solo primario), negocios, bandeja e historial.
    cur.execute("SELECT 1 FROM prospect_contacts WHERE company_id = %s AND is_primary LIMIT 1", (keep_id,))
    has_primary = cur.fetchone() is not None
    contacts = 0
    for d in drops:
        cur.execute("UPDATE prospect_contacts SET company_id = %s, is_primary = (is_primary AND NOT %s), "
                    "updated_at = NOW() WHERE company_id = %s RETURNING is_primary", (keep_id, has_primary, d["id"]))
        moved = cur.fetchall()
        contacts += len(moved)
        has_primary = has_primary or any(r["is_primary"] for r in moved)
    cur.execute("UPDATE prospect_deals SET company_id = %s, updated_at = NOW() WHERE company_id = ANY(%s)",
                (keep_id, drop_ids))
    deals = cur.rowcount
    cur.execute("UPDATE prospect_inbound_contacts SET company_id = %s WHERE company_id = ANY(%s)", (keep_id, drop_ids))
    # Los cambios propios de la que se va llevan `merged_from`: se ven en la actividad, pero no son
    # cambios de la que queda (reglas de historial, «ver historial» de una propiedad, sync).
    cur.execute(
        """
        UPDATE prospect_company_events
           SET merged_from = CASE WHEN contact_id IS NULL AND deal_id IS NULL
                                  THEN COALESCE(merged_from, company_id) ELSE merged_from END,
               company_id = %s
         WHERE company_id = ANY(%s)
        """,
        (keep_id, drop_ids),
    )
    # Inscripciones: las de sus contactos siguen al contacto. Las de la EMPRESA que se va no pasan:
    # un «60 días y a Recycled» a mitad de camino reciclaría a la que queda, y una terminada
    # contaría como «ya entró una vez». Quedan en el snapshot.
    cur.execute("UPDATE prospect_wf_enrollments SET company_id = %s WHERE company_id = ANY(%s) "
                "AND contact_id IS NOT NULL", (keep_id, drop_ids))
    cur.execute("SELECT company_id, workflow_id, status, current_node, source, enrolled_by, enrolled_at, finished_at "
                "FROM prospect_wf_enrollments WHERE company_id = ANY(%s) ORDER BY id", (drop_ids,))
    enrolled: dict = {}
    for r in cur.fetchall():
        enrolled.setdefault(r["company_id"], []).append(dict(r))
    store._forget_matches(cur, "company", drop_ids)

    # 3. Registro (con copia de la fila) y borrado. Sin dominio: no bloquea a otra empresa.
    cur.execute("UPDATE prospect_deleted_records SET merged_into = %s WHERE object = 'company' "
                "AND merged_into = ANY(%s)", (keep_id, drop_ids))
    for d in drops:
        row = {k: v for k, v in d.items() if k not in (d.get("props") or {})}
        cur.execute(
            """
            INSERT INTO prospect_deleted_records
                   (object, record_id, name, hubspot_id, clay_record_id, deleted_by, merged_into, snapshot)
            VALUES ('company', %s, %s, %s, %s, %s, %s, %s)
            """,
            (d["id"], f"{d['name']} (fusionada en {keep['name']} #{keep_id})", d.get("hubspot_company_id") or None,
             d.get("clay_record_id"), actor, keep_id,
             Json({"row": row, "enrollments": enrolled.get(d["id"], [])}, dumps=_dumps)),
        )
        store.log_event(cur, keep_id, "merge", actor, None, None,
                        f"company_merged:{d['name']} (#{d['id']}, {d.get('prospecting_status') or 'sin status'})")
    cur.execute("DELETE FROM prospect_companies WHERE id = ANY(%s)", (drop_ids,))

    # 4. Ids que a la que queda le faltan (después del DELETE: clay_record_id es único).
    if not keep.get("hubspot_company_id"):
        d = next((x for x in drops if x.get("hubspot_company_id")), None)
        if d:
            # Con su foto: si no, el sync tomaría los valores de HubSpot como cambios nuevos.
            seen = d.get("hubspot_seen")
            cur.execute("UPDATE prospect_companies SET hubspot_company_id = %s, hubspot_seen = %s WHERE id = %s",
                        (d["hubspot_company_id"], Json(seen) if seen is not None else None, keep_id))
    if not keep.get("clay_record_id"):
        clay = next((x["clay_record_id"] for x in drops if x.get("clay_record_id")), None)
        if clay:
            cur.execute("UPDATE prospect_companies SET clay_record_id = %s WHERE id = %s", (clay, keep_id))
    if not keep.get("domain") and patch.get("website"):
        cur.execute("UPDATE prospect_companies SET domain = %s WHERE id = %s",
                    (store.normalize_domain(patch["website"]), keep_id))
    if patch:
        store.update_company(cur, keep_id, patch, actor, source="merge")
    store.recompute_contact_incomplete(cur, keep_id)
    return {"kept": keep_id, "dropped": drop_ids, "fields": sorted(patch), "contacts_moved": contacts,
            "deals_moved": deals}


def _dumps(o) -> str:
    import json
    return json.dumps(o, default=str, ensure_ascii=False)


def merge_auto(cur, groups: list, actor: str | None) -> dict:
    """Una tanda de la limpieza masiva: `groups` = listas de ids que la página mostró como `auto`.
    Cada grupo se vuelve a mirar con las filas tomadas: si dejó de ser `auto` (alguien la activó,
    se descartó, entró otra igual) se saltea. No recalcula la lista entera, que tarda."""
    from prospecting import engine

    groups = [sorted({int(i) for i in g}) for g in groups or [] if len(set(g)) > 1]
    ids = [i for g in groups for i in g]
    done, dropped, skipped, errors = [], 0, 0, []
    if ids:
        now = engine.utcnow()
        before = engine.filter_snapshot(cur, ids, [], now)
        with engine.silenced():
            for g in groups:
                cur.execute("SAVEPOINT co_merge")
                try:
                    rows = list(_lock(cur, g).values())
                    if _still_auto(cur, g, rows):
                        keep = max(rows, key=_score)["id"]
                        res = _merge(cur, keep, [r["id"] for r in rows if r["id"] != keep], actor)
                        done.append(keep)
                        dropped += len(res["dropped"])
                    else:
                        skipped += 1
                    cur.execute("RELEASE SAVEPOINT co_merge")
                except Exception as exc:  # noqa: BLE001 — un grupo roto no frena la tanda
                    cur.execute("ROLLBACK TO SAVEPOINT co_merge")
                    logging.exception("company_merge: no se pudo fusionar %s", g)
                    errors.append({"ids": g, "error": str(exc)[:300]})
        if done:
            engine.absorb_new_matches(cur, before, done, [], now)
    return {"merged": len(done), "dropped": dropped, "skipped": skipped, "errors": errors}


def _still_auto(cur, ids: list[int], rows: list[dict]) -> bool:
    if len(rows) != len(ids) or any(r["is_dummy"] for r in rows) or kind_of(rows) != "auto":
        return False
    cur.execute("SELECT 1 FROM prospect_company_not_dup WHERE a_id = ANY(%s) AND b_id = ANY(%s) LIMIT 1", (ids, ids))
    if cur.fetchone():
        return False
    others = by_domain(cur, [rows[0]["domain"]]).get(rows[0]["domain"], [])
    return not any(o["id"] not in ids and is_active(o) and same_company(o, r) for o in others for r in rows)


# Contador del botón: por proceso, 15 min. Se vacía al fusionar o descartar.
_COUNT: dict = {}
COUNT_TTL = 900


def count(cur) -> dict:
    if not _COUNT or time.time() - _COUNT["at"] > COUNT_TTL:
        _COUNT.update(at=time.time(), value=summary(duplicate_groups(cur, review=False)))
    return _COUNT["value"]


def forget_count() -> None:
    _COUNT.clear()


# --------------------------------------------------------------------------- #
# Lo que preguntan los syncs
# --------------------------------------------------------------------------- #
def merged_ids(cur, hubspot_ids: list) -> dict:
    """{id de HubSpot absorbido: id de la empresa que quedó}."""
    if not hubspot_ids:
        return {}
    cur.execute(
        "SELECT r.hubspot_id, r.merged_into FROM prospect_deleted_records r "
        "JOIN prospect_companies c ON c.id = r.merged_into "
        "WHERE r.object = 'company' AND r.hubspot_id = ANY(%s) ORDER BY r.id",
        ([str(x) for x in hubspot_ids],),
    )
    return {r["hubspot_id"]: r["merged_into"] for r in cur.fetchall()}


def merged_by_clay(cur, clay_record_id) -> dict | None:
    """La empresa en la que se fusionó esa fila de Clay."""
    cur.execute(
        "SELECT c.* FROM prospect_deleted_records r JOIN prospect_companies c ON c.id = r.merged_into "
        "WHERE r.object = 'company' AND r.clay_record_id = %s ORDER BY r.id DESC LIMIT 1", (str(clay_record_id),))
    return cur.fetchone()


def by_domain(cur, domains: list) -> dict:
    """{dominio: [empresas reales]} para `find_same`."""
    out: dict = {}
    if domains:
        cur.execute("SELECT id, name, domain, linkedin_url, prospecting_status FROM prospect_companies "
                    "WHERE domain = ANY(%s) AND NOT is_dummy ORDER BY id", (sorted(set(domains)),))
        for r in cur.fetchall():
            out.setdefault(r["domain"], []).append(dict(r))
    return out


def find_same(company: dict, candidates: list) -> dict | None:
    """La que ya está en el Hub y es la misma empresa (primero la activa, después la más vieja)."""
    hits = [c for c in candidates or [] if same_company(company, c)]
    return min(hits, key=lambda c: (not is_active(c), c["id"])) if hits else None


def alias_hubspot(cur, hubspot_id, name, keep: dict, source: str) -> None:
    """HubSpot tiene dos empresas para la misma: el segundo id apunta a la del Hub, sin crear otra."""
    cur.execute(
        "INSERT INTO prospect_deleted_records (object, record_id, name, hubspot_id, deleted_by, merged_into) "
        "VALUES ('company', %s, %s, %s, %s, %s)",
        (keep["id"], f"{name} (duplicada en HubSpot de {keep['name']} #{keep['id']})", str(hubspot_id), source,
         keep["id"]),
    )
