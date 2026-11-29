from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import new_id, utcnow
from claudio.core.db import Base
from claudio.models.enums import OpStatus


class Operation(Base):
    """Uma unidade de trabalho com efeito, autônoma ou comandada.

    ``idempotency_key`` é única: a mesma providência nunca é registrada duas vezes.
    """

    __tablename__ = "operations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    idempotency_key: Mapped[str] = mapped_column(String(200), unique=True)
    kind: Mapped[str] = mapped_column(String(80), index=True)  # chave da ação catalogada
    panel: Mapped[str] = mapped_column(String(16), index=True)
    title: Mapped[str] = mapped_column(String(300))
    origin: Mapped[str] = mapped_column(String(16), index=True)  # autonomous | manual
    grant_epoch: Mapped[int | None] = mapped_column(Integer, nullable=True)
    status: Mapped[str] = mapped_column(String(32), default=OpStatus.PLANNED, index=True)
    stop_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    steps_total: Mapped[int] = mapped_column(Integer, default=0)
    steps_done: Mapped[int] = mapped_column(Integer, default=0)
    current_step: Mapped[str | None] = mapped_column(String(200), nullable=True)
    payload: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    result: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    verification: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    status_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    requires_treatment: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    treated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    treated_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    treatment_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    requested_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    authorized_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    authorized_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    boot_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
