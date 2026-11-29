from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import utcnow
from claudio.core.db import Base
from claudio.models.enums import AutonomyPolicy, Sensitivity


class AppSetting(Base):
    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(80), primary_key=True)
    value: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)


class ActionPermission(Base):
    """Catálogo de ações que o Cláudio sabe executar e o que o modo autônomo pode fazer com cada uma.

    Ação fora do catálogo é negada. O catálogo nasce vazio e cresce junto com
    as integrações reais (Fases 7, 8 e 11).
    """

    __tablename__ = "action_permissions"

    action_key: Mapped[str] = mapped_column(String(80), primary_key=True)
    panel: Mapped[str] = mapped_column(String(16), index=True)
    description: Mapped[str] = mapped_column(Text)
    sensitivity: Mapped[str] = mapped_column(String(32), default=Sensitivity.NORMAL)
    autonomy_policy: Mapped[str] = mapped_column(String(8), default=AutonomyPolicy.ASK)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
