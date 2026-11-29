"""Migrações de esquema e backup do banco.

Ordem ao iniciar: backup do arquivo existente -> migrações -> serviço no ar.
Se uma migração falhar, o backup feito segundos antes está intacto.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory

from claudio.config import Settings
from claudio.core.db import Database

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"


def alembic_config(url: str) -> Config:
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    cfg.set_main_option("sqlalchemy.url", url.replace("%", "%%"))
    return cfg


def current_revision(db: Database) -> str | None:
    """Revisão aplicada no banco; ``None`` se o banco acabou de ser criado."""
    with db.engine.connect() as conn:
        return MigrationContext.configure(conn).get_current_revision()


def pending_migrations(db: Database) -> bool:
    script = ScriptDirectory.from_config(alembic_config(db.url))
    return current_revision(db) != script.get_current_head()


def upgrade(db: Database) -> None:
    cfg = alembic_config(db.url)
    with db.engine.begin() as conn:
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "head")


def backup_sqlite(settings: Settings, label: str = "auto") -> Path | None:
    """Cópia consistente do banco (API de backup do SQLite, segura com o banco em uso)."""
    src = settings.sqlite_path
    if src is None or not src.exists() or src.stat().st_size == 0:
        return None
    settings.backup_dir.mkdir(parents=True, exist_ok=True)
    dest = settings.backup_dir / f"claudio-{datetime.now():%Y%m%d-%H%M%S}-{label}.db"
    source = sqlite3.connect(src)
    try:
        target = sqlite3.connect(dest)
        try:
            source.backup(target)
        finally:
            target.close()
    finally:
        source.close()
    check = sqlite3.connect(dest)
    try:
        ok = check.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    finally:
        check.close()
    if not ok:
        dest.unlink(missing_ok=True)
        raise RuntimeError("O backup do banco não passou na verificação de integridade.")
    backups = sorted(settings.backup_dir.glob("claudio-*.db"))
    for old in backups[: max(0, len(backups) - settings.backup_keep)]:
        old.unlink(missing_ok=True)
    return dest


def prepare_database(settings: Settings, db: Database) -> Path | None:
    """Garante pasta, faz backup se houver migração pendente e aplica as migrações."""
    if settings.sqlite_path is not None:
        settings.sqlite_path.parent.mkdir(parents=True, exist_ok=True)
    backup = None
    if pending_migrations(db):
        if current_revision(db) is not None:  # banco novo não tem o que preservar
            backup = backup_sqlite(settings, "pre-migracao")
        upgrade(db)
    return backup
