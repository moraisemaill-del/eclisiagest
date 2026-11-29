from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, CheckConstraint, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import new_id, utcnow
from claudio.core.db import Base
from claudio.models.enums import Mode


class AutonomyState(Base):
    """Linha única (id=1). É a fonte da verdade do modo operacional.

    ``epoch`` sobe a cada mudança aplicada: uma autorização de autonomia vale
    apenas para o epoch em que foi dada. Desativar e reativar não ressuscita
    o que foi planejado antes.
    """

    __tablename__ = "autonomy_state"
    __table_args__ = (CheckConstraint("id = 1", name="autonomy_state_singleton"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    mode: Mapped[str] = mapped_column(String(16), default=Mode.MANUAL)
    epoch: Mapped[int] = mapped_column(Integer, default=0)
    # Contador tocado sempre que uma operação autônoma é admitida; serve de
    # trava para que "conferir a autorização" e "registrar a operação" sejam atômicos.
    admissions: Mapped[int] = mapped_column(Integer, default=0)
    changed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    changed_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    changed_by_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    origin: Mapped[str] = mapped_column(String(32), default="system_boot")
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    boot_id: Mapped[str | None] = mapped_column(String(32), nullable=True)


class AutonomyEvent(Base):
    """Histórico imutável: toda mudança aplicada e toda tentativa recusada."""

    __tablename__ = "autonomy_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    requested_mode: Mapped[str] = mapped_column(String(16))
    from_mode: Mapped[str] = mapped_column(String(16))
    to_mode: Mapped[str] = mapped_column(String(16))
    outcome: Mapped[str] = mapped_column(String(24), index=True)
    epoch: Mapped[int] = mapped_column(Integer)
    actor_kind: Mapped[str] = mapped_column(String(16))  # user | system | anonymous
    user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    user_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    session_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    origin: Mapped[str] = mapped_column(String(32))
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    detail: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    boot_id: Mapped[str | None] = mapped_column(String(32), nullable=True)


class AutonomyConfirmation(Base):
    """Pedido de ativação aguardando confirmação do mesmo usuário (ex.: voz)."""

    __tablename__ = "autonomy_confirmations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    origin: Mapped[str] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
