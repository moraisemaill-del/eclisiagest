from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from claudio.core.clock import new_id, utcnow
from claudio.core.db import Base
from claudio.models.enums import ApprovalStatus, ConflictStatus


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
    source_id: Mapped[str | None] = mapped_column(
        ForeignKey("knowledge_sources.id", name="fk_knowledge_items_source_id"), nullable=True, index=True)
    source_section: Mapped[str | None] = mapped_column(String(300), nullable=True)  # seção do documento
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeSource(Base):
    """Documento importado. O mesmo arquivo (mesmo SHA-256) nunca entra duas vezes."""

    __tablename__ = "knowledge_sources"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    filename: Mapped[str] = mapped_column(String(300))
    sha256: Mapped[str] = mapped_column(String(64), unique=True)
    media_type: Mapped[str] = mapped_column(String(40))
    size_bytes: Mapped[int] = mapped_column(Integer)
    text_chars: Mapped[int] = mapped_column(Integer)
    origin_label: Mapped[str | None] = mapped_column(String(300), nullable=True)  # ex.: nome do notebook
    flags: Mapped[list | None] = mapped_column(JSON, nullable=True)
    imported_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    imported_by_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    imported_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeConflict(Base):
    """Duas orientações que não podem valer ao mesmo tempo. Aberto, bloqueia o uso de ambas."""

    __tablename__ = "knowledge_conflicts"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    item_a_id: Mapped[str] = mapped_column(ForeignKey("knowledge_items.id"), index=True)
    item_b_id: Mapped[str] = mapped_column(ForeignKey("knowledge_items.id"), index=True)
    kind: Mapped[str] = mapped_column(String(40))  # mesmo_titulo | conteudo_duplicado | apontado
    description: Mapped[str] = mapped_column(Text)
    detected_by: Mapped[str] = mapped_column(String(120))  # "sistema", "claudio" ou nome do usuário
    status: Mapped[str] = mapped_column(String(16), default=ConflictStatus.OPEN, index=True)
    resolution_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolved_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeVersion(Base):
    __tablename__ = "knowledge_versions"
    __table_args__ = (UniqueConstraint("item_id", "version", name="uq_knowledge_version"),)

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    item_id: Mapped[str] = mapped_column(ForeignKey("knowledge_items.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    content: Mapped[str] = mapped_column(Text)
    content_hash: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    source: Mapped[str] = mapped_column(String(300))
    change_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    approval_status: Mapped[str] = mapped_column(String(16), default=ApprovalStatus.PENDING)
    proposed_by: Mapped[str | None] = mapped_column(String(120), nullable=True)  # usuário ou "claudio"
    approved_by_user_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    decision_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
