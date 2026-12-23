"""Empresas duplicadas: detección y fusión (2026-12-22, pedido de Manuela).

Por qué había: Clay, el alta manual y el CSV frenan por dominio, pero HubSpot cruza por SU id:
dos empresas de HubSpot con el mismo dominio entraban como dos filas del Hub (822 dominios).

**Toda alta de empresa pasa por `Finder`** (2026-12-23, pedido de la owner): Clay, alta manual, CSV
y lo que llega de HubSpot. `door_match()` dice cuándo la que llega ya está; `same_company()`, más
estricta, cuándo dos que YA están se pueden fusionar solas.

La fusión no dispara workflows y nunca toca HubSpot: el id de la que se va queda en
`prospect_deleted_records.merged_into`, así los syncs lo traducen a la que quedó.
"""
from __future__ import annotations

import logging
import re
import time
import unicodedata
import zlib
from datetime import datetime, timedelta, timezone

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
# Nombres / páginas que usan muchas empresas distintas: no prueban nada.
_GENERIC = {"confidential", "confidentialcompany", "confidentialcareers", "stealth", "stealthstartup",
            "stealthmode", "stealthmodestartup", "stealthstartupcompany", "selfemployed", "freelance", "freelancer",
            "unknown", "none", "na", "test", "privatecompany"}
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


def is_generic(value) -> bool:
    return re.sub(r"[^a-z0-9]", "", str(value or "").lower()) in _GENERIC


def linkedin_key(c: dict) -> str | None:
    """`company/<slug>`, o None si no hay o es una página genérica («Confidential»)."""
    k = store.normalize_linkedin_company(c.get("linkedin_url"))
    return None if not k or is_generic(k.split("/", 1)[1]) else k


def _own_domain(c: dict) -> str | None:
    """El dominio, si es de ella: un linktr.ee cuenta como no tener sitio."""
    d = c.get("domain") or None
    return None if d is None or is_shared(d) else d


def _same_name(a: dict, b: dict) -> bool:
    na = norm_name(a.get("name"))
    return bool(na) and na == norm_name(b.get("name")) and not is_generic(na)


def _same_linkedin(a: dict, b: dict) -> bool:
    """Mismo LinkedIn, y coincide el nombre o a alguna le falta el sitio (decisión de la owner)."""
    k = linkedin_key(a)
    return bool(k) and k == linkedin_key(b) and (
        _same_name(a, b) or not _own_domain(a) or not _own_domain(b))


def _no_data(c: dict) -> bool:
    return not c.get("domain") and not store.normalize_linkedin_company(c.get("linkedin_url"))


def door_match(new: dict, row: dict) -> str | None:
    """¿La que llega es ésta que ya está? Devuelve por qué («site» / «linkedin» / «name») o None."""
    dom = new.get("domain")
    if dom and dom == row.get("domain") and (not is_shared(dom) or same_company(new, row)):
        return "site"
    if _same_linkedin(new, row):
        return "linkedin"
    if _no_data(new) and _no_data(row) and _same_name(new, row):
        return "name"
    return None


def same_company(a: dict, b: dict) -> bool:
    """Seguro que son la misma: mismo dominio Y (mismo LinkedIn, o el mismo nombre / uno contenido
    en el otro); o mismo LinkedIn (ver `_same_linkedin`); o el mismo nombre y ninguna tiene sitio
    ni LinkedIn. En un dominio compartido (linktr.ee) el nombre tiene que ser igual."""
    if _same_linkedin(a, b) or (_no_data(a) and _no_data(b) and _same_name(a, b)):
        return True
    dom = a.get("domain")
    if not dom or dom != b.get("domain"):
        return False
    if linkedin_key(a) and linkedin_key(a) == linkedin_key(b):
        return True
    na, nb = norm_name(a.get("name")), norm_name(b.get("name"))
    if not na or not nb or is_generic(na) or is_generic(nb):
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


_NO_DATA_SQL = f"(domain IS NULL OR domain = '') AND {store.LINKEDIN_KEY_SQL} IS NULL"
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
    `review=False` saltea esos últimos."""
    # Primero los dominios repetidos (sale del índice) y después sus filas: en una sola consulta
    # Postgres elige leer la tabla entera (~540 MB).
    cur.execute("SELECT domain FROM prospect_companies WHERE domain <> '' GROUP BY domain HAVING COUNT(*) > 1")
    doms = [r["domain"] for r in cur.fetchall()]
    cur.execute("SELECT id FROM prospect_companies WHERE domain = ANY(%s) AND NOT is_dummy", (doms,))
    ids = {r["id"] for r in cur.fetchall()}
    cur.execute(f"SELECT ARRAY_AGG(id) AS ids FROM prospect_companies WHERE NOT is_dummy "
                f"GROUP BY {store.LINKEDIN_KEY_SQL} HAVING COUNT(*) > 1 AND {store.LINKEDIN_KEY_SQL} IS NOT NULL")
    for r in cur.fetchall():
        ids.update(r["ids"])
    cur.execute(f"SELECT id FROM prospect_companies WHERE {_NO_DATA_SQL} AND NOT is_dummy")
    ids.update(r["id"] for r in cur.fetchall())
    ids = sorted(ids)
    if not ids:
        return []
    rows = _load(cur, ids)
    ids = list(rows)
    cur.execute("SELECT a_id, b_id FROM prospect_company_not_dup")
    apart = {(r["a_id"], r["b_id"]) for r in cur.fetchall()}
    by_dom: dict = {}
    by_li: dict = {}
    by_name: dict = {}
    for i, r in rows.items():
        if r["domain"]:
            by_dom.setdefault(r["domain"], []).append(i)
        li = linkedin_key(r)
        if li:
            by_li.setdefault(li, []).append(i)
        if _no_data(r):
            by_name.setdefault(norm_name(r["name"]), []).append(i)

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
    for members in list(by_li.values()) + list(by_name.values()):
        for a, b in pairs(members):
            if same_company(rows[a], rows[b]):
                safe.join(a, b)
                weak.join(a, b)
            elif linkedin_key(rows[a]):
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


_SECOND_LEVEL = {"co", "com", "org", "net", "gov", "ac", "edu"}


def linkedin_fits(url, domain) -> bool:
    """¿La página es la de la empresa del sitio? majortom.com ~ `itsmajortom`, no `6s-marketing`."""
    key = store.normalize_linkedin_company(url)
    labels = str(domain or "").split(".")
    if not key or len(labels) < 2 or is_shared(domain):
        return False
    labels = labels[:-2] if len(labels) > 2 and labels[-2] in _SECOND_LEVEL else labels[:-1]
    slug, site = (re.sub(r"[^a-z0-9]", "", x) for x in (key.split("/", 1)[1], labels[-1]))
    if slug.isdigit():
        return False
    return slug == site or (min(len(slug), len(site)) >= 4 and (site in slug or slug in site))


def best_linkedin(keep: dict, drops: list[dict]):
    """El LinkedIn de una de las que se van, si es el de la empresa y el de la que queda no
    (decisión de la owner, 2026-12-23). None = queda el que está."""
    dom = keep.get("domain") or next((d["domain"] for d in drops if d.get("domain")), None)
    if linkedin_fits(keep.get("linkedin_url"), dom):
        return None
    return next((d["linkedin_url"] for d in drops if linkedin_fits(d.get("linkedin_url"), dom)), None)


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

    li = best_linkedin(keep, drops)
    if li:
        patch["linkedin_url"] = li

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


def _merge_many(cur, jobs: list, ids: list[int], pick, actor: str | None) -> dict:
    """Una tanda sin nadie mirando: `pick(job)` toma las filas, vuelve a mirar y devuelve
    (queda, [se van]) o None si ya no corresponde. Un job roto no frena la tanda."""
    from prospecting import engine

    done, dropped, skipped, errors = [], 0, 0, []
    if jobs:
        now = engine.utcnow()
        before = engine.filter_snapshot(cur, ids, [], now)
        with engine.silenced():
            for job in jobs:
                cur.execute("SAVEPOINT co_merge")
                try:
                    todo = pick(job)
                    if todo:
                        res = _merge(cur, todo[0], todo[1], actor)
                        done.append(res)
                        dropped += len(res["dropped"])
                    else:
                        skipped += 1
                    cur.execute("RELEASE SAVEPOINT co_merge")
                except Exception as exc:  # noqa: BLE001
                    cur.execute("ROLLBACK TO SAVEPOINT co_merge")
                    logging.exception("company_merge: no se pudo fusionar %s", job)
                    errors.append({"ids": job, "error": str(exc)[:300]})
        if done:
            gone = {i for r in done for i in r["dropped"]}
            engine.absorb_new_matches(cur, before, sorted({r["kept"] for r in done} - gone), [], now)
    return {"merged": len(done), "dropped": dropped, "skipped": skipped, "errors": errors, "done": done}


def merge_auto(cur, groups: list, actor: str | None) -> dict:
    """Una tanda de la limpieza masiva: `groups` = listas de ids que la página mostró como `auto`.
    Cada grupo se vuelve a mirar con las filas tomadas: si dejó de ser `auto` (alguien la activó,
    se descartó, entró otra igual) se saltea. No recalcula la lista entera, que tarda."""
    groups = [sorted({int(i) for i in g}) for g in groups or [] if len(set(g)) > 1]

    def pick(g):
        rows = list(_lock(cur, g).values())
        if not _still_auto(cur, g, rows):
            return None
        keep = max(rows, key=_score)["id"]
        return keep, [r["id"] for r in rows if r["id"] != keep]

    res = _merge_many(cur, groups, [i for g in groups for i in g], pick, actor)
    res.pop("done")
    return res


# --------------------------------------------------------------------------- #
# Al pasar a Recycled, la repetida se fusiona sola (pedido de la owner, 2026-12-23)
# --------------------------------------------------------------------------- #
AUTO_SINCE = datetime(2026, 12, 24, 3, tzinfo=timezone.utc)  # 00:00 AR; lo anterior queda en el botón
AUTO_WINDOW = timedelta(days=7)  # cubre atrasos del cron
AUTO_ACTOR = "auto-recycled"
AUTO_LOCK_KEY = 72027


def merge_recycled(cur, *, dry: bool = False, limit: int = 100, time_budget: float = 150.0) -> dict:
    """Las que pasaron a Recycled (workflow, a mano, masiva), siguen ahí y tienen otra igual según
    `door_match` (acá alcanza el mismo sitio): se va la reciclada y queda la activa; si todas están
    en Recycled, la mejor. Dos activas nunca se fusionan entre sí."""
    if not dry:
        cur.execute("SELECT pg_try_advisory_xact_lock(%s) AS got", (AUTO_LOCK_KEY,))
        if not cur.fetchone()["got"]:
            return {"status": "busy"}
    t0 = time.time()
    since = max(AUTO_SINCE, datetime.now(timezone.utc) - AUTO_WINDOW)
    cur.execute(
        """
        SELECT id, name, domain, linkedin_url FROM prospect_companies
         WHERE prospecting_status = %s AND NOT is_dummy
           AND id IN (SELECT company_id FROM prospect_company_events
                       WHERE field = 'prospecting_status' AND new_value = %s AND merged_from IS NULL AND at >= %s)
         ORDER BY id
        """,
        (STATUS_RECYCLED, STATUS_RECYCLED, since),
    )
    cands = [dict(r) for r in cur.fetchall()]
    finder = Finder(cur, cands, lock=False)
    twins = {c["id"]: [r["id"] for r in finder.find_all(c) if r["id"] != c["id"]] for c in cands}
    twins = {k: v for k, v in twins.items() if v}
    if twins:
        cur.execute("SELECT a_id, b_id FROM prospect_company_not_dup WHERE a_id = ANY(%s) OR b_id = ANY(%s)",
                    (list(twins), list(twins)))
        apart = {frozenset((r["a_id"], r["b_id"])) for r in cur.fetchall()}
        twins = {k: [i for i in v if frozenset((k, i)) not in apart] for k, v in twins.items()}
    jobs = [[k] + v for k, v in twins.items() if v]
    out = {"status": "ok", "dry": dry, "recycled": len(cands), "with_twin": len(jobs)}

    def pick(job, load=_lock):
        if time.time() - t0 > time_budget:
            return None
        rows = load(cur, job)
        me = rows.get(job[0])
        if me is None or me["is_dummy"] or is_active(me):
            return None  # ya se fusionó, o la reactivaron
        others = [r for i, r in rows.items() if i != me["id"] and not r["is_dummy"] and door_match(me, r)]
        if not others:
            return None
        keep = max(others + [me], key=_score)
        # Si la mejor es ella es porque todas están en Recycled: se van las otras.
        return keep["id"], [r["id"] for r in others] if keep is me else [me["id"]]

    if dry:
        names = _load(cur, sorted({i for j in jobs[:limit] for i in j})) if jobs else {}
        plan, gone = [], set()
        for job in jobs[:limit]:
            todo = pick([i for i in job if i not in gone], _load) if job[0] not in gone else None
            if todo:
                gone.update(todo[1])
                plan.append({"keep": _card(names[todo[0]]), "drop": [_card(names[i]) for i in todo[1]]})
        return {**out, "plan": plan}
    batch = jobs[:limit]
    return {**out, **_merge_many(cur, batch, sorted({i for j in batch for i in j}), pick, AUTO_ACTOR),
            "left": len(jobs) - len(batch), "seconds": round(time.time() - t0, 1)}


def _still_auto(cur, ids: list[int], rows: list[dict]) -> bool:
    if len(rows) != len(ids) or any(r["is_dummy"] for r in rows) or kind_of(rows) != "auto":
        return False
    cur.execute("SELECT 1 FROM prospect_company_not_dup WHERE a_id = ANY(%s) AND b_id = ANY(%s) LIMIT 1", (ids, ids))
    if cur.fetchone():
        return False
    others = Finder(cur, rows, lock=False).rows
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


# --------------------------------------------------------------------------- #
# La puerta: ¿la que llega ya está?
# --------------------------------------------------------------------------- #
LOCK_SPACE = 72026


def lock_keys(cur, datas: list) -> None:
    """Dos llegadas simultáneas de la misma empresa se resuelven de a una: la segunda espera a que
    la primera termine y ya la encuentra. Se sueltan solos con el COMMIT / ROLLBACK. Siempre en el
    mismo orden, para que dos lotes cruzados no se tranquen."""
    keys = set()
    for d in datas:
        if d.get("domain"):
            keys.add("d:" + d["domain"])
        if linkedin_key(d):
            keys.add("l:" + linkedin_key(d))
        if _no_data(d):
            keys.add("n:" + norm_name(d.get("name")))
    nums = sorted({zlib.crc32(k.encode()) - 2 ** 31 for k in keys})
    if nums:
        cur.execute("SELECT pg_advisory_xact_lock(%s, k) FROM unnest(%s::int[]) WITH ORDINALITY AS t(k, n) ORDER BY n",
                    (LOCK_SPACE, nums))
        cur.fetchall()


class Finder:
    """Busca en el Hub las empresas que llegan (`datas`: dicts con name, website o domain, y
    linkedin_url). Una sola lectura para todo el lote:

        finder = Finder(cur, [data])
        hit, why = finder.find(data)   # (fila, «site» / «linkedin» / «name») o (None, None)

    Con varias, gana la activa y después la más vieja. `add()` suma una recién creada."""

    def __init__(self, cur, datas: list, is_dummy: bool = False, lock: bool = True):
        datas = [_keys_of(d) for d in datas]
        if lock:
            lock_keys(cur, datas)
        doms = sorted({d["domain"] for d in datas if d["domain"]})
        lis = sorted({linkedin_key(d) for d in datas} - {None})
        conds, params = [], []
        if doms:
            conds.append("domain = ANY(%s)")
            params.append(doms)
        if lis:
            conds.append(f"{store.LINKEDIN_KEY_SQL} = ANY(%s)")
            params.append(lis)
        if any(_no_data(d) for d in datas):
            conds.append(f"({_NO_DATA_SQL})")
        self.rows: list = []
        self._by: dict = {}
        self._merged: dict = {}
        cols = ("id, name, domain, linkedin_url, prospecting_status, prospecting_owner_email, "
                "hubspot_company_id, clay_record_id")
        if conds:
            cur.execute(f"SELECT {cols} FROM prospect_companies WHERE is_dummy = %s AND ({' OR '.join(conds)}) "
                        "ORDER BY id", [bool(is_dummy)] + params)
            for r in cur.fetchall():
                self.add(dict(r))
        own = [d for d in doms if not is_shared(d)]
        if own and not is_dummy:
            # El sitio de una que se fusionó en otra con distinto sitio sigue siendo de la que quedó.
            cur.execute(
                f"""
                SELECT r.snapshot->'row'->>'domain' AS old_domain, {', '.join('c.' + x for x in cols.split(', '))}
                  FROM prospect_deleted_records r JOIN prospect_companies c ON c.id = r.merged_into
                 WHERE r.object = 'company' AND r.snapshot->'row'->>'domain' = ANY(%s) ORDER BY r.id
                """,
                (own,),
            )
            for r in cur.fetchall():
                r = dict(r)
                self._merged[r.pop("old_domain")] = r

    def add(self, row: dict) -> None:
        self.rows.append(row)
        for k in self._index(row):
            self._by.setdefault(k, []).append(row)

    def merged_into(self, domain: str):
        """Id de la empresa en la que se fusionó la dueña de ese sitio, o None."""
        return (self._merged.get(domain) or {}).get("id")

    @staticmethod
    def _index(c: dict) -> list:
        out = []
        if c.get("domain"):
            out.append(("d", c["domain"]))
        if linkedin_key(c):
            out.append(("l", linkedin_key(c)))
        if _no_data(c):
            out.append(("n", norm_name(c.get("name"))))
        return out

    def _hits(self, d: dict) -> dict:
        hits: dict = {}
        for k in self._index(d):
            for r in self._by.get(k, []):
                why = door_match(d, r)
                if why and id(r) not in hits:
                    hits[id(r)] = (r, why)
        return hits

    def find_all(self, data: dict) -> list:
        """Todas las que coinciden (también ella misma, si ya está)."""
        return [r for r, _why in self._hits(_keys_of(data)).values()]

    def find(self, data: dict) -> tuple:
        d = _keys_of(data)
        hits = self._hits(d)
        if hits:
            # Primero por sitio, que es lo más firme; después la activa; después la más vieja.
            return min(hits.values(), key=lambda h: (h[1] != "site", not is_active(h[0]), h[0]["id"] or 0))
        old = self._merged.get(d["domain"])
        return (old, "site") if old else (None, None)


WHY = {"site": "el mismo sitio web", "linkedin": "el mismo LinkedIn", "name": "el mismo nombre"}


def _keys_of(d: dict) -> dict:
    dom = d.get("domain") or store.normalize_domain(d.get("website"))
    return {"name": d.get("name"), "domain": dom, "linkedin_url": d.get("linkedin_url")}


def alias_hubspot(cur, hubspot_id, name, keep: dict, source: str) -> None:
    """HubSpot tiene dos empresas para la misma: el segundo id apunta a la del Hub, sin crear otra."""
    cur.execute(
        "INSERT INTO prospect_deleted_records (object, record_id, name, hubspot_id, deleted_by, merged_into) "
        "VALUES ('company', %s, %s, %s, %s, %s)",
        (keep["id"], f"{name} (duplicada en HubSpot de {keep['name']} #{keep['id']})", str(hubspot_id), source,
         keep["id"]),
    )
