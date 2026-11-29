"""Painel 01 — Intimações judiciais. Tabelas próprias, sem partilha com o administrativo."""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import JSON, Date, DateTime, ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import new_id, utcnow
from claudio.core.db import Base
from claudio.models.enums import JudicialKind, JudicialStatus, TaskStatus


class JudicialIntimation(Base):
    __tablename__ = "judicial_intimations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    source: Mapped[str] = mapped_column(String(60), index=True)  # integração de origem
    external_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    dedupe_hash: Mapped[str] = mapped_column(String(64), unique=True)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    process_number: Mapped[str | None] = mapped_column(String(40), nullable=True, index=True)
    court: Mapped[str | None] = mapped_column(String(120), nullable=True)
    court_unit: Mapped[str | None] = mapped_column(String(200), nullable=True)
    parties: Mapped[list | None] = mapped_column(JSON, nullable=True)
    lawyers: Mapped[list | None] = mapped_column(JSON, nullable=True)
    kind: Mapped[str] = mapped_column(String(24), default=JudicialKind.UNCLASSIFIED, index=True)
    content: Mapped[str] = mapped_column(Text)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    required_action: Mapped[str | None] = mapped_column(Text, nullable=True)
    procedure_item_id: Mapped[str | None] = mapped_column(ForeignKey("knowledge_items.id"), nullable=True)
    responsible: Mapped[str | None] = mapped_column(String(120), nullable=True)
    deadline: Mapped[date | None] = mapped_column(Date, nullable=True, index=True)
    deadline_basis: Mapped[str | None] = mapped_column(Text, nullable=True)
    pending_issues: Mapped[list | None] = mapped_column(JSON, nullable=True)
    status: Mapped[str] = mapped_column(String(32), default=JudicialStatus.NEW, index=True)
    concluded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class JudicialTask(Base):
    __tablename__ = "judicial_tasks"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    intimation_id: Mapped[str] = mapped_column(ForeignKey("judicial_intimations.id"), index=True)
    title: Mapped[str] = mapped_column(String(300))
    responsible: Mapped[str | None] = mapped_column(String(120), nullable=True)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default=TaskStatus.OPEN, index=True)
    external_ref: Mapped[str | None] = mapped_column(String(120), nullable=True)  # id no sistema externo
    operation_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
