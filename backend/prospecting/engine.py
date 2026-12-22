"""Motor de workflows con estado — cada registro avanza paso a paso, como en HubSpot.

Un workflow corre sobre empresas o contactos (`wf["object"]`, ver objects.py) y es
disparador + grafo de pasos (ver rules.py). Cada registro que entra tiene una fila
en `prospect_wf_enrollments` (company_id siempre; contact_id si es de contactos)
que dice en qué paso está y cuándo sigue (`wake_at`).

`tick()` es la única puerta de entrada al procesamiento:
  1. inscribe — filtro (sólo en la transición no cumple -> cumple, con la memoria
     de `prospect_wf_match`), horario;
  2. cierra las inscripciones que cumplen la meta o la desinscripción;
  3. avanza las que ya les toca, nodo por nodo, hasta una espera o el final.

Lo llaman: el PATCH de una empresa o de un contacto y el webhook de Clay
(acotado a esa empresa, "al instante"), el cron, y "Avanzar el reloj" del Test
panel (hora simulada). Los disparadores por evento entran por `emit_event()`.

"Acotado a una empresa" vale para los dos objetos: los workflows de empresa miran
esa empresa y los de contacto, sus contactos. Así un cambio en la empresa
re-evalúa las condiciones `company.*` de sus contactos y viceversa.

Freno de la fase de prueba: con AUTOMATION_REAL_DATA = False, todo lo
automático (`automatic=True`) sólo toca dummies. Y aparte, SIEMPRE: un efecto
hacia afuera (mail, Slack, To-Do, webhook) sobre un registro dummy va a un
destino de prueba con [TEST] — una dummy nunca le escribe a una persona real.
"""
from __future__ import annotations

import contextvars
import html
import logging
import random
import re
from contextlib import contextmanager
from datetime import date, datetime, time, timedelta, timezone
try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python 3.8 fallback (App Runner)
    from backports.zoneinfo import ZoneInfo

import requests

from prospecting import store
from prospecting.constants import (
    ACTIONS,
    AI_MAX_ANSWER,
    AI_MODEL,
    AUTOMATION_REAL_DATA,
    DELAYS,
    MAX_STEPS_PER_RUN,
    TEST_EMAIL,
    TEAM_TOKEN_PREFIX,
    TEST_SLACK_CHANNEL,
    TIMEZONE,
    WEEKDAYS,
)
from prospecting.objects import OBJECTS, resolve
from prospecting.rules import (
    compile_conditions,
    has_conditions,
    matches,
    number_nodes,
    parse_date,
    parse_datetime,
    parse_int,
    parse_number,
    sheet_id_of,
    uses_cross,
    uses_history,
)

TZ = ZoneInfo(TIMEZONE)
PAGE_URL = "https://vinttihub.vintti.com/prospecting.html"
OPEN_STATUSES = ("active", "waiting")


# --------------------------------------------------------------------------- #
# Silencio: operaciones que no disparan workflows (fusionar contactos)
# --------------------------------------------------------------------------- #
_SILENT = contextvars.ContextVar("prospect_wf_silent", default=False)


@contextmanager
def silenced():
    """Mientras dura, `emit_event()` y `tick()` no hacen nada: ni disparadores por evento ni
    inscripciones/avances. Cubre todo lo que se llame adentro (update_contact → prop_sync,
    set_contact_company → negocios). Para que el cron tampoco inscriba después, usar además
    `filter_snapshot()` antes y `absorb_new_matches()` al final."""
    tok = _SILENT.set(True)
    try:
        yield
    finally:
        _SILENT.reset(tok)


def filter_snapshot(cur, company_ids, contact_ids, now: datetime | None = None) -> dict:
    """{workflow_id: {ids que cumplen hoy}} de los workflows «por filtro», acotado a esas
    empresas (y sus contactos) y esos contactos. Todos los registros, dummies incluidas."""
    now = now or utcnow()
    company_ids = sorted({int(c) for c in company_ids or [] if c is not None}) or None
    contact_ids = sorted({int(c) for c in contact_ids or [] if c is not None}) or None
    if company_ids is None and contact_ids is None:
        return {}
    out = {}
    for wf in enabled_workflows(cur):
        if wf["trigger"].get("type") != "filter":
            continue
        out[wf["id"]] = set(matching_ids(cur, wf["trigger"].get("conditions"), now, False, company_ids,
                                         obj_of(wf), contact_ids))
        if per_deal(wf):
            out[("deals", wf["id"])] = deal_pairs(cur, wf, now, out[wf["id"]])
        if rebook(wf):
            out[("meetings", wf["id"])] = set(meetings_of(cur, out[wf["id"]]).items())
    return out


def absorb_new_matches(cur, before: dict, company_ids, contact_ids, now: datetime | None = None) -> int:
    """Los que pasaron a cumplir entre `before` y ahora quedan como «ya cumplía» sin inscribirse:
    el cron no los toma como transición no cumple → cumple. Lo que ya cumplía antes (y quizá
    esperaba al cron) no se toca: eso no lo causó la operación silenciada."""
    now = now or utcnow()
    after = filter_snapshot(cur, company_ids, contact_ids, now)
    n = 0
    for wf_id, ids in after.items():
        new = sorted(ids - before.get(wf_id, set()))
        if isinstance(wf_id, tuple):
            if wf_id[0] == "deals":  # pares (contacto, negocio) de un `per_deal`
                _record_pairs(cur, wf_id[1], new, now)
            else:  # pares (contacto, reunión) de un `rebook`
                _record_meetings(cur, wf_id[1], dict(new))
        elif new:
            snapshot_matches(cur, {"id": wf_id}, now, new)
            n += len(new)
    return n


# --------------------------------------------------------------------------- #
# Escrituras en lote
# --------------------------------------------------------------------------- #
class BatchCursor:
    """Cursor que junta las escrituras sin respuesta y las manda pegadas a la próxima
    consulta que sí necesita respuesta, en el mismo orden y en un solo viaje.

    Por qué: el motor hace ~17 consultas por registro y la mitad son INSERT/UPDATE que
    no devuelven nada (registrar el paso, el historial, cerrar la inscripción). Con la
    base lejos (backend local → RDS, ~70 ms por viaje) 25 empresas tardaban 34 s; cada
    escritura esperaba su ida y vuelta para nada. Postgres ejecuta exactamente las mismas
    sentencias en el mismo orden: sólo cambia cuántas veces se cruza la red.

    Se difiere: INSERT / UPDATE / DELETE sin RETURNING, y SAVEPOINT. Todo lo demás
    (SELECT, RETURNING, RELEASE / ROLLBACK TO SAVEPOINT) se manda en el momento, con lo
    pendiente adelante. RELEASE manda todo: así un error de un registro salta en SU
    savepoint y no en el del siguiente. `rowcount` y cualquier otro atributo vacían antes.
    `cache` vive lo que el cursor (p. ej. la lista de workflows activos de una corrida)."""

    def __init__(self, cur):
        self._cur = cur
        self._buf: list[bytes] = []
        self.cache: dict = {}

    @staticmethod
    def _deferrable(sql) -> bool:
        if not isinstance(sql, str):
            return False
        s = sql.lstrip().upper()
        if s.startswith("SAVEPOINT"):
            return True
        return s.startswith(("INSERT", "UPDATE", "DELETE")) and "RETURNING" not in s

    def execute(self, sql, params=None):
        q = self._cur.mogrify(sql, params)
        if self._deferrable(sql):
            self._buf.append(q)
            return None
        buf, self._buf = self._buf, []
        # Ya interpolado: sin params, así un % de lo pendiente no se reinterpreta.
        return self._cur.execute(b";\n".join(buf + [q]))

    def flush(self) -> None:
        if self._buf:
            buf, self._buf = self._buf, []
            self._cur.execute(b";\n".join(buf))

    @property
    def rowcount(self):
        self.flush()
        return self._cur.rowcount

    # Leer el resultado NO vacía lo pendiente: si entre el SELECT y el fetch quedó una
    # escritura diferida, mandarla acá pisaría el resultado que se está leyendo.
    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()

    def fetchmany(self, size=None):
        return self._cur.fetchmany(size) if size is not None else self._cur.fetchmany()

    def __iter__(self):
        return iter(self._cur)

    def __getattr__(self, name):
        self.flush()
        return getattr(self._cur, name)


def batched(cur):
    """El mismo cursor si ya es un BatchCursor; si no, uno nuevo sobre `cur`."""
    return cur if isinstance(cur, BatchCursor) else BatchCursor(cur)


def enabled_workflows(cur) -> list[dict]:
    """list_enabled() una sola vez por corrida (BatchCursor.cache); sin lote, como antes."""
    from prospecting.workflows import list_enabled

    if isinstance(cur, BatchCursor):
        if "enabled" not in cur.cache:
            cur.cache["enabled"] = list_enabled(cur)
        return cur.cache["enabled"]
    return list_enabled(cur)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def local(now: datetime) -> datetime:
    return now.astimezone(TZ)


def as_of_of(now: datetime) -> date:
    return local(now).date()


def _at_local(d: date, hhmm: str | None) -> datetime:
    h, m = (int(x) for x in (hhmm or "00:00").split(":"))
    return datetime.combine(d, time(h, m), tzinfo=TZ).astimezone(timezone.utc)


def _plain(v):
    return v.isoformat() if hasattr(v, "isoformat") else v


def obj_of(wf: dict) -> str:
    return wf.get("object") or "company"


def field_label(obj: str, key: str) -> str:
    target, f, cross = resolve(obj, key)
    if not f:
        return key
    prefix = {"company": "Empresa · ", "contact": "Algún contacto · ", "deal": "Algún negocio · "}
    return (prefix.get(target, "") if cross else "") + f["label"]


# --------------------------------------------------------------------------- #
# Registros, historial y relacionados
# --------------------------------------------------------------------------- #
def load_company(cur, company_id: int, lock: bool = False) -> dict | None:
    cur.execute(
        "SELECT * FROM prospect_companies WHERE id = %s" + (" FOR UPDATE" if lock else ""),
        (company_id,),
    )
    row = cur.fetchone()
    if not row:
        return None
    out = store.flatten_company(row)
    # Calculado (objects.COMPANY_COMPUTED): el mismo COUNT que su expresión SQL.
    cur.execute("SELECT COUNT(*) AS n FROM prospect_contacts WHERE company_id = %s", (company_id,))
    out["contacts_count"] = cur.fetchone()["n"]
    return out


def load_contact(cur, contact_id: int, lock: bool = False) -> dict | None:
    cur.execute(
        """
        SELECT ct.*, c.name AS company_name FROM prospect_contacts ct
          LEFT JOIN prospect_companies c ON c.id = ct.company_id WHERE ct.id = %s
        """ + (" FOR UPDATE OF ct" if lock else ""),
        (contact_id,),
    )
    row = cur.fetchone()
    return store._flatten_contact(row) if row else None


def load_record(cur, obj: str, record_id: int, lock: bool = False) -> dict | None:
    return load_contact(cur, record_id, lock) if obj == "contact" else load_company(cur, record_id, lock)


def load_history(cur, record_ids, obj: str = "company") -> dict:
    """{id: {field: [{"new", "at"}]}} para los operadores de historial."""
    ids = list(record_ids)
    if not ids:
        return {}
    if obj == "contact":
        cur.execute(
            "SELECT contact_id AS rid, field, new_value, at FROM prospect_company_events WHERE contact_id = ANY(%s)",
            (ids,),
        )
    else:
        cur.execute(
            """
            SELECT company_id AS rid, field, new_value, at FROM prospect_company_events
             WHERE company_id = ANY(%s) AND contact_id IS NULL AND deal_id IS NULL AND merged_from IS NULL
               AND field = ANY(%s)
            """,
            (ids, list(OBJECTS["company"]["history"])),
        )
    out: dict = {}
    for r in cur.fetchall():
        out.setdefault(r["rid"], {}).setdefault(r["field"], []).append({"new": r["new_value"], "at": r["at"]})
    return out


def deals_of(cur, obj: str, record_id: int) -> list[dict]:
    """Los negocios asociados (de un contacto por prospect_deal_contacts, de una empresa por
    company_id), como los lee una condición `deal.*`: props aplanadas + `stage` y `pipeline`
    con el mismo valor que su expresión SQL en objects._deal_condition_fields()."""
    if obj == "contact":
        cur.execute("SELECT d.* FROM prospect_deals d JOIN prospect_deal_contacts dc ON dc.deal_id = d.id "
                    "WHERE dc.contact_id = %s", (record_id,))
    else:
        cur.execute("SELECT d.* FROM prospect_deals d WHERE d.company_id = %s", (record_id,))
    return [_condition_deal(r) for r in cur.fetchall()]


def deals_by_contact(cur, contact_ids) -> dict:
    """deals_of() de muchos contactos en una consulta: {contacto: [negocios]}."""
    cur.execute("SELECT dc.contact_id AS _cid, d.* FROM prospect_deals d "
                "JOIN prospect_deal_contacts dc ON dc.deal_id = d.id WHERE dc.contact_id = ANY(%s)",
                (list(contact_ids),))
    out: dict = {}
    for r in cur.fetchall():
        r = dict(r)
        out.setdefault(r.pop("_cid"), []).append(_condition_deal(r))
    return out


def _condition_deal(r) -> dict:
    from prospecting.deals import _flatten
    from prospecting.objects import entered_key

    d = _flatten(r)
    d["stage"] = f"{r['pipeline_key']}:{r['stage_key']}"
    d["pipeline"] = r["pipeline_key"]
    # _flatten pasa amount a float y close_date a texto (es para la API): la condición
    # compara como el SQL, con número y fecha.
    d["close_date"] = r["close_date"]
    # Date entered de cada etapa: misma clave que objects.entered_key().
    for ps, ts in (r.get("stage_dates") or {}).items():
        pk, _, sk = ps.partition(":")
        d[entered_key(pk, sk)] = ts
    return d


def related_of(cur, obj: str, row: dict, deals: bool = True) -> dict:
    """Lo que necesita una condición cruzada: la empresa de un contacto, o los contactos
    de una empresa (con su historial), y los negocios asociados de cualquiera de los dos."""
    rel = {"deals": deals_of(cur, obj, row["id"])} if deals else {}
    if obj == "contact":
        if row.get("company_id") is None:
            return rel  # contacto sin empresa: toda condición `company.*` es falsa (igual que en SQL)
        comp = load_company(cur, row["company_id"])
        h = load_history(cur, [row["company_id"]], "company").get(row["company_id"], {})
        return {**rel, "company": {"row": comp, "history": h}} if comp else rel
    contacts = store.company_contacts(cur, row["id"])
    hist = load_history(cur, [c["id"] for c in contacts], "contact")
    return {**rel, "contacts": [{"row": c, "history": hist.get(c["id"], {})} for c in contacts]}


def _row_matches(cur, conditions, row: dict, now: datetime, obj: str = "company",
                 history: dict | None = None) -> bool:
    if not has_conditions(conditions):
        return True
    if history is None and uses_history(conditions):
        history = load_history(cur, [row["id"]], obj).get(row["id"], {})
    rel = related_of(cur, obj, row) if uses_cross(conditions) else {}
    return matches(conditions, row, as_of_of(now), now, history or {}, obj=obj, related=rel)


def _company_id_of(obj: str, row: dict) -> int | None:
    return row["company_id"] if obj == "contact" else row["id"]


# --------------------------------------------------------------------------- #
# Inscripciones
# --------------------------------------------------------------------------- #
def _log(cur, enrollment_id: int, node_id, kind: str, summary: str, now: datetime,
         detail=None, ok: bool = True) -> None:
    from psycopg2.extras import Json

    cur.execute(
        """
        INSERT INTO prospect_wf_step_log (enrollment_id, node_id, kind, summary, detail, ok, at)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        """,
        (enrollment_id, node_id, kind, summary, Json(detail) if detail is not None else None, ok, now),
    )


def _rec_col(obj: str) -> str:
    return "contact_id" if obj == "contact" else "company_id"


def enroll(cur, wf: dict, record_id: int, source: str, now: datetime, actor: str | None) -> int | None:
    """Inscribe si corresponde. Devuelve el id de la inscripción, o None si no entró."""
    obj = obj_of(wf)
    col = _rec_col(obj)
    cur.execute(
        f"SELECT status FROM prospect_wf_enrollments WHERE workflow_id = %s AND {col} = %s",
        (wf["id"], record_id),
    )
    statuses = [r["status"] for r in cur.fetchall()]
    if any(s in OPEN_STATUSES for s in statuses):
        return None  # ya está adentro
    if statuses and not wf.get("reenroll", True):
        return None  # reinscripción apagada: una sola vez
    if obj == "contact":
        cur.execute("SELECT company_id FROM prospect_contacts WHERE id = %s", (record_id,))
        r = cur.fetchone()
        if r is None:
            return None
        company_id, contact_id = r["company_id"], record_id
    else:
        company_id, contact_id = record_id, None
    start = (wf.get("steps") or {}).get("start")
    cur.execute(
        """
        INSERT INTO prospect_wf_enrollments
            (workflow_id, company_id, contact_id, status, current_node, wake_at, source, enrolled_by, enrolled_at)
        VALUES (%s, %s, %s, 'active', %s, %s, %s, %s, %s)
        RETURNING id
        """,
        (wf["id"], company_id, contact_id, start, now, source, actor, now),
    )
    eid = cur.fetchone()["id"]
    _log(cur, eid, None, "enrolled", _source_text(source, actor), now)
    return eid


def enroll_many(cur, wf: dict, record_ids, source: str, now: datetime, actor: str | None) -> list[int]:
    """enroll() para muchos registros con 3 consultas en vez de 3 por registro. Misma
    regla: no entra si ya está adentro, ni si ya estuvo y el workflow no reinscribe.
    Un id repetido entra una vez (como dos enroll() seguidos). Devuelve los ids de las
    inscripciones nuevas, en el orden de `record_ids`."""
    from psycopg2.extras import execute_values

    obj = obj_of(wf)
    col = _rec_col(obj)
    ids = list(dict.fromkeys(int(x) for x in record_ids))
    if not ids:
        return []
    cur.execute(
        f"SELECT {col} AS rid, status FROM prospect_wf_enrollments WHERE workflow_id = %s AND {col} = ANY(%s)",
        (wf["id"], ids),
    )
    seen: dict = {}
    for r in cur.fetchall():
        seen.setdefault(r["rid"], []).append(r["status"])
    reenroll = wf.get("reenroll", True)
    ids = [i for i in ids if not any(s in OPEN_STATUSES for s in seen.get(i, []))
           and not (seen.get(i) and not reenroll)]
    if obj == "contact" and ids:
        cur.execute("SELECT id, company_id FROM prospect_contacts WHERE id = ANY(%s)", (ids,))
        company_of = {r["id"]: r["company_id"] for r in cur.fetchall()}
        rows = [(company_of[i], i) for i in ids if i in company_of]
    else:
        rows = [(i, None) for i in ids]
    if not rows:
        return []
    start = (wf.get("steps") or {}).get("start")
    raw = cur._cur if isinstance(cur, BatchCursor) else cur
    if isinstance(cur, BatchCursor):
        cur.flush()
    got = execute_values(
        raw,
        """
        INSERT INTO prospect_wf_enrollments
            (workflow_id, company_id, contact_id, status, current_node, wake_at, source, enrolled_by, enrolled_at)
        VALUES %s RETURNING id, company_id, contact_id
        """,
        [(wf["id"], co, ct, "active", start, now, source, actor, now) for co, ct in rows],
        page_size=1000, fetch=True,
    )
    by_rec = {(r["contact_id"] if obj == "contact" else r["company_id"]): r["id"] for r in got}
    new = [by_rec[ct if obj == "contact" else co] for co, ct in rows]
    text = _source_text(source, actor)
    execute_values(
        raw,
        "INSERT INTO prospect_wf_step_log (enrollment_id, node_id, kind, summary, detail, ok, at) VALUES %s",
        [(eid, None, "enrolled", text, None, True, now) for eid in new],
        page_size=1000,
    )
    return new


def _source_text(source: str, actor: str | None) -> str:
    if source == "manual":
        return f"Inscripto a mano por {actor or 'alguien'}"
    if source == "schedule":
        return "Inscripto por el horario del workflow"
    if source == "event":
        return "Inscripto por un evento"
    if source and source.startswith("workflow:"):
        return f"Inscripto por el workflow #{source.split(':', 1)[1]}"
    return "Inscripto porque cumplió las condiciones"


def _close(cur, enr_id: int, status: str, summary: str, now: datetime, error: str | None = None) -> None:
    cur.execute(
        """
        UPDATE prospect_wf_enrollments
           SET status = %s, finished_at = %s, wake_at = NULL, wait_deadline = NULL, last_error = %s
         WHERE id = %s
        """,
        (status, now, error, enr_id),
    )
    _log(cur, enr_id, None, status, summary, now, ok=status != "failed")


def unenroll_record(cur, wf: dict, record_id: int, now: datetime, why: str) -> int:
    col = _rec_col(obj_of(wf))
    cur.execute(
        f"""
        SELECT id FROM prospect_wf_enrollments
         WHERE workflow_id = %s AND {col} = %s AND status IN ('active', 'waiting')
        """,
        (wf["id"], record_id),
    )
    ids = [r["id"] for r in cur.fetchall()]
    for eid in ids:
        _close(cur, eid, "unenrolled", why, now)
    return len(ids)


def unenroll_enrollments(cur, wf: dict, enrollment_ids, now: datetime, why: str) -> int:
    """Desinscripción masiva (Historial → «Sacar del workflow» con varias tildadas).
    Sólo toca inscripciones de ESTE workflow que sigan vivas: un id ajeno o ya cerrado
    no cambia. Deja en el historial de cada una el mismo registro que `_close()`, pero
    en 2 queries en vez de 2 por fila (pueden ser miles)."""
    ids = sorted({int(x) for x in (enrollment_ids or []) if x is not None})
    if not ids:
        return 0
    cur.execute(
        """
        UPDATE prospect_wf_enrollments
           SET status = 'unenrolled', finished_at = %s, wake_at = NULL, wait_deadline = NULL, last_error = NULL
         WHERE workflow_id = %s AND id = ANY(%s) AND status IN ('active', 'waiting')
        RETURNING id
        """,
        (now, wf["id"], ids),
    )
    closed = [r["id"] for r in cur.fetchall()]
    if closed:
        cur.execute(
            """
            INSERT INTO prospect_wf_step_log (enrollment_id, node_id, kind, summary, detail, ok, at)
            SELECT x, NULL, 'unenrolled', %s, NULL, TRUE, %s FROM unnest(%s::bigint[]) AS x
            """,
            (why, now, closed),
        )
    return len(closed)


def live_enrollment_ids(cur, wf: dict, status: str | None = None, limit: int | None = None) -> list:
    """Ids de las inscripciones vivas, en el mismo orden que la lista del Historial
    (`workflows.list_enrollments`), para «las primeras N» / «todas las del filtro»."""
    statuses = [status] if status in ("active", "waiting") else ["active", "waiting"]
    sql = """
        SELECT id FROM prospect_wf_enrollments
         WHERE workflow_id = %s AND status = ANY(%s)
         ORDER BY enrolled_at DESC, id DESC
    """
    params = [wf["id"], statuses]
    if limit:
        sql += " LIMIT %s"
        params.append(int(limit))
    cur.execute(sql, params)
    return [r["id"] for r in cur.fetchall()]


# --------------------------------------------------------------------------- #
# Alcance (freno de la fase de prueba)
# --------------------------------------------------------------------------- #
def _dummy_only(automatic: bool, dummy_only: bool) -> bool:
    return dummy_only or (automatic and not AUTOMATION_REAL_DATA)


def _company_match(col: str, company_id) -> tuple[str, list]:
    """`col = %s` para una empresa o `col = ANY(%s)` para varias (la edición masiva corre
    un solo tick para todas sus empresas en vez de uno por empresa)."""
    if isinstance(company_id, (list, tuple, set)):
        return f"{col} = ANY(%s)", [sorted(int(x) for x in company_id if x is not None)]
    return f"{col} = %s", [company_id]


def _scope_sql(obj: str, dummy_only: bool, company_id, contact_ids=None) -> tuple[str, list]:
    """Filtro sobre la tabla del objeto: sólo dummies y/o sólo una empresa o varias (para
    un contacto, "los de esa empresa") y/o sólo ciertos contactos. Con empresas Y contactos
    es la unión (los contactos sin empresa no caen en ninguna empresa). Con sólo contactos,
    un workflow de empresa no alcanza a nadie."""
    t = OBJECTS[obj]["table"]
    parts, params = [], []
    if dummy_only:
        parts.append(f"{t}.is_dummy")
    scopes = []
    if company_id is not None:
        sql, p = _company_match(f"{t}.{'company_id' if obj == 'contact' else 'id'}", company_id)
        scopes.append(sql)
        params += p
    if contact_ids is not None:
        if obj == "contact":
            scopes.append(f"{t}.id = ANY(%s)")
            params.append(sorted(int(x) for x in contact_ids))
        elif company_id is None:
            scopes.append("FALSE")
    if scopes:
        parts.append("(" + " OR ".join(scopes) + ")")
    return "".join(" AND " + x for x in parts), params


def _enr_scope_sql(company_id, contact_ids) -> tuple[list, list]:
    """Lo mismo, sobre prospect_wf_enrollments (alias e)."""
    scopes, params = [], []
    if company_id is not None:
        sql, p = _company_match("e.company_id", company_id)
        scopes.append(sql)
        params += p
    if contact_ids is not None:
        scopes.append("e.contact_id = ANY(%s)")
        params.append(sorted(int(x) for x in contact_ids))
    return (["(" + " OR ".join(scopes) + ")"] if scopes else []), params


# --------------------------------------------------------------------------- #
# Disparadores
# --------------------------------------------------------------------------- #
def matching_ids(cur, conditions: dict, now: datetime, dummy_only: bool, company_id: int | None = None,
                 obj: str = "company", contact_ids=None) -> list[int]:
    t = OBJECTS[obj]["table"]
    cond_sql, params = compile_conditions(conditions, as_of_of(now), now, obj)
    scope, sp = _scope_sql(obj, dummy_only, company_id, contact_ids)
    cur.execute(f"SELECT {t}.id FROM {t} WHERE {cond_sql} {scope} ORDER BY {t}.id", params + sp)
    return [r["id"] for r in cur.fetchall()]


def snapshot_matches(cur, wf: dict, now: datetime, matching: list[int]) -> None:
    """Anota como "ya cumplía" a los que cumplen hoy, sin inscribirlos (al activar
    sin "inscribir también los que ya cumplen", como HubSpot)."""
    for rid in matching:
        cur.execute(
            """
            INSERT INTO prospect_wf_match (workflow_id, record_id, matching, changed_at)
            VALUES (%s, %s, TRUE, %s)
            ON CONFLICT (workflow_id, record_id) DO UPDATE SET matching = TRUE, changed_at = EXCLUDED.changed_at
            """,
            (wf["id"], rid, now),
        )
    snapshot_deals(cur, wf, now, matching)
    snapshot_meetings(cur, wf, matching)


# ---- Disparo por negocio (`settings.per_deal`, 2026-12-22) ---- #
# `deal.x` = «tiene algún negocio que…»: un contacto que ya fue SQL lo cumple siempre, y su
# segundo SQL no disparaba nada. Con per_deal el workflow recuerda qué negocios ya cumplieron
# y vuelve a inscribir al contacto cuando cumple uno nuevo.
def per_deal(wf: dict) -> bool:
    t = wf.get("trigger") or {}
    conds = t.get("conditions")
    return bool((wf.get("settings") or {}).get("per_deal")) and obj_of(wf) == "contact" \
        and t.get("type") == "filter" and has_conditions(conds) \
        and any(str(r.get("field")).startswith("deal.") for g in conds["groups"] for r in g["rules"])


def deal_pairs(cur, wf: dict, now: datetime, contact_ids) -> set:
    """{(contacto, negocio)} que cumplen el disparador mirando cada negocio por separado."""
    ids = sorted({int(i) for i in contact_ids})
    if not ids:
        return set()
    conds = wf["trigger"]["conditions"]
    fields = [str(r.get("field")) for g in conds["groups"] for r in g["rules"]]
    cur.execute(
        """
        SELECT ct.*, c.name AS company_name FROM prospect_contacts ct
          LEFT JOIN prospect_companies c ON c.id = ct.company_id WHERE ct.id = ANY(%s)
        """,
        (ids,),
    )
    rows = {r["id"]: store._flatten_contact(r) for r in cur.fetchall()}
    history = load_history(cur, ids, "contact") if uses_history(conds) else {}
    deals = deals_by_contact(cur, ids)
    needs_company = any(f.startswith("company.") for f in fields)
    out = set()
    for cid, row in rows.items():
        mine = deals.get(cid) or []
        if not mine:
            continue
        rel = related_of(cur, "contact", row, deals=False) if needs_company else {}
        for d in mine:
            if matches(conds, row, as_of_of(now), now, history.get(cid, {}), obj="contact",
                       related={**rel, "deals": [d]}):
                out.add((cid, d["id"]))
    return out


def _record_pairs(cur, wf_id: int, pairs, now: datetime) -> None:
    pairs = sorted(pairs)
    if pairs:
        cur.execute(
            """
            INSERT INTO prospect_wf_deal_match (workflow_id, contact_id, deal_id, matched_at)
            SELECT %s, t.c, t.d, %s FROM unnest(%s::bigint[], %s::bigint[]) AS t(c, d)
            ON CONFLICT DO NOTHING
            """,
            (wf_id, now, [c for c, _ in pairs], [d for _, d in pairs]),
        )


def snapshot_deals(cur, wf: dict, now: datetime, contact_ids) -> None:
    """Anota los negocios que cumplen hoy, sin inscribir a nadie."""
    if per_deal(wf):
        _record_pairs(cur, wf["id"], deal_pairs(cur, wf, now, contact_ids), now)


def _sync_deals(cur, wf: dict, now: datetime, matching: set, gone: list) -> set:
    """Contactos con un negocio NUEVO que cumple. Deja la memoria al día."""
    pairs = deal_pairs(cur, wf, now, matching)
    cur.execute(
        "SELECT contact_id, deal_id FROM prospect_wf_deal_match WHERE workflow_id = %s AND contact_id = ANY(%s)",
        (wf["id"], sorted(matching | set(gone))),
    )
    prev = {(r["contact_id"], r["deal_id"]) for r in cur.fetchall()}
    for c, d in sorted(prev - pairs):
        cur.execute("DELETE FROM prospect_wf_deal_match WHERE workflow_id = %s AND contact_id = %s AND deal_id = %s",
                    (wf["id"], c, d))
    _record_pairs(cur, wf["id"], pairs - prev, now)
    return {c for c, _ in pairs - prev}


# ---- Disparo al volver a agendar (`settings.rebook`, 2026-12-22) ---- #
# «Meeting Date & Time tiene valor» lo cumple para siempre quien agendó una vez: su segunda
# reunión cambia la fecha pero no pasa de «no cumple» a «cumple». Con rebook el workflow recuerda
# la última reunión de cada contacto (`prospect_wf_match.seen_meeting`) y lo vuelve a inscribir
# cuando agenda otra posterior y futura, sólo si no tiene ningún negocio abierto.
def rebook(wf: dict) -> bool:
    t = wf.get("trigger") or {}
    conds = t.get("conditions")
    return bool((wf.get("settings") or {}).get("rebook")) and obj_of(wf) == "contact" \
        and t.get("type") == "filter" and has_conditions(conds) \
        and any(r.get("field") == "meeting_datetime" for g in conds["groups"] for r in g["rules"])


def meetings_of(cur, contact_ids) -> dict:
    """{contacto: Meeting Date & Time}, sólo los que tienen una fecha válida."""
    ids = sorted({int(i) for i in contact_ids})
    if not ids:
        return {}
    cur.execute("SELECT id, props->>'meeting_datetime' AS m FROM prospect_contacts WHERE id = ANY(%s)", (ids,))
    found = {r["id"]: parse_datetime(r["m"]) for r in cur.fetchall()}
    return {c: m for c, m in found.items() if m is not None}


def _record_meetings(cur, wf_id: int, meetings: dict) -> None:
    if meetings:
        ids = sorted(meetings)
        cur.execute(
            """
            UPDATE prospect_wf_match m SET seen_meeting = t.at
              FROM unnest(%s::bigint[], %s::timestamptz[]) AS t(c, at)
             WHERE m.workflow_id = %s AND m.record_id = t.c
            """,
            (ids, [meetings[c] for c in ids], wf_id),
        )


def snapshot_meetings(cur, wf: dict, contact_ids) -> None:
    """Anota la reunión que tienen hoy, sin inscribir a nadie."""
    if rebook(wf):
        _record_meetings(cur, wf["id"], meetings_of(cur, contact_ids))


def _sync_meetings(cur, wf: dict, now: datetime, contact_ids) -> set:
    """De los que YA cumplían, los que agendaron otra reunión y no tienen negocio abierto. Deja
    la memoria al día: también para quien tiene uno abierto (esa reunión ya es de ese negocio).
    Sin reunión anotada todavía, se anota y no entra."""
    meetings = meetings_of(cur, contact_ids)
    if not meetings:
        return set()
    cur.execute(
        "SELECT record_id, seen_meeting FROM prospect_wf_match WHERE workflow_id = %s AND record_id = ANY(%s)",
        (wf["id"], sorted(meetings)),
    )
    seen = {r["record_id"]: r["seen_meeting"] for r in cur.fetchall()}
    newer = {c: m for c, m in meetings.items() if c in seen and (seen[c] is None or m > seen[c])}
    _record_meetings(cur, wf["id"], newer)
    again = {c for c, m in newer.items() if seen[c] is not None and m > now}
    if not again:
        return set()
    cur.execute(
        """
        SELECT DISTINCT dc.contact_id FROM prospect_deal_contacts dc
          JOIN prospect_deals d ON d.id = dc.deal_id
          LEFT JOIN prospect_deal_stages s ON s.pipeline_key = d.pipeline_key AND s.stage_key = d.stage_key
         WHERE dc.contact_id = ANY(%s) AND NOT COALESCE(s.is_closed, FALSE)
        """,
        (sorted(again),),
    )
    return again - {r["contact_id"] for r in cur.fetchall()}


def _sync_filter(cur, wf: dict, now: datetime, dummy_only: bool, company_id: int | None, actor,
                 contact_ids=None) -> int:
    obj = obj_of(wf)
    t = OBJECTS[obj]["table"]
    matching = set(matching_ids(cur, wf["trigger"]["conditions"], now, dummy_only, company_id, obj, contact_ids))
    scope, sp = _scope_sql(obj, dummy_only, company_id, contact_ids)
    cur.execute(
        f"""
        SELECT s.record_id, s.matching FROM prospect_wf_match s
          JOIN {t} ON {t}.id = s.record_id
         WHERE s.workflow_id = %s {scope}
        """,
        [wf["id"]] + sp,
    )
    prev = {r["record_id"]: r["matching"] for r in cur.fetchall()}
    newly = sorted(c for c in matching if not prev.get(c))
    gone = [c for c, m in prev.items() if m and c not in matching]
    for c in gone:
        cur.execute(
            "UPDATE prospect_wf_match SET matching = FALSE, changed_at = %s WHERE workflow_id = %s AND record_id = %s",
            (now, wf["id"], c),
        )
    again = set()
    if per_deal(wf):
        again |= _sync_deals(cur, wf, now, matching, gone)
    if rebook(wf):
        again |= _sync_meetings(cur, wf, now, matching - set(newly))
    snapshot_matches(cur, wf, now, newly)
    newly = sorted(set(newly) | again)
    return len(enroll_many(cur, wf, newly, "trigger", now, actor))


def last_schedule_slot(sch: dict, now: datetime) -> datetime | None:
    """El último momento programado <= now (o None si no hubo ninguno)."""
    loc = local(now)
    kind = sch.get("kind")
    if kind == "date":
        slot = _at_local(parse_date(sch.get("date")), sch.get("time"))
        return slot if slot <= now else None
    days = None if kind == "daily" else {parse_int(d) for d in sch.get("days") or []}
    for back in range(0, 8):
        d = loc.date() - timedelta(days=back)
        if days is not None and d.weekday() not in days:
            continue
        slot = _at_local(d, sch.get("time"))
        if slot <= now:
            return slot
    return None


def _fire_schedule(cur, wf: dict, now: datetime, dummy_only: bool, actor) -> int:
    obj = obj_of(wf)
    slot = last_schedule_slot(wf["trigger"].get("schedule") or {}, now)
    if slot is None:
        return 0
    cur.execute("SELECT last_fired FROM prospect_wf_schedule_state WHERE workflow_id = %s", (wf["id"],))
    row = cur.fetchone()
    if row and row["last_fired"] >= slot:
        return 0
    cur.execute(
        """
        INSERT INTO prospect_wf_schedule_state (workflow_id, last_fired) VALUES (%s, %s)
        ON CONFLICT (workflow_id) DO UPDATE SET last_fired = EXCLUDED.last_fired
        """,
        (wf["id"], now),
    )
    conds = wf["trigger"].get("conditions")
    if has_conditions(conds):
        ids = matching_ids(cur, conds, now, dummy_only, None, obj)
    else:
        t = OBJECTS[obj]["table"]
        scope, sp = _scope_sql(obj, dummy_only, None)
        cur.execute(f"SELECT {t}.id FROM {t} WHERE TRUE {scope} ORDER BY {t}.id", sp)
        ids = [r["id"] for r in cur.fetchall()]
    return sum(1 for c in ids if enroll(cur, wf, c, "schedule", now, actor))


def emit_event(cur, obj: str, record_id: int, kind: str, changes: list[dict], now: datetime | None = None,
               actor: str | None = None, automatic: bool = True, row: dict | None = None) -> int:
    """Disparadores por evento del objeto. kind: 'created' | 'updated'. `changes` = [{field, old, new}].
    `row`: el registro ya leído (p. ej. lo que devolvió el UPDATE), para no volver a leerlo."""
    if _SILENT.get():
        return 0
    now = now or utcnow()
    wfs = [wf for wf in enabled_workflows(cur) if obj_of(wf) == obj and wf["trigger"].get("type") == "event"]
    if not wfs:
        return 0  # sin workflows por evento no hace falta ni leer el registro
    if row is None:
        row = load_record(cur, obj, record_id)
    if row is None:
        return 0
    if _dummy_only(automatic, False) and not row["is_dummy"]:
        return 0
    enrolled = 0
    for wf in wfs:
        t = wf["trigger"]
        hit = False
        if t.get("event") == "created":
            hit = kind == "created"
        elif t.get("event") == "property_changed" and kind in ("updated", "created"):
            to = [str(x) for x in (t.get("to_values") or [])]
            for ch in changes:
                if ch["field"] != t.get("field") or kind == "created" and ch["new"] is None:
                    continue
                new = ch["new"]
                if not to or (new is not None and str(_plain(new)) in to):
                    hit = True
        if hit and _row_matches(cur, t.get("conditions"), row, now, obj):
            if enroll(cur, wf, record_id, "event", now, actor):
                enrolled += 1
    return enrolled


# --------------------------------------------------------------------------- #
# Días hábiles y franja horaria
# --------------------------------------------------------------------------- #
def next_allowed(settings: dict, now: datetime) -> datetime:
    """`now` si se puede ejecutar ya; si no, el próximo momento permitido (hora AR)."""
    settings = settings or {}
    weekdays_only = bool(settings.get("business_days"))
    window = settings.get("window") or None
    loc = local(now)
    for add in range(0, 9):
        d = loc.date() + timedelta(days=add)
        if weekdays_only and d.weekday() >= 5:
            continue
        if not window:
            return now if add == 0 else _at_local(d, "00:00")
        start, end = _at_local(d, window["from"]), _at_local(d, window["to"])
        if add == 0:
            if now < start:
                return start
            if now < end:
                return now
            continue
        return start
    return now


# --------------------------------------------------------------------------- #
# Acciones
# --------------------------------------------------------------------------- #
def _user_name(cur, email: str | None) -> str:
    if not email:
        return "sin owner"
    cur.execute("SELECT user_name FROM users WHERE LOWER(TRIM(email_vintti)) = %s LIMIT 1", (email.lower(),))
    r = cur.fetchone()
    return (r["user_name"] if r and r.get("user_name") else email)


def render_tokens(cur, text: str, row: dict, obj: str = "company") -> str:
    owner = row.get(OBJECTS[obj]["owner_field"])
    vals = {
        "{empresa}": (row.get("company_name") if obj == "contact" else row.get("name")) or "",
        "{dominio}": row.get("domain") or "",
        "{owner}": _user_name(cur, owner),
        "{status}": row.get("prospecting_status") or row.get("lead_life") or "—",
        "{semana}": row.get("week_label") or "—",
        "{not_icp}": row.get("not_icp_reason") or "—",
        "{contacto}": row.get("name") if obj == "contact" else "",
        "{email_contacto}": row.get("email") if obj == "contact" else "",
        "{link}": PAGE_URL,
    }
    for k, v in vals.items():
        text = text.replace(k, str(v or ""))
    # {campo:<key>} = el valor de cualquier propiedad del registro (y
    # {campo:company.<key>} el de la empresa asociada, desde un contacto).
    if "{campo:" in text:
        company = {}

        def _sub(m):
            nonlocal company
            target, f, cross = resolve(obj, m.group(1))
            if not f or (cross and target != "company"):
                return m.group(0)
            src = row
            if cross:
                if not company:
                    company = load_company(cur, _company_id_of(obj, row)) or {}
                src = company
            return _token_text(f, src.get(f["key"]), cur)

        text = _CAMPO_RE.sub(_sub, text)
    return text


_CAMPO_RE = re.compile(r"\{campo:([a-z0-9_.]+)\}")


# Tipos cuyo valor es el email de una persona: en un texto sale su nombre.
_PERSON_TYPES = ("user", "owner")


def _slack_mention(cur, key: str | None, row: dict, obj: str, test: bool) -> tuple[str, str]:
    """(mrkdwn de la mención, nombre para el log) de la persona en la propiedad `key`.

    Sin ID de Slack la persona sale en negrita y no le suena (mismo criterio que
    sourcing_slack). Sobre un registro dummy NUNCA se menciona de verdad: sólo el nombre,
    para que una prueba no le haga sonar Slack a nadie.
    """
    if not key:
        return "", ""
    target, f, cross = resolve(obj, key)
    if not f or f.get("type") not in _PERSON_TYPES or (cross and target != "company"):
        return "", ""
    src = (load_company(cur, _company_id_of(obj, row)) or {}) if cross else row
    email = src.get(f["key"])
    if not email or not isinstance(email, str):
        return "", ""
    from utils import slack

    name = _user_name(cur, email)
    sid = None
    if not test:
        try:
            from daily_digest.people import slack_id
            sid = slack_id(email)
        except Exception:  # noqa: BLE001 — sin directorio de Slack, va el nombre
            logging.warning("prospecting: no se pudo resolver el Slack ID de %s", email, exc_info=True)
    return (f"<@{sid}>" if sid else f"*{slack.esc(name)}*"), name


def _token_text(f: dict, v, cur=None) -> str:
    if v is None or v == "":
        return ""
    if cur is not None and f.get("type") in _PERSON_TYPES and isinstance(v, str):
        return _user_name(cur, v)
    if isinstance(v, list):
        return ", ".join(str(x) for x in v)
    if isinstance(v, bool):
        return "Sí" if v else "No"
    if isinstance(v, (date, datetime)):
        return v.isoformat()
    return str(v)


def _edit_value(a: dict, field: dict, source_row: dict, cur_value, as_of: date, now: datetime):
    """Valor nuevo de una acción de "Editar registro" (ya tipado)."""
    t = a["type"]
    ftype = field["type"]
    if t == "clear":
        return None
    if t == "set_today":
        return now.isoformat() if ftype == "datetime" else as_of
    if t == "set_date_offset":
        days = parse_int(a.get("days")) or 0
        return (now + timedelta(days=days)).isoformat() if ftype == "datetime" else as_of + timedelta(days=days)
    if t == "increment":
        return int(round((parse_number(cur_value) or 0) + parse_number(a.get("amount"))))
    if t == "format_phone":
        return format_phone(cur_value, a.get("country"))[0]
    if t == "copy":
        v = source_row.get(a["from_field"].split(".", 1)[-1]) if source_row else None
        if v is None:
            return None
        if ftype in ("text", "longtext", "url", "email", "phone"):
            return str(_plain(v))
        if ftype == "date":
            return parse_date(v)
        if ftype == "datetime":
            dt = parse_datetime(v)
            return dt.isoformat() if dt else None
        return v
    v = a.get("value")  # set
    if ftype == "date":
        return parse_date(v)
    if ftype == "datetime":
        dt = parse_datetime(v)
        return dt.isoformat() if dt else None
    if ftype == "number":
        return int(parse_number(v)) if parse_number(v) == int(parse_number(v)) else parse_number(v)
    if ftype in ("owner", "user", "email"):
        return str(v).strip().lower()
    if ftype == "bool":
        return v if isinstance(v, bool) else str(v).lower() == "true"
    return str(v).strip() if isinstance(v, str) else v


def _same(a, b) -> bool:
    if a in (None, "", []) and b in (None, "", []):
        return True
    return str(_plain(a)) == str(_plain(b))


class Ctx:
    def __init__(self, wf: dict, node_id: str, now: datetime, actor: str | None, dry: bool):
        self.wf, self.node_id, self.now, self.actor, self.dry = wf, node_id, now, actor, dry
        self.as_of = as_of_of(now)
        self.obj = obj_of(wf)

    @property
    def source(self) -> str:
        return f"workflow:{self.wf.get('id') or 'prueba'}"


def rotation_owners(cur, owners) -> list:
    """Emails entre los que reparte «Rotar registro al propietario», en orden.

    `owners` mezcla emails sueltos y tokens `team:<key>` (2026-12-17): el token se resuelve
    AL CORRER con los BDRs activos cuyo líder es el de ese equipo (panels.team_members ∩
    store.list_bdrs), así un BDR nuevo del equipo entra solo. Sin duplicados."""
    from prospecting import panels
    out, seen, active = [], set(), None
    for o in owners or []:
        o = str(o or "").strip().lower()
        if o.startswith(TEAM_TOKEN_PREFIX):
            if active is None:
                active = {b["email"] for b in store.list_bdrs(cur)}
            emails = [e for e in panels.team_members(cur, o[len(TEAM_TOKEN_PREFIX):]) if e in active]
        else:
            emails = [o] if o else []
        for e in emails:
            if e not in seen:
                seen.add(e)
                out.append(e)
    return out


def describe_action(obj: str, a: dict) -> str:
    t = a.get("type")
    if ACTIONS.get(t, {}).get("field"):
        f = field_label(obj, a.get("field"))
        if t == "clear":
            return f"Borra {f}"
        if t == "set_today":
            return f"Define {f} como la fecha en que se ejecutó esta acción"
        if t == "set_date_offset":
            d = parse_int(a.get("days")) or 0
            return f"Define {f} como la fecha de ejecución {'+' if d >= 0 else '−'} {abs(d)} días"
        if t == "increment":
            n = parse_number(a.get("amount")) or 0
            return f"{'Suma' if n > 0 else 'Resta'} {abs(n):g} a {f}"
        if t == "copy":
            return f"Copia {field_label(obj, a.get('from_field'))} en {f}"
        if t == "format_phone":
            return f"Valida y formatea {f} (país por defecto: {a.get('country')})"
        return f"Define {f} como {a.get('value')}"
    if t == "ask_ai":
        dest = "una nota" if a.get("field") == "__note__" else field_label(obj, a.get("field"))
        return f"Pregunta a la IA y guarda la respuesta en {dest}"
    if t == "create_contact":
        return "Crea un contacto asociado a la empresa"
    if t == "create_deal":
        return (f"Crea un negocio en {a.get('stage_key')} ({a.get('pipeline_key')})"
                + (f" para {a.get('owner_email')}" if a.get("owner_email") else ""))
    if t == "send_slack" and a.get("mention_field"):
        return f"Envía un Slack mencionando a {field_label(obj, a.get('mention_field'))}"
    if t == "sheets_append":
        return f"Agrega una fila a la pestaña «{a.get('sheet')}» de un Google Sheet"
    return ACTIONS.get(t, {}).get("label", t)


_NO_COMPANY = "el contacto no tiene empresa asociada: no hay empresa que editar."


def _apply_edit(cur, ctx: Ctx, row: dict, target: str, key: str, new) -> dict:
    """Escribe el cambio en el registro (o en la empresa asociada) y dispara sus eventos."""
    if target == "company":
        cid = _company_id_of(ctx.obj, row)
        # Sobre la propia empresa, `row` es la fila ya bloqueada (load_record lock=True) y al
        # día con los pasos anteriores: no hace falta volver a leerla.
        updated = store.update_company(cur, cid, {key: new}, actor=ctx.actor, source=ctx.source,
                                       current=row if ctx.obj == "company" else None)
        emit_event(cur, "company", cid, "updated", updated["_changes"], ctx.now, ctx.actor,
                   row={k: v for k, v in updated.items() if not k.startswith("_")})
        if ctx.obj == "company":
            row.update({k: v for k, v in updated.items() if not k.startswith("_")})
    else:
        updated = store.update_contact(cur, row["id"], {key: new}, actor=ctx.actor, source=ctx.source)
        emit_event(cur, "contact", row["id"], "updated", updated["_changes"], ctx.now, ctx.actor,
                   row={**row, **{k: v for k, v in updated.items() if not k.startswith("_")}})
        row.update({k: v for k, v in updated.items() if not k.startswith("_")})
    return updated


SLACK_APP_NAME = "@VinttiHub"


def slack_error_text(err, channel=None) -> str:
    """El error de Slack en criollo. `channel_not_found` con un id bien escrito casi siempre es
    un canal privado al que no se invitó a la app: el bot no lo ve."""
    ch = channel or "el canal"
    if err == "channel_not_found":
        return (f"el bot no ve {ch}. Si es privado, escribí /invite {SLACK_APP_NAME} dentro del canal; "
                "si no, revisá el id.")
    if err == "not_in_channel":
        return f"la app no está en {ch}: escribí /invite {SLACK_APP_NAME} dentro del canal."
    if err == "is_archived":
        return f"{ch} está archivado."
    if err == "not_configured":
        return "Slack no está configurado en este entorno."
    return str(err or "error desconocido")


def run_action(cur, a: dict, row: dict, ctx: Ctx) -> dict:
    """Ejecuta (o, con ctx.dry, sólo describe) una acción. Devuelve
    {"summary", "changes"?}. Con dry=True actualiza `row` (y `ctx.sim_company`) en
    memoria para que los pasos siguientes de la prueba lo vean."""
    t = a["type"]
    obj = ctx.obj
    test = bool(row.get("is_dummy"))

    # ---- Editar registro (propio o de la empresa asociada) ---------------- #
    if ACTIONS[t].get("field") or t == "rotate_owner":
        if t == "rotate_owner":
            target, key = obj, OBJECTS[obj]["owner_field"]
            field = OBJECTS[obj]["fields"][key]
            if a.get("only_if_empty") and row.get(key):
                return {"summary": f"Ya tiene owner ({row[key]}): no se reparte."}
            owners = rotation_owners(cur, a.get("owners"))
            if not owners:
                return {"summary": "No hay BDRs activos en los equipos elegidos: no se reparte."}
            cur.execute(
                "SELECT last_index FROM prospect_wf_rotation WHERE workflow_id = %s AND node_id = %s",
                (ctx.wf.get("id") or 0, ctx.node_id),
            )
            r = cur.fetchone()
            idx = ((r["last_index"] if r else -1) + 1) % len(owners)
            new = owners[idx]
            if not ctx.dry and ctx.wf.get("id"):
                cur.execute(
                    """
                    INSERT INTO prospect_wf_rotation (workflow_id, node_id, last_index) VALUES (%s, %s, %s)
                    ON CONFLICT (workflow_id, node_id) DO UPDATE SET last_index = EXCLUDED.last_index
                    """,
                    (ctx.wf["id"], ctx.node_id, idx),
                )
            summary = f"Le toca a {new} (turno {idx + 1} de {len(owners)})"
            old = row.get(key)
        else:
            target, field, _cross = resolve(obj, a["field"])
            key = field["key"]
            if obj == "contact" and row.get("company_id") is None and (
                    target != obj or (a.get("from_field") or "").startswith("company.")):
                return {"summary": f"{describe_action(obj, a)} — {_NO_COMPANY}"}
            # Valor actual y fila de origen (para "copiar"), propios o de la empresa.
            company_row = None
            if target != obj or (a.get("from_field") or "").startswith("company."):
                company_row = getattr(ctx, "sim_company", None) or load_company(cur, _company_id_of(obj, row))
            holder = company_row if target != obj else row
            src_row = company_row if (a.get("from_field") or "").startswith("company.") else row
            old = holder.get(key) if holder else None
            new = _edit_value(a, field, src_row, old, ctx.as_of, ctx.now)
            summary = describe_action(obj, a)
            if t == "format_phone":
                if old in (None, ""):
                    return {"summary": f"{field['label']} está vacío: no hay nada que formatear."}
                _fmt, problem = format_phone(old, a.get("country"))
                if problem:
                    return {"summary": f"{field['label']} «{old}» no es un teléfono válido ({problem}): queda como está."}
                summary = f"{field['label']}: {old} → {new}"
        if _same(old, new):
            return {"summary": summary + " — ya estaba así, sin cambios."}
        label_key = key if target == obj else f"company.{key}"
        changes = {label_key: {"from": _plain(old), "to": _plain(new)}}
        if ctx.dry:
            if target == obj:
                row[key] = new
            else:
                ctx.sim_company = dict(company_row or {})
                ctx.sim_company[key] = new
            return {"summary": summary, "changes": changes}
        _apply_edit(cur, ctx, row, target, key, new)
        return {"summary": summary, "changes": changes}

    # ---- Asociaciones (contactos) ------------------------------------------ #
    if t == "associate_company":
        email = (row.get("email") or "").lower()
        domain = email.split("@", 1)[1] if "@" in email else ""
        if not domain:
            return {"summary": "Crear asociación: el contacto no tiene email, queda como está."}
        cur.execute(
            """
            SELECT id, name FROM prospect_companies
             WHERE domain = %s AND is_dummy = %s
             ORDER BY id LIMIT 1
            """,
            (store.normalize_domain(domain), bool(row.get("is_dummy"))),
        )
        target = cur.fetchone()
        current = (row.get("company_name") or f"#{row.get('company_id')}") if row.get("company_id") else "sin empresa"
        if target is None:
            return {"summary": f"Crear asociación: no hay una empresa con el dominio {domain}; sigue asociado a {current}."}
        if target["id"] == row["company_id"]:
            return {"summary": f"Crear asociación: ya estaba asociado a {target['name']}."}
        summary = f"Asocia el contacto a {target['name']} (antes: {current})"
        if ctx.dry:
            return {"summary": summary}
        store.set_contact_company(cur, row["id"], target["id"], ctx.actor, source=ctx.source)
        row["company_id"], row["company_name"] = target["id"], target["name"]
        return {"summary": summary}

    # ---- Comunicación ---------------------------------------------------- #
    owner = row.get(OBJECTS[obj]["owner_field"])
    if t == "add_note":
        text = render_tokens(cur, a["text"], row, obj)
        if not ctx.dry:
            store.log_event(cur, _company_id_of(obj, row), ctx.source, ctx.actor, "__note__", None, text,
                            contact_id=row["id"] if obj == "contact" else None)
        return {"summary": f"Nota: {text}"}

    if t == "create_todo":
        assignee = owner if (a.get("assignee") or "owner") == "owner" else a["assignee"]
        if not assignee:
            return {"summary": "Crear To-Do: no tiene owner, no se crea."}
        text = render_tokens(cur, a["text"], row, obj)
        due = ctx.as_of + timedelta(days=parse_int(a.get("due_days")) or 0)
        target = TEST_EMAIL if test else assignee
        if test:
            text = f"[TEST] (para {assignee}) {text}"
        summary = f"To-Do para {target} (vence {due.isoformat()}): {text}"
        if ctx.dry:
            return {"summary": summary}
        cur.execute("SELECT user_id FROM users WHERE LOWER(TRIM(email_vintti)) = %s LIMIT 1", (target.lower(),))
        u = cur.fetchone()
        if not u:
            raise RuntimeError(f"No hay un usuario del Hub con el mail {target}.")
        from routes.to_do_routes import _next_todo_id

        cur.execute(
            "SELECT COALESCE(MAX(orden), 0) + 1 AS o FROM to_do WHERE user_id = %s AND subtask IS NULL",
            (u["user_id"],),
        )
        orden = cur.fetchone()["o"]
        cur.execute(
            """
            INSERT INTO to_do (to_do_id, user_id, description, due_date, "check", orden, subtask)
            VALUES (%s, %s, %s, %s, FALSE, %s, NULL)
            """,
            (_next_todo_id(cur), u["user_id"], text[:1000], due, orden),
        )
        return {"summary": summary}

    if t == "send_email":
        to = sorted({(owner if x == "owner" else x.lower()) for x in a["to"] if (x != "owner" or owner)})
        if not to:
            return {"summary": "Mail: no tiene owner y no hay otro destinatario, no se manda."}
        subject = render_tokens(cur, a["subject"], row, obj)
        body = html.escape(render_tokens(cur, a["body"], row, obj)).replace("\n", "<br>")
        if test:
            body = f"<p><em>[TEST] Habría ido a: {html.escape(', '.join(to))}</em></p>" + body
            subject, to = f"[TEST] {subject}", [TEST_EMAIL]
        summary = f"Mail a {', '.join(to)}: {subject}"
        if ctx.dry:
            return {"summary": summary}
        from utils.transactional_email import post_transactional_email

        res = post_transactional_email(to, subject, body, "prospecting workflow")
        if not res.get("sent"):
            raise RuntimeError(f"No se pudo mandar el mail (HTTP {res.get('status_code')}).")
        return {"summary": summary}

    if t == "send_slack":
        from utils import slack

        text = render_tokens(cur, a["text"], row, obj)
        from prospecting.rules import slack_channel_id

        channel = slack_channel_id(a.get("channel")) or None
        if test:
            text = f"[TEST] {text}"
            channel = TEST_SLACK_CHANNEL
        mention, who = _slack_mention(cur, a.get("mention_field"), row, obj, test)
        summary = f"Slack{(' a ' + channel) if channel else ''}{(' mencionando a ' + who) if who else ''}: {text}"
        if ctx.dry:
            return {"summary": summary}
        # La mención va DESPUÉS de esc(): `<@U…>` es mrkdwn y esc() le escaparía el `<`.
        mrkdwn = (mention + " " if mention else "") + slack.esc(text)
        blocks = [{"type": "section", "text": {"type": "mrkdwn", "text": mrkdwn}}]
        res = slack.post_blocks(blocks, text, channel_override=channel)
        if not res.get("sent"):
            # No levanta (2026-11-24, decisión de la owner): un Slack que no llega quedaba como
            # inscripción «failed» y el ROLLBACK del tick deshacía lo que el workflow ya había
            # hecho en esa corrida (p. ej. el Lead Life). Ahora queda como paso en error y sigue.
            return {"summary": f"Slack NO llegó{(' a ' + channel) if channel else ''}: "
                               f"{slack_error_text(res.get('error'), channel)}", "ok": False}
        return {"summary": summary}

    if t == "webhook":
        url = a["url"].strip()
        if test or ctx.dry:
            return {"summary": f"Webhook a {url}" + (" — simulado (registro dummy), no se mandó." if test else "")}
        payload = {
            "workflow": {"id": ctx.wf.get("id"), "name": ctx.wf.get("name"), "object": obj},
            obj: {k: _plain(v) for k, v in row.items() if k != "raw_payload"},
        }
        r = requests.post(url, json=payload, timeout=10)
        if r.status_code >= 400:
            raise RuntimeError(f"El webhook respondió {r.status_code}.")
        return {"summary": f"Webhook a {url}: respondió {r.status_code}."}

    if t == "sheets_append":
        return _sheets_append(cur, a, row, ctx, test)

    # ---- IA ---------------------------------------------------------------- #
    if t == "ask_ai":
        prompt = render_tokens(cur, a["prompt"], row, obj)
        as_note = a.get("field") == "__note__"
        if ctx.dry:
            return {"summary": describe_action(obj, a) + " (en la prueba no se llama a la IA)."}
        answer = ask_ai(prompt)
        if as_note:
            answer = answer[:AI_MAX_ANSWER]
            store.log_event(cur, _company_id_of(obj, row), ctx.source, ctx.actor, "__note__", None, f"IA: {answer}",
                            contact_id=row["id"] if obj == "contact" else None)
            return {"summary": f"Nota de la IA: {answer[:140]}{'…' if len(answer) > 140 else ''}"}
        target, field, _cross = resolve(obj, a["field"])
        if target != obj and row.get("company_id") is None:
            return {"summary": f"La IA respondió, pero {_NO_COMPANY}"}
        limit = AI_MAX_ANSWER if field["type"] == "longtext" else 500
        answer = answer[:limit]
        company_row = None
        if target != obj:
            company_row = load_company(cur, _company_id_of(obj, row))
        holder = company_row if target != obj else row
        old = holder.get(field["key"]) if holder else None
        label_key = field["key"] if target == obj else f"company.{field['key']}"
        summary = f"La IA respondió y se guardó en {field['label']}: {answer[:140]}{'…' if len(answer) > 140 else ''}"
        if _same(old, answer):
            return {"summary": summary + " — ya estaba así, sin cambios."}
        _apply_edit(cur, ctx, row, target, field["key"], answer)
        return {"summary": summary, "changes": {label_key: {"from": _plain(old), "to": answer}}}

    # ---- Crear registro (contacto de la empresa) -------------------------- #
    if t == "create_contact":
        from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY

        data = {}
        for item in a.get("values") or []:
            f = CONTACT_FIELDS_BY_KEY[item["field"]]
            v = item.get("value")
            if isinstance(v, str) and f["type"] in ("text", "longtext", "url", "email", "phone"):
                v = render_tokens(cur, v, row, obj).strip()
                if not v:
                    continue
            data[item["field"]] = v
        name = " ".join(str(data[k]) for k in ("first_name", "last_name") if data.get(k)) or data.get("email") or "sin nombre"
        summary = f"Crea el contacto «{name}» en {row.get('name')}"
        if ctx.dry:
            return {"summary": summary}
        try:
            created = store.create_contact(cur, row["id"], data, ctx.actor, source=ctx.source)
        except ValueError as exc:
            raise RuntimeError(f"No se pudo crear el contacto: {exc}") from exc
        emit_event(cur, "contact", created["id"], "created", created.pop("_changes", []), ctx.now, ctx.actor)
        return {"summary": summary + f" (#{created['id']})"}

    # ---- Crear registro (negocio) ----------------------------------------- #
    if t == "create_deal":
        return _create_deal(cur, a, row, ctx, test)

    # ---- Otros workflows -------------------------------------------------- #
    if t in ("enroll_workflow", "unenroll_workflow"):
        from prospecting.workflows import get_workflow

        other = get_workflow(cur, parse_int(a["workflow_id"]))
        if other is None:
            raise RuntimeError("El workflow de destino ya no existe.")
        oobj = obj_of(other)
        # Entre objetos distintos: un contacto lleva a su empresa; una empresa, a sus contactos.
        if oobj == obj:
            targets = [row["id"]]
        elif oobj == "company":
            if row.get("company_id") is None:
                return {"summary": f"«{other['name']}» es de empresas y {_NO_COMPANY}"}
            targets = [row["company_id"]]
        else:
            targets = [c["id"] for c in store.company_contacts(cur, row["id"])]
        if t == "enroll_workflow":
            if ctx.dry:
                return {"summary": f"Inscribe en «{other['name']}»."}
            n = sum(1 for rid in targets if enroll(cur, other, rid, ctx.source, ctx.now, ctx.actor))
            return {"summary": f"Inscripto en «{other['name']}»." if n else f"Ya estaba en «{other['name']}» (o no se reinscribe)."}
        if ctx.dry:
            return {"summary": f"Saca de «{other['name']}»."}
        n = sum(unenroll_record(cur, other, rid, ctx.now, f"Sacado por el workflow #{ctx.wf.get('id')}") for rid in targets)
        return {"summary": f"Sacado de «{other['name']}»." if n else f"No estaba en «{other['name']}»."}

    raise RuntimeError(f"Acción desconocida: {t}")


# --------------------------------------------------------------------------- #
# Helpers de las acciones con servicios externos
# --------------------------------------------------------------------------- #
def format_phone(value, country: str | None) -> tuple:
    """(número en formato internacional, problema). Con problema != None el número no
    es válido y el valor nuevo es el mismo de antes."""
    import phonenumbers

    raw = str(value or "").strip()
    if not raw:
        return value, "vacío"
    try:
        num = phonenumbers.parse(raw, (country or "AR").upper())
    except phonenumbers.NumberParseException:
        return value, "no se pudo leer"
    if not phonenumbers.is_valid_number(num):
        return value, "no existe ese número"
    return phonenumbers.format_number(num, phonenumbers.PhoneNumberFormat.INTERNATIONAL), None


def ask_ai(prompt: str) -> str:
    import openai

    try:
        r = openai.chat.completions.create(
            model=AI_MODEL,
            temperature=0,
            max_tokens=600,
            messages=[
                {"role": "system", "content": (
                    "Sos un asistente de prospección B2B de Vintti. Respondé en una o pocas "
                    "frases, sin saludos ni explicaciones, sólo lo que se pide.")},
                {"role": "user", "content": prompt},
            ],
            timeout=40,
        )
    except Exception as exc:  # cuota agotada = no reintentar; cualquier otro, error del paso
        code = getattr(exc, "code", None)
        if code == "insufficient_quota":
            raise RuntimeError("La IA no respondió: se terminó el saldo de OpenAI del mes.") from exc
        raise RuntimeError(f"La IA no respondió: {exc}") from exc
    answer = ((r.choices[0].message.content if r.choices else "") or "").strip()
    if not answer:
        raise RuntimeError("La IA devolvió una respuesta vacía.")
    return answer


def sheets_service_account() -> str | None:
    """El mail con el que hay que compartir el Sheet (para mostrarlo en el editor)."""
    try:
        from utils.sheets_utils import sheets_credentials

        return sheets_credentials().service_account_email
    except Exception:
        return None


def _create_deal(cur, a: dict, row: dict, ctx: Ctx, test: bool) -> dict:
    """Negocio nuevo asociado al registro: en un contacto, el contacto y su empresa; en una
    empresa, la empresa. No pasa por deal_to_hub (eso corre al mover de etapa, como siempre).
    Crea uno por ejecución aunque ya haya otro abierto (decisión de la owner, igual que HubSpot)."""
    from prospecting import deals

    obj = ctx.obj
    name = render_tokens(cur, a.get("name") or "", row, obj).strip()
    if not name:
        raise RuntimeError("El nombre del negocio quedó vacío (¿falta la propiedad que usa?).")
    data = {"name": name[:255], "pipeline_key": a["pipeline_key"], "stage_key": a["stage_key"]}
    if a.get("owner_email"):
        data["owner_email"] = a["owner_email"]
    for item in a.get("values") or []:
        f = OBJECTS["deal"]["fields"][item["field"]]
        v = item.get("value")
        if isinstance(v, str) and f["type"] in ("text", "longtext", "url", "email", "phone"):
            v = render_tokens(cur, v, row, obj).strip()
            if not v:
                continue
        data[item["field"]] = v
    company_id = _company_id_of(obj, row)
    if company_id is not None:
        data["company_id"] = company_id
    if obj == "contact":
        data["contact_ids"] = [row["id"]]
    owner = _user_name(cur, a.get("owner_email")) if a.get("owner_email") else "sin dueño"
    st = deals._stage(cur, a["pipeline_key"], a["stage_key"]) or {}
    where = f"{st.get('label') or a['stage_key']} ({st.get('pipeline_label') or a['pipeline_key']})"
    summary = f"Crea el negocio «{name}» en {where} para {owner}"
    if ctx.dry:
        return {"summary": summary}
    try:
        deal = deals.create_deal(cur, data, ctx.actor, source=ctx.source, is_dummy=test, check_required=False)
    except (ValueError, LookupError) as exc:
        raise RuntimeError(f"No se pudo crear el negocio: {exc}") from exc
    return {"summary": summary + f" (#{deal['id']})"}


def _sheets_append(cur, a: dict, row: dict, ctx: Ctx, test: bool) -> dict:
    obj = ctx.obj
    values, company = [], None
    for c in a.get("columns") or []:
        if c.get("field"):
            target, f, cross = resolve(obj, c["field"])
            src = row
            if cross:
                if company is None:
                    company = load_company(cur, _company_id_of(obj, row)) or {}
                src = company
            values.append(_token_text(f, src.get(f["key"]), cur))
        else:
            values.append(render_tokens(cur, c.get("text") or "", row, obj))
    sheet = (a.get("sheet") or "").strip()
    summary = f"Fila en «{sheet}»: " + " | ".join(v[:40] for v in values)
    if ctx.dry or test:
        return {"summary": summary + (" — simulado (registro dummy), no se escribió." if test and not ctx.dry else "")}
    from utils.sheets_utils import a1_quote, sheets_service

    try:
        sheets_service().spreadsheets().values().append(
            spreadsheetId=sheet_id_of(a["spreadsheet"]),
            range=f"{a1_quote(sheet)}!A1",
            valueInputOption="USER_ENTERED",
            insertDataOption="INSERT_ROWS",
            body={"values": [values]},
        ).execute()
    except Exception as exc:
        msg = str(exc)
        if "403" in msg or "PERMISSION_DENIED" in msg:
            msg = f"el Sheet no está compartido con {sheets_service_account() or 'la service account'} como editor"
        elif "Unable to parse range" in msg:
            msg = f"no existe la pestaña «{sheet}»"
        raise RuntimeError(f"No se pudo escribir en Google Sheets: {msg}") from exc
    return {"summary": summary}


# --------------------------------------------------------------------------- #
# Esperas y ramas
# --------------------------------------------------------------------------- #
def describe_delay(obj: str, d: dict) -> str:
    k = d.get("kind")
    if k == "duration":
        parts = [(parse_int(d.get("days") or 0), "día"), (parse_int(d.get("hours") or 0), "hora"),
                 (parse_int(d.get("minutes") or 0), "minuto")]
        return "Espera " + " y ".join(f"{n} {w}{'s' if n != 1 else ''}" for n, w in parts if n)
    if k == "until_date":
        return f"Espera hasta el {d.get('date')}" + (f" a las {d['time']}" if d.get("time") else "")
    if k == "until_property":
        off = parse_int(d.get("offset_days") or 0)
        rel = f" {'+' if off >= 0 else '−'} {abs(off)} días" if off else ""
        return f"Espera hasta {field_label(obj, d.get('field'))}{rel}" + (f" a las {d['time']}" if d.get("time") else "")
    if k == "until_weekday":
        names = ", ".join(WEEKDAYS[parse_int(x)] for x in sorted(d.get("days") or []))
        return f"Espera hasta el próximo {names} a las {d.get('time')}"
    if k == "until_time":
        return f"Espera hasta las {d.get('time')}"
    if k == "until_condition":
        return f"Espera hasta que se cumpla la condición (máximo {d.get('max_days')} días)"
    return DELAYS.get(k, {}).get("label", "Espera")


def _value_of(cur, obj: str, row: dict, key: str):
    target, field, cross = resolve(obj, key)
    if not field:
        return None
    if cross and target == "company":
        comp = load_company(cur, row["company_id"])
        return comp.get(field["key"]) if comp else None
    return row.get(field["key"])


def compute_wake(cur, obj: str, d: dict, now: datetime, row: dict) -> datetime | None:
    k = d["kind"]
    loc = local(now)
    if k == "duration":
        return now + timedelta(days=parse_int(d.get("days") or 0), hours=parse_int(d.get("hours") or 0),
                               minutes=parse_int(d.get("minutes") or 0))
    if k == "until_date":
        return _at_local(parse_date(d["date"]), d.get("time"))
    if k == "until_property":
        raw = _value_of(cur, obj, row, d["field"])
        base = parse_datetime(raw).astimezone(TZ).date() if isinstance(raw, str) and "T" in raw else parse_date(raw)
        if base is None:
            return None
        return _at_local(base + timedelta(days=parse_int(d.get("offset_days") or 0)), d.get("time") or "09:00")
    if k == "until_weekday":
        days = {parse_int(x) for x in d["days"]}
        for add in range(0, 8):
            day = loc.date() + timedelta(days=add)
            if day.weekday() in days:
                slot = _at_local(day, d["time"])
                if slot > now:
                    return slot
        return None
    if k == "until_time":
        slot = _at_local(loc.date(), d["time"])
        return slot if slot > now else _at_local(loc.date() + timedelta(days=1), d["time"])
    return None


def describe_branch(obj: str, b: dict) -> list[str]:
    """Etiqueta de cada salida: [rama1, rama2, ..., "si no"]."""
    k = b.get("kind")
    labels = []
    for p in b.get("paths") or []:
        if k == "value":
            labels.append(f"{field_label(obj, b.get('field'))} es {' o '.join(map(str, p.get('values') or []))}")
        elif k == "random":
            labels.append(f"{p.get('pct')}%")
        else:
            labels.append(p.get("label") or "Rama")
    if k != "random":
        labels.append("Ninguna de las anteriores")
    return labels


def choose_branch(cur, obj: str, b: dict, row: dict, now: datetime, history=None, sim_company=None) -> tuple:
    """(índice, next) de la rama que toma el registro. El índice len(paths) = "si no"."""
    paths = b.get("paths") or []
    k = b["kind"]
    if k == "random":
        roll = random.uniform(0, 100)
        acc = 0
        for i, p in enumerate(paths):
            acc += parse_int(p.get("pct")) or 0
            if roll < acc:
                return i, p.get("next")
        return len(paths) - 1, paths[-1].get("next")
    for i, p in enumerate(paths):
        if k == "value":
            target, field, cross = resolve(obj, b["field"])
            val = (sim_company or {}).get(field["key"]) if (cross and sim_company) else _value_of(cur, obj, row, b["field"])
            if val in (p.get("values") or []):
                return i, p.get("next")
        elif _row_matches(cur, p.get("conditions"), row, now, obj, history):
            return i, p.get("next")
    return len(paths), b.get("else_next")


# --------------------------------------------------------------------------- #
# Avance de una inscripción
# --------------------------------------------------------------------------- #
def _set_waiting(cur, enr_id: int, node, wake: datetime, deadline=None) -> None:
    cur.execute(
        """
        UPDATE prospect_wf_enrollments
           SET status = 'waiting', current_node = %s, wake_at = %s, wait_deadline = %s
         WHERE id = %s
        """,
        (node, wake, deadline, enr_id),
    )


def _record_id(obj: str, enr: dict) -> int:
    return enr["contact_id"] if obj == "contact" else enr["company_id"]


def run_enrollment(cur, enr: dict, wf: dict, now: datetime, actor: str | None) -> str:
    """Avanza una inscripción hasta una espera o el final. Devuelve el estado final."""
    obj = obj_of(wf)
    nodes = wf["steps"].get("nodes") or {}
    order = number_nodes(wf["steps"])
    settings = wf.get("settings") or {}
    node_id = enr["current_node"]
    deadline = enr.get("wait_deadline")
    eid = enr["id"]
    rid = _record_id(obj, enr)
    cur.execute("UPDATE prospect_wf_enrollments SET status = 'active' WHERE id = %s", (eid,))
    for _ in range(MAX_STEPS_PER_RUN):
        if node_id is None or node_id not in nodes:
            _close(cur, eid, "completed", "Terminó el workflow", now)
            return "completed"
        node = nodes[node_id]
        n = order.get(node_id, "?")
        t = node["type"]
        if t == "action":
            allowed = next_allowed(settings, now)
            if allowed > now:
                _set_waiting(cur, eid, node_id, allowed)
                _log(cur, eid, node_id, "paused",
                     f"Paso {n}: fuera de horario, sigue el {local(allowed).strftime('%d/%m %H:%M')}", now)
                return "waiting"
            row = load_record(cur, obj, rid, lock=True)
            if row is None:
                _close(cur, eid, "unenrolled", "El registro se borró", now)
                return "unenrolled"
            res = run_action(cur, node["action"], row, Ctx(wf, node_id, now, actor, dry=False))
            _log(cur, eid, node_id, "action", f"Paso {n}: {res['summary']}", now, detail=res.get("changes"),
                 ok=res.get("ok", True))
            node_id = node.get("next")
            continue
        if t == "delay":
            d = node["delay"]
            row = load_record(cur, obj, rid)
            if row is None:
                _close(cur, eid, "unenrolled", "El registro se borró", now)
                return "unenrolled"
            if d["kind"] == "until_condition":
                if deadline is None:
                    deadline = now + timedelta(days=parse_int(d.get("max_days")) or 1)
                    _log(cur, eid, node_id, "delay", f"Paso {n}: {describe_delay(obj, d)}", now)
                if _row_matches(cur, d.get("conditions"), row, now, obj):
                    _log(cur, eid, node_id, "wake", f"Paso {n}: se cumplió la condición, sigue", now)
                elif now >= deadline:
                    _log(cur, eid, node_id, "wake", f"Paso {n}: se venció la espera sin cumplirse, sigue", now)
                else:
                    _set_waiting(cur, eid, node_id, min(deadline, now + timedelta(hours=1)), deadline)
                    return "waiting"
                deadline = None
                cur.execute("UPDATE prospect_wf_enrollments SET wait_deadline = NULL WHERE id = %s", (eid,))
                node_id = node.get("next")
                continue
            wake = compute_wake(cur, obj, d, now, row)
            if wake is None or wake <= now:
                why = "la propiedad está vacía" if wake is None else "la fecha ya pasó"
                _log(cur, eid, node_id, "delay", f"Paso {n}: {describe_delay(obj, d)} — no espera ({why})", now)
                node_id = node.get("next")
                continue
            _set_waiting(cur, eid, node.get("next"), wake)
            _log(cur, eid, node_id, "delay",
                 f"Paso {n}: {describe_delay(obj, d)} — sigue el {local(wake).strftime('%d/%m/%Y %H:%M')}", now)
            return "waiting"
        if t == "branch":
            row = load_record(cur, obj, rid)
            if row is None:
                _close(cur, eid, "unenrolled", "El registro se borró", now)
                return "unenrolled"
            b = node["branch"]
            idx, nxt = choose_branch(cur, obj, b, row, now)
            _log(cur, eid, node_id, "branch", f"Paso {n}: va por la rama «{describe_branch(obj, b)[idx]}»", now)
            node_id = nxt
            continue
        raise RuntimeError(f"Paso {n}: tipo desconocido")
    _close(cur, eid, "failed",
           f"Se cortó: más de {MAX_STEPS_PER_RUN} pasos seguidos (¿un «ir a» que vuelve sin espera?)", now,
           error="loop")
    return "failed"


# --------------------------------------------------------------------------- #
# tick
# --------------------------------------------------------------------------- #
def _close_by_conditions(cur, wfs: dict, now: datetime, dummy_only: bool, company_id, contact_ids=None) -> int:
    closed = 0
    for wf in wfs.values():
        goal, unen = wf.get("goal"), wf.get("unenroll")
        by_trigger = (wf.get("settings") or {}).get("unenroll_if_not_matching") and wf["trigger"]["type"] == "filter"
        if not (has_conditions(goal) or has_conditions(unen) or by_trigger):
            continue
        obj = obj_of(wf)
        col = _rec_col(obj)
        params = [wf["id"]]
        extra = ""
        if dummy_only:
            extra += " AND COALESCE(ct.is_dummy, c.is_dummy)"
        sc, p = _enr_scope_sql(company_id, contact_ids)
        extra += "".join(" AND " + x for x in sc)
        params += p
        # LEFT JOIN: las inscripciones de un contacto sin empresa no tienen company_id.
        cur.execute(
            f"""
            SELECT e.id, e.{col} AS rid FROM prospect_wf_enrollments e
              LEFT JOIN prospect_contacts ct ON ct.id = e.contact_id
              LEFT JOIN prospect_companies c ON c.id = e.company_id
             WHERE e.status IN ('active', 'waiting') AND e.workflow_id = %s {extra}
            """,
            params,
        )
        rows = cur.fetchall()
        if not rows:
            continue
        history = load_history(cur, {r["rid"] for r in rows}, obj)
        for r in rows:
            row = load_record(cur, obj, r["rid"])
            if row is None:
                continue
            h = history.get(r["rid"], {})
            if has_conditions(goal) and _row_matches(cur, goal, row, now, obj, h):
                _close(cur, r["id"], "goal_met", "Cumplió la meta", now)
            elif has_conditions(unen) and _row_matches(cur, unen, row, now, obj, h):
                _close(cur, r["id"], "unenrolled", "Cumplió el criterio de desinscripción", now)
            elif by_trigger and not _row_matches(cur, wf["trigger"]["conditions"], row, now, obj, h):
                _close(cur, r["id"], "unenrolled", "Dejó de cumplir el disparador", now)
            else:
                continue
            closed += 1
    return closed


def advance(cur, now: datetime, dummy_only: bool, company_id=None, workflow_ids=None, actor=None,
            include_disabled: bool = False, contact_ids=None) -> dict:
    from prospecting.workflows import get_workflow

    outer, cur = cur, batched(cur)
    stats = {"advanced": 0, "completed": 0, "failed": 0}
    for _ in range(3):  # una acción puede inscribir en otro workflow: otra pasada
        where, params = [], [now]
        if dummy_only:
            where.append("COALESCE(ct.is_dummy, c.is_dummy)")
        sc, p = _enr_scope_sql(company_id, contact_ids)
        where += sc
        params += p
        if workflow_ids:
            where.append("e.workflow_id = ANY(%s)")
            params.append(list(workflow_ids))
        if not include_disabled:
            where.append("w.enabled")
        # Al instante (una empresa recién editada): las esperas "hasta que se cumpla
        # algo" se revisan ya, sin aguardar a su próxima revisión horaria.
        wait_cond = "OR e.wait_deadline IS NOT NULL" if (company_id is not None or contact_ids is not None) else ""
        cur.execute(
            f"""
            SELECT e.* FROM prospect_wf_enrollments e
              LEFT JOIN prospect_contacts ct ON ct.id = e.contact_id
              LEFT JOIN prospect_companies c ON c.id = e.company_id
              JOIN prospect_workflows w ON w.id = e.workflow_id
             WHERE e.status IN ('active', 'waiting')
               AND (e.wake_at IS NULL OR e.wake_at <= %s {wait_cond})
               {''.join(' AND ' + x for x in where)}
             ORDER BY e.id
             FOR UPDATE OF e SKIP LOCKED
            """,
            params,
        )
        due = [dict(r) for r in cur.fetchall()]
        if not due:
            break
        cache: dict = {}
        for enr in due:
            wf = cache.get(enr["workflow_id"]) or get_workflow(cur, enr["workflow_id"])
            cache[enr["workflow_id"]] = wf
            cur.execute("SAVEPOINT wf_enr")
            try:
                status = run_enrollment(cur, enr, wf, now, actor)
                cur.execute("RELEASE SAVEPOINT wf_enr")
            except Exception as exc:  # una inscripción rota no frena a las demás
                logging.exception("prospecting workflow %s, inscripción %s", enr["workflow_id"], enr["id"])
                cur.execute("ROLLBACK TO SAVEPOINT wf_enr")
                _close(cur, enr["id"], "failed", f"Error: {exc}", now, error=str(exc)[:500])
                status = "failed"
            stats["advanced"] += 1
            if status in stats:
                stats[status] += 1
    if outer is not cur:
        cur.flush()  # el que llamó sigue con su cursor: que no quede nada pendiente
    return stats


def tick(cur, now: datetime | None = None, automatic: bool = True, company_id: int | None = None,
         dummy_only: bool = False, actor: str | None = None, contact_ids=None) -> dict:
    """Sin `company_id` ni `contact_ids` = corrida global (cron). Con alguno, sólo esas
    empresas (y sus contactos) y/o esos contactos — los contactos SIN empresa sólo se
    alcanzan por `contact_ids`. Un `company_id` vacío o lleno de None no se vuelve global."""
    from prospecting.workflows import list_enabled

    now = now or utcnow()
    dummy_only = _dummy_only(automatic, dummy_only)
    if _SILENT.get():
        return {"now": now.isoformat(), "dummy_only": dummy_only, "enrolled": 0, "closed": 0,
                "advanced": 0, "completed": 0, "failed": 0, "silenced": True}
    if isinstance(company_id, (list, tuple, set)):
        company_id = [c for c in company_id if c is not None] or None
        if company_id is None and contact_ids is None:
            return {"now": now.isoformat(), "dummy_only": dummy_only, "enrolled": 0, "closed": 0,
                    "advanced": 0, "completed": 0, "failed": 0}
    if contact_ids is not None:
        contact_ids = [c for c in contact_ids if c is not None]
        if not contact_ids:
            contact_ids = None
            if company_id is None:
                return {"now": now.isoformat(), "dummy_only": dummy_only, "enrolled": 0, "closed": 0,
                        "advanced": 0, "completed": 0, "failed": 0}
    wfs = {w["id"]: w for w in enabled_workflows(cur)}
    enrolled = closed = 0
    stats = {"advanced": 0, "completed": 0, "failed": 0}
    scoped = company_id is not None or contact_ids is not None
    # Varias pasadas: un workflow puede escribir el campo que hace cumplir a otro (el 23
    # pone Origin y el 27 pide Origin conocido). Con una sola, el segundo esperaba a la
    # próxima edición o al cron (PRUEBA 2 HUB, 2026-11-06). Sin riesgo de loop: _sync_filter
    # sólo inscribe en la transición no cumple → cumple. El cron global, que revisa todas
    # las tablas, da 2 pasadas; lo que quede lo toma la corrida siguiente.
    for i in range(6 if scoped else 2):
        n = 0
        for wf in wfs.values():
            t = wf["trigger"].get("type")
            if t == "filter":
                n += _sync_filter(cur, wf, now, dummy_only, company_id, actor, contact_ids)
            elif t == "schedule" and not scoped and i == 0:
                n += _fire_schedule(cur, wf, now, dummy_only, actor)
        enrolled += n
        if i > 0 and n == 0:
            break
        closed += _close_by_conditions(cur, wfs, now, dummy_only, company_id, contact_ids) if wfs else 0
        for k, v in advance(cur, now, dummy_only, company_id, actor=actor, contact_ids=contact_ids).items():
            stats[k] = stats.get(k, 0) + v
    return {"now": now.isoformat(), "dummy_only": dummy_only, "enrolled": enrolled, "closed": closed, **stats}


def enroll_now(cur, wf: dict, now: datetime, actor: str | None, dummy_only: bool, record_ids=None) -> dict:
    """«Inscribir las que cumplen ahora» / inscripción manual: inscribe y avanza en el
    momento, aunque el workflow esté apagado (lo pide una persona)."""
    obj = obj_of(wf)
    cur = batched(cur)
    if record_ids is None:
        conds = wf["trigger"].get("conditions")
        ids = matching_ids(cur, conds, now, dummy_only, None, obj) if has_conditions(conds) else []
        source = "trigger"
    else:
        ids = [int(c) for c in record_ids]
        source = "manual"
    new = enroll_many(cur, wf, ids, source, now, actor)
    if wf["trigger"].get("type") == "filter" and record_ids is None:
        snapshot_matches(cur, wf, now, ids)
    stats = advance(cur, now, False, workflow_ids=[wf["id"]], actor=actor, include_disabled=True) if new else {}
    cur.flush()
    return {"enrolled": len(new), "candidates": len(ids), **stats}


# --------------------------------------------------------------------------- #
# Prueba con un registro (no escribe nada)
# --------------------------------------------------------------------------- #
def simulate(cur, wf: dict, record_id: int, now: datetime | None = None) -> dict:
    now = now or utcnow()
    obj = obj_of(wf)
    row = load_record(cur, obj, record_id)
    if row is None:
        raise LookupError(obj)
    history = load_history(cur, [record_id], obj).get(record_id, {})
    rel = related_of(cur, obj, row)
    t = wf["trigger"]
    tt = t.get("type")
    noun = "el contacto" if obj == "contact" else "la empresa"
    cond_ok = matches(t.get("conditions"), row, as_of_of(now), now, history, obj=obj, related=rel)
    if tt == "filter":
        enters = cond_ok
        trigger_note = "Cumple las condiciones de inscripción." if enters else f"Hoy {noun} NO cumple las condiciones de inscripción: no entraría sola."
    elif tt == "manual":
        enters, trigger_note = True, "Inscripción manual: entra cuando alguien la inscribe."
    elif tt == "event":
        enters = cond_ok
        trigger_note = "Entraría cuando ocurra el evento." if cond_ok else "Aunque ocurra el evento, hoy no cumple el filtro extra."
    else:
        enters = cond_ok
        trigger_note = "Entraría en el próximo horario." if cond_ok else "Hoy no cumple el filtro del horario."

    path = []
    order = number_nodes(wf["steps"])
    nodes = wf["steps"].get("nodes") or {}
    node_id = wf["steps"].get("start")
    sim_row = dict(row)
    ctx_holder = {"sim_company": None}
    for _ in range(MAX_STEPS_PER_RUN):
        if node_id is None or node_id not in nodes:
            path.append({"kind": "end", "summary": "Fin del workflow"})
            break
        node = nodes[node_id]
        n = order.get(node_id, "?")
        if node["type"] == "action":
            ctx = Ctx(wf, node_id, now, None, dry=True)
            ctx.sim_company = ctx_holder["sim_company"]
            res = run_action(cur, node["action"], sim_row, ctx)
            ctx_holder["sim_company"] = getattr(ctx, "sim_company", None)
            path.append({"node": node_id, "n": n, "kind": "action", "summary": res["summary"], "changes": res.get("changes")})
            node_id = node.get("next")
        elif node["type"] == "delay":
            path.append({"node": node_id, "n": n, "kind": "delay",
                         "summary": describe_delay(obj, node["delay"]) + " (en la prueba se saltea)"})
            node_id = node.get("next")
        else:
            b = node["branch"]
            idx, nxt = choose_branch(cur, obj, b, sim_row, now, history, ctx_holder["sim_company"])
            label = describe_branch(obj, b)[idx]
            extra = " (al azar: en la corrida real puede tocar otra)" if b["kind"] == "random" else ""
            path.append({"node": node_id, "n": n, "kind": "branch", "summary": f"Va por la rama «{label}»{extra}"})
            node_id = nxt
    else:
        path.append({"kind": "error", "summary": f"Más de {MAX_STEPS_PER_RUN} pasos: hay un loop sin espera."})
    name = row.get("name") if obj == "company" else f"{row.get('name')} ({row.get('company_name') or 'sin empresa'})"
    return {"object": obj, "company": {"id": row["id"], "name": name, "is_dummy": row["is_dummy"]},
            "enters": enters, "trigger_note": trigger_note, "path": path}
