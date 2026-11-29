"""Configuração do Cláudio.

Tudo que varia entre instalações entra por variável de ambiente (prefixo
``CLAUDIO_``) ou arquivo ``.env``. Segredos não passam por aqui.
"""

from __future__ import annotations

import os
import sys
from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def default_data_dir() -> Path:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "Claudio"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "claudio"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CLAUDIO_", env_file=".env", extra="ignore")

    data_dir: Path = Field(default_factory=default_data_dir)
    database_url: str | None = None
    host: str = "127.0.0.1"
    port: int = 8765

    # Sessões de usuário
    session_hours: int = 12
    login_max_failures: int = 5
    login_lock_minutes: int = 10

    # Autonomia
    activation_confirmation_seconds: int = 30
    voice_min_confidence: float = 0.80

    # Motor autônomo
    engine_enabled: bool = True
    engine_tick_seconds: float = 5.0

    # Backups automáticos do banco SQLite
    backup_keep: int = 14

    @property
    def db_url(self) -> str:
        if self.database_url:
            return self.database_url
        return f"sqlite:///{(self.data_dir / 'claudio.db').as_posix()}"

    @property
    def is_sqlite(self) -> bool:
        return self.db_url.startswith("sqlite")

    @property
    def sqlite_path(self) -> Path | None:
        if not self.is_sqlite:
            return None
        raw = self.db_url.split("sqlite:///", 1)[-1]
        if raw in ("", ":memory:"):
            return None
        return Path(raw)

    @property
    def backup_dir(self) -> Path:
        return self.data_dir / "backups"


@lru_cache
def get_settings() -> Settings:
    return Settings()
