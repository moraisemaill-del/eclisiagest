"""Configuração do Cláudio.

Tudo que varia entre instalações entra por variável de ambiente (prefixo
``CLAUDIO_``) ou arquivo ``.env``. Segredos não passam por aqui.
"""

from __future__ import annotations

import os
import sys
from functools import lru_cache
from pathlib import Path

from pydantic import Field, SecretStr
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

    # Motor de inteligência. O endereço padrão é a API oficial da Anthropic; qualquer serviço que fale
    # o mesmo formato (/v1/messages) pode ser usado trocando o endereço, a chave e o modelo.
    brain_base_url: str = "https://api.anthropic.com"
    brain_model: str = "claude-opus-5-5"
    brain_api_key: SecretStr | None = None       # CLAUDIO_BRAIN_API_KEY
    anthropic_api_key: SecretStr | None = None   # CLAUDIO_ANTHROPIC_API_KEY (mesmo efeito)
    brain_auth: str = "bearer"                   # "x-api-key" envia também o cabeçalho antigo
    # Trava de modelo: resposta vinda de outro modelo é descartada; o Cláudio nunca troca de modelo sozinho.
    brain_model_lock: bool = True
    brain_accepted_models: str = ""              # nomes adicionais aceitos como "o mesmo modelo", por vírgula
    brain_max_tokens: int = 8000
    brain_timeout_seconds: float = 120.0
    brain_attempts: int = 3
    brain_max_wait_seconds: float = 30.0
    brain_effort: str | None = None              # só é enviado se definido (nem todo serviço aceita)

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

    @property
    def brain_key(self) -> str | None:
        secret = self.brain_api_key or self.anthropic_api_key
        value = secret.get_secret_value().strip() if secret else ""
        return value or None


@lru_cache
def get_settings() -> Settings:
    return Settings()
