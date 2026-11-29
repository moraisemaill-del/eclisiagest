"""Painel 02 — Intimações administrativas. Tabelas próprias, sem partilha com o judicial."""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import JSON, Date, DateTime, ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import new_id, utcnow
from claudio.core.db import Base
from claudio.models.enums import AdministrativeStatus, TaskStatus


class AdministrativeIntimation(Base):
    __tablename__ = "administrative_intimations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    source: Mapped[str] = mapped_column(String(60), index=True)
    external_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    dedupe_hash: Mapped[str] = mapped_column(String(64), unique=True)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    agency: Mapped[str | None] = mapped_column(String(200), nullable=True, index=True)  # órgão
    subject: Mapped[str | None] = mapped_column(String(300), nullable=True)
    classification: Mapped[str | None] = mapped_column(String(80), nullable=True, index=True)
    protocol_number: Mapped[str | None] = mapped_column(String(80), nullable=True, index=True)
    interested_party: Mapped[str | None] = mapped_column(String(200), nullable=True)
    content: Mapped[str] = mapped_column(Text)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    requirements: Mapped[list | None] = mapped_column(JSON, nullable=True)  # exigências
    procedure_item_id: Mapped[str | None] = mapped_column(ForeignKey("knowledge_items.id"), nullable=True)
    responsible: Mapped[str | None] = mapped_column(String(120), nullable=True)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True, index=True)
    due_date_basis: Mapped[str | None] = mapped_column(Text, nullable=True)
    pending_issues: Mapped[list | None] = mapped_column(JSON, nullable=True)
    status: Mapped[str] = mapped_column(String(32), default=AdministrativeStatus.RECEIVED, index=True)
    closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AdministrativeTask(Base):
    __tablename__ = "administrative_tasks"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    intimation_id: Mapped[str] = mapped_column(ForeignKey("administrative_intimations.id"), index=True)
    title: Mapped[str] = mapped_column(String(300))
    responsible: Mapped[str | None] = mapped_column(String(120), nullable=True)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default=TaskStatus.OPEN, index=True)
    external_ref: Mapped[str | None] = mapped_column(String(120), nullable=True)
    operation_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
