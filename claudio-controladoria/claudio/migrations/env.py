"""Ambiente do Alembic. O Cláudio aplica as migrações sozinho ao iniciar."""

from __future__ import annotations

from alembic import context
from sqlalchemy import create_engine, pool

import claudio.models  # noqa: F401 - registra as tabelas
from claudio.core.db import Base

config = context.config
target_metadata = Base.metadata


def run_migrations_online() -> None:
    connection = config.attributes.get("connection")
    if connection is not None:
        _run(connection)
        return
    engine = create_engine(config.get_main_option("sqlalchemy.url"), poolclass=pool.NullPool)
    with engine.connect() as conn:
        _run(conn)
    engine.dispose()


def include_name(name, type_, _parent_names) -> bool:
    """As tabelas da busca textual (FTS5) são criadas por SQL nas migrações, fora dos modelos."""
    return not (type_ == "table" and name is not None and name.startswith("knowledge_fts"))


def _run(connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata, include_name=include_name,
                      render_as_batch=connection.dialect.name == "sqlite", compare_type=True)
    with context.begin_transaction():
        context.run_migrations()


run_migrations_online()
