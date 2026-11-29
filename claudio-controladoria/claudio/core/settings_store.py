"""Preferências persistidas no banco (tabela ``app_settings``)."""

from __future__ import annotations

from typing import Any

from sqlalchemy.orm import Session

from claudio.core.clock import utcnow
from claudio.models.settings import AppSetting

STARTUP_POLICY = "autonomy.startup_policy"
VOICE_ACTIVATION = "autonomy.voice_activation"

VOICE_ACTIVATION_MODES = ("confirm", "allowed", "disabled")
DEFAULTS: dict[str, Any] = {
    STARTUP_POLICY: None,  # sem política: sempre inicia em MANUAL
    VOICE_ACTIVATION: {"mode": "confirm"},
}


def get_setting(session: Session, key: str) -> Any:
    row = session.get(AppSetting, key)
    return row.value if row is not None else DEFAULTS.get(key)


def set_setting(session: Session, key: str, value: Any, user_id: str | None) -> None:
    row = session.get(AppSetting, key)
    if row is None:
        session.add(AppSetting(key=key, value=value, updated_by_user_id=user_id))
    else:
        row.value = value
        row.updated_at = utcnow()
        row.updated_by_user_id = user_id
    session.flush()
