from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import new_id, utcnow
from claudio.core.db import Base
from claudio.models.enums import ApprovalStatus


class KnowledgeItem(Base):
    """Uma orientação da Controladoria. O texto vive em ``knowledge_versions``."""

    __tablename__ = "knowledge_items"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    code: Mapped[str] = mapped_column(String(40), unique=True)  # identificação estável, ex.: PJ-0012
    title: Mapped[str] = mapped_column(String(300))
    category: Mapped[str] = mapped_column(String(40), index=True)
    scope: Mapped[str] = mapped_column(String(16), index=True)  # judicial | administrative | general
    current_version: Mapped[int] = mapped_column(Integer, default=0)  # 0 = nenhuma versão aprovada
    approval_status: Mapped[str] = mapped_column(String(16), default=ApprovalStatus.PENDING, index=True)
    source: Mapped[str] = mapped_column(String(300))  # de onde veio (arquivo, notebook, autor)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeVersion(Base):
    __tablename__ = "knowledge_versions"
    __table_args__ = (UniqueConstraint("item_id", "version", name="uq_knowledge_version"),)

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    item_id: Mapped[str] = mapped_column(ForeignKey("knowledge_items.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    content: Mapped[str] = mapped_column(Text)
    source: Mapped[str] = mapped_column(String(300))
    change_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    approval_status: Mapped[str] = mapped_column(String(16), default=ApprovalStatus.PENDING)
    proposed_by: Mapped[str | None] = mapped_column(String(120), nullable=True)  # usuário ou "claudio"
    approved_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
