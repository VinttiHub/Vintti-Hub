"""Índice para encontrar una empresa por su LinkedIn (prospecting/company_merge.Finder).

Correr UNA vez antes del deploy (2026-12-23), desde backend/:

    python3 scripts/create_company_dedupe_index.py

CONCURRENTLY: no bloquea la tabla mientras se crea. Se puede repetir sin problema.
"""
import os
import sys

BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BACKEND)

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(BACKEND, ".env"))

from db import get_connection  # noqa: E402
from prospecting.store import LINKEDIN_KEY_SQL  # noqa: E402

NAME = "ix_prospect_companies_linkedin"


def main() -> None:
    conn = get_connection()
    try:
        conn.rollback()
        conn.autocommit = True
        cur = conn.cursor()
        cur.execute("SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass(%s)", (NAME,))
        row = cur.fetchone()
        if row and row[0]:
            print("Ya estaba creado: no hay nada que hacer.")
            return
        if row:  # una corrida anterior se cortó y lo dejó a medias
            cur.execute(f"DROP INDEX CONCURRENTLY {NAME}")
        cur.execute(f"CREATE INDEX CONCURRENTLY {NAME} ON prospect_companies (({LINKEDIN_KEY_SQL}))")
        print("Listo: índice creado.")
    finally:
        conn.autocommit = False
        conn.close()


if __name__ == "__main__":
    main()
