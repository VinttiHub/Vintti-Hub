# db.py
# R13: credenciales RDS desde variables de entorno (App Runner en prod; backend/.env
# en local). El password NO tiene fallback hardcodeado — el secreto vive solo en la
# env var. Host/puerto/usuario/db (no secretos) mantienen un default por comodidad.
# El password viejo ya fue ROTADO (2026-06-25); quedó en el historial de git pero
# muerto. Pendiente opcional: limpiar el historial (BFG / git filter-repo).
import os
import psycopg2


def get_connection():
    password = os.environ.get("RDS_PASSWORD")
    if not password:
        raise RuntimeError(
            "RDS_PASSWORD no está seteada. Configurala en App Runner (prod) "
            "o en backend/.env (local)."
        )
    return psycopg2.connect(
        host=os.environ.get("RDS_HOST", "vintti-hub-db.ctia0ga4u82m.us-east-2.rds.amazonaws.com"),
        port=os.environ.get("RDS_PORT", "5432"),
        database=os.environ.get("RDS_DB", "postgres"),
        user=os.environ.get("RDS_USER", "adminuser"),
        password=password,
        # Sin esto, un problema de red hacia RDS deja la request colgada hasta que
        # se rinde el navegador (~30-60s): el front muestra spinner eterno y no hay
        # error en los logs. Los statement_timeout/lock_timeout de las rutas no
        # cubren este caso porque corren DESPUÉS de tener la conexión.
        connect_timeout=int(os.environ.get("RDS_CONNECT_TIMEOUT", "10")),
    )


# ---------------------------------------------------------------------------
# users.color (color de equipo: azul / rojo / amarillo)
# ---------------------------------------------------------------------------
# La columna la crea backend/sql/20260828_add_user_color.sql, que se corre a mano.
# NO hacemos el "ALTER TABLE ... ADD COLUMN IF NOT EXISTS" dentro de las rutas de
# lectura: un ADD COLUMN toma ACCESS EXCLUSIVE sobre `users`, y hecho en cada
# request dos llamadas concurrentes terminan deadlockeándose contra
# admin_user_access (una tiene users y quiere aua, la otra al revés).
# Esto sólo consulta el catálogo —lectura barata— y cachea el resultado por proceso.
_USERS_HAS_COLOR = None


def users_has_color(cur) -> bool:
    """True si `users.color` ya existe. Se cachea por proceso."""
    global _USERS_HAS_COLOR
    if _USERS_HAS_COLOR is None:
        cur.execute(
            """
            SELECT 1
              FROM information_schema.columns
             WHERE table_name = 'users' AND column_name = 'color'
             LIMIT 1
            """
        )
        _USERS_HAS_COLOR = cur.fetchone() is not None
    return _USERS_HAS_COLOR


def mark_users_color_present() -> None:
    """Invalida el cache tras crear la columna (lo usa el path de admin)."""
    global _USERS_HAS_COLOR
    _USERS_HAS_COLOR = True


# ---------------------------------------------------------------------------
# Pool de conexiones (2026-12-21)
# ---------------------------------------------------------------------------
# Por qué: el 2026-12-21 la RDS se llenó (max_connections=81, "remaining connection
# slots are reserved...") y el Hub entero quedó caído hasta pausar App Runner. Cada
# request abría una conexión nueva sin límite: un pico (p. ej. Clay mandando un POST
# por fila) abría más de 81.
#
# Qué hace: `get_connection()` sigue teniendo la misma firma y devuelve algo que se usa
# igual que una conexión de psycopg2 (cursor, commit, rollback, autocommit, `with conn`,
# set_session…). Por dentro:
#   * Tope por proceso (RDS_POOL_MAX). Si están todas ocupadas, el pedido ESPERA
#     (hasta RDS_POOL_WAIT s) en vez de abrir otra y llenar la base.
#   * `conn.close()` no corta: limpia la conexión y la deja lista para el próximo.
#     La limpieza (ROLLBACK + DISCARD ALL + set_session por defecto) deshace todo lo
#     que una ruta pudo dejar: sólo lectura (Hirex Ask, digest), autocommit (auditor,
#     comisiones), SET statement_timeout / application_name, locks de sesión
#     (pg_advisory_lock de los syncs de HubSpot) y tablas temporales.
#   * Una conexión que nadie cerró (rutas con `with get_connection() as conn` que no
#     llaman a close) vuelve al pool cuando Python la libera, como antes se cerraba.
#   * Si un hilo YA tiene una conexión y pide otra (helpers que abren la suya), no
#     espera: si no hay lugar abre una extra fuera del tope. Esperar ahí podría
#     trabar a todos los hilos entre sí.
#   * Las conexiones ociosas más de RDS_POOL_IDLE s (o vivas más de RDS_POOL_LIFETIME s)
#     se descartan: la red de AWS corta TCP ociosos y no queremos usar una muerta.
#
# Tope total = procesos × RDS_POOL_MAX × instancias de App Runner. Con `python app.py`
# (1 proceso) el default 12 da 5 × 12 = 60. gunicorn.conf.py baja el default a 4 por
# worker (3 × 4 × 5 = 60). Siempre por debajo de 81, con lugar para DBeaver y crons.
#
# Interruptor: RDS_POOL_DISABLED=1 vuelve al comportamiento anterior (una conexión nueva
# por pedido) sin tocar código.
#
# La función de arriba queda como está (bloque de credenciales intacto) y pasa a ser la
# que abre conexiones reales; `get_connection` se redefine acá abajo.
import threading
import time
from collections import deque

from psycopg2 import extensions as _ext

_raw_connect = get_connection


def _env_num(name, default, cast=int):
    try:
        return cast(os.environ.get(name, default))
    except (TypeError, ValueError):
        return cast(default)


_POOL_DISABLED = os.environ.get("RDS_POOL_DISABLED", "").strip().lower() in ("1", "true", "yes")
_POOL_MAX = max(1, _env_num("RDS_POOL_MAX", 12))
_POOL_WAIT = _env_num("RDS_POOL_WAIT", 20, float)
_POOL_IDLE = _env_num("RDS_POOL_IDLE", 120, float)
_POOL_LIFETIME = _env_num("RDS_POOL_LIFETIME", 1800, float)


class _Pool:
    def __init__(self, size):
        self.pid = os.getpid()
        self.size = size
        self.slots = threading.BoundedSemaphore(size)
        self.lock = threading.Lock()
        self.idle = deque()   # (raw, creado_en, devuelto_en)
        self.held = {}        # thread ident -> conexiones en uso de ese hilo
        # Barrido: sin tráfico nadie pide conexiones y las ociosas quedarían abiertas
        # para siempre en la RDS. Cada 30 s se cierran las que pasaron RDS_POOL_IDLE.
        threading.Thread(target=self._reaper, name="rds-pool-reaper", daemon=True).start()

    def _reaper(self):
        while True:
            time.sleep(30)
            try:
                self.prune()
            except Exception:  # noqa: BLE001 — el barrido nunca tira el proceso
                pass

    def prune(self):
        now = time.monotonic()
        stale = []
        with self.lock:
            keep = deque()
            for item in self.idle:
                raw, created, returned = item
                if raw.closed or now - returned > _POOL_IDLE or now - created > _POOL_LIFETIME:
                    stale.append(raw)
                else:
                    keep.append(item)
            self.idle = keep
        for raw in stale:
            _quiet_close(raw)

    # -- en uso por hilo ----------------------------------------------------
    def _held_add(self, ident, delta):
        with self.lock:
            n = self.held.get(ident, 0) + delta
            if n > 0:
                self.held[ident] = n
            else:
                self.held.pop(ident, None)

    # -- pedir ----------------------------------------------------------------
    def acquire(self):
        ident = threading.get_ident()
        with self.lock:
            nested = self.held.get(ident, 0) > 0
        if nested:
            got = self.slots.acquire(blocking=False)
        else:
            got = self.slots.acquire(timeout=_POOL_WAIT)
            if not got:
                raise psycopg2.OperationalError(
                    "Pool de conexiones a RDS agotado: %d en uso en este proceso hace más de %ss."
                    % (self.size, _POOL_WAIT)
                )
        if not got:
            # Hilo que ya tiene una y pide otra, sin lugar: extra fuera del tope.
            raw = _raw_connect()
            self._held_add(ident, 1)
            return _PooledConnection(raw, self, pooled=False, created=time.monotonic(), owner=ident)
        try:
            raw, created = self._take_idle()
            if raw is None:
                raw, created = _raw_connect(), time.monotonic()
        except BaseException:
            self.slots.release()
            raise
        self._held_add(ident, 1)
        return _PooledConnection(raw, self, pooled=True, created=created, owner=ident)

    def _take_idle(self):
        now = time.monotonic()
        while True:
            with self.lock:
                if not self.idle:
                    return None, None
                raw, created, returned = self.idle.pop()   # la más reciente
            if (raw.closed or now - returned > _POOL_IDLE or now - created > _POOL_LIFETIME):
                _quiet_close(raw)
                continue
            return raw, created

    # -- devolver -------------------------------------------------------------
    def release(self, raw, pooled, created, owner):
        try:
            ok = pooled and _reset(raw)   # las extra fuera del tope se cierran
            if ok and time.monotonic() - created <= _POOL_LIFETIME:
                with self.lock:
                    self.idle.append((raw, created, time.monotonic()))
            else:
                _quiet_close(raw)
        finally:
            self._held_add(owner, -1)
            if pooled:
                self.slots.release()


def _quiet_close(raw):
    try:
        raw.close()
    except Exception:  # noqa: BLE001
        pass


def _reset(raw):
    """Deja la conexión como recién abierta. False = no sirve, hay que cerrarla."""
    try:
        if raw.closed:
            return False
        status = raw.get_transaction_status()
        if status == _ext.TRANSACTION_STATUS_UNKNOWN:
            return False
        if status != _ext.TRANSACTION_STATUS_IDLE:
            raw.rollback()
        raw.autocommit = True
        with raw.cursor() as cur:
            # SET de sesión, locks de sesión (pg_advisory_lock), tablas temporales,
            # LISTEN, prepared statements y cursores WITH HOLD.
            cur.execute("DISCARD ALL")
        raw.set_session(isolation_level="DEFAULT", readonly="DEFAULT",
                        deferrable="DEFAULT", autocommit=False)
        del raw.notices[:]
        return True
    except Exception:  # noqa: BLE001
        return False


class _PooledConnection:
    """Se usa igual que una conexión de psycopg2; `close()` la devuelve al pool."""

    _OWN = ("_raw", "_pool", "_pooled", "_created", "_owner", "_returned")

    def __init__(self, raw, pool, pooled, created, owner):
        object.__setattr__(self, "_raw", raw)
        object.__setattr__(self, "_pool", pool)
        object.__setattr__(self, "_pooled", pooled)
        object.__setattr__(self, "_created", created)
        object.__setattr__(self, "_owner", owner)
        object.__setattr__(self, "_returned", False)

    def _live(self):
        if self._returned:
            # Igual que una conexión cerrada: nunca dejar usar una que ya es de otro.
            raise psycopg2.InterfaceError("connection already closed")
        return self._raw

    def __getattr__(self, name):
        return getattr(self._live(), name)

    def __setattr__(self, name, value):
        if name in self._OWN:
            object.__setattr__(self, name, value)
        else:
            setattr(self._live(), name, value)

    @property
    def closed(self):
        return 1 if self._returned else self._raw.closed

    def close(self):
        if self._returned:
            return
        object.__setattr__(self, "_returned", True)
        self._pool.release(self._raw, self._pooled, self._created, self._owner)

    def __enter__(self):
        self._live().__enter__()
        return self

    def __exit__(self, exc_type, exc, tb):
        # Igual que psycopg2: commit/rollback, NO cierra.
        return self._live().__exit__(exc_type, exc, tb)

    def __del__(self):
        try:
            self.close()
        except Exception:  # noqa: BLE001
            pass


_pool = None
_pool_lock = threading.Lock()


def _get_pool():
    global _pool
    pid = os.getpid()
    if _pool is None or _pool.pid != pid:
        with _pool_lock:
            if _pool is None or _pool.pid != pid:
                # Proceso nuevo (fork de gunicorn): no se reusan sockets del padre.
                _pool = _Pool(_POOL_MAX)
    return _pool


def get_connection():  # noqa: F811 — reemplaza a la de arriba a propósito (ver comentario)
    if _POOL_DISABLED:
        return _raw_connect()
    return _get_pool().acquire()


def pool_stats():
    """Para diagnóstico: conexiones en uso / ociosas en este proceso."""
    if _POOL_DISABLED or _pool is None:
        return {"enabled": not _POOL_DISABLED, "max": _POOL_MAX}
    with _pool.lock:
        idle = len(_pool.idle)
        held = sum(_pool.held.values())
    return {"enabled": True, "max": _POOL_MAX, "in_use": held, "idle": idle, "pid": _pool.pid}
