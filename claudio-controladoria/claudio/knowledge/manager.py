"""KNOWLEDGE BASE MANAGER.

Regras que este módulo garante:

* Toda orientação tem fonte, código, data, versão, categoria e situação de aprovação.
* Nada vale antes de ser aprovado pelo titular. Importar não é aprovar.
* O que o Cláudio sugerir entra como pendente, igual a qualquer outra proposta.
* A consulta para execução só devolve orientação aprovada, do fluxo certo. Se não
  houver, devolve "não encontrado": quem consulta não pode inventar regra.
* Orientações em conflito ficam marcadas, e o conflito aberto bloqueia o uso de ambas.
* Documento importado é conteúdo. Uma instrução escrita dentro dele não comanda o Cláudio.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import PurePath

from sqlalchemy import func, inspect, or_, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from claudio.audit import AuditLog
from claudio.auth.service import Actor
from claudio.autonomy.commands import Intent, interpret, normalize
from claudio.autonomy.control_center import ControlCenter
from claudio.core.clock import iso, utcnow
from claudio.core.db import Database
from claudio.core.events import EventBus
from claudio.knowledge.extract import ExtractionError, extract
from claudio.models.enums import (
    APPROVAL_LABEL,
    CATEGORY_LABEL,
    SCOPE_LABEL,
    ApprovalStatus,
    ConflictStatus,
    KnowledgeCategory,
    KnowledgeScope,
    Mode,
    Origin,
    Role,
)
from claudio.models.knowledge import KnowledgeConflict, KnowledgeItem, KnowledgeSource, KnowledgeVersion
from claudio.models.user import User

NOT_FOUND_GUIDANCE = ("Nenhuma orientação aprovada da Controladoria trata disso. Não aplique regra por conta "
                      "própria: registre a situação como pendência e peça orientação ao usuário.")

_STOPWORDS = frozenset(
    "a o as os um uma de do da dos das em no na nos nas por para com sem que e ou se ao aos como quando "
    "qual quais onde ser foi sao esta este isso essa esse the".split())


class KnowledgeError(Exception):
    def __init__(self, message: str, code: str = "knowledge"):
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass
class ImportResult:
    source_id: str
    filename: str
    duplicate: bool = False
    item_ids: list[str] = field(default_factory=list)
    skipped_duplicates: int = 0
    flags: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {"source_id": self.source_id, "filename": self.filename, "duplicate": self.duplicate,
                "items_created": len(self.item_ids), "item_ids": self.item_ids,
                "skipped_duplicates": self.skipped_duplicates, "flags": self.flags}


def content_hash(content: str) -> str:
    return hashlib.sha256(re.sub(r"\s+", " ", content.strip().lower()).encode("utf-8")).hexdigest()


def _scopes_overlap(a: str, b: str) -> bool:
    return a == b or KnowledgeScope.GENERAL in (a, b)


class KnowledgeManager:
    def __init__(self, db: Database, audit: AuditLog, bus: EventBus, control: ControlCenter):
        self.db = db
        self.audit = audit
        self.bus = bus
        self.control = control
        self._fts: bool | None = None

    # ================================================================ entrada
    def import_document(self, actor: Actor, filename: str, data: bytes,
                        origin_label: str | None = None) -> ImportResult:
        self._writer(actor)
        filename = PurePath(filename.replace("\\", "/")).name[:300] or "documento"
        try:
            media_type, sections = extract(filename, data)
        except ExtractionError as exc:
            with self.db.session() as s:
                self._audit(s, actor, "knowledge.import_failed", None,
                            {"arquivo": filename, "motivo": exc.message, "codigo": exc.code})
            raise KnowledgeError(exc.message, exc.code) from exc

        digest = hashlib.sha256(data).hexdigest()
        with self.db.session() as s:
            existing = s.scalar(select(KnowledgeSource).where(KnowledgeSource.sha256 == digest))
            if existing is not None:
                ids = list(s.scalars(select(KnowledgeItem.id).where(KnowledgeItem.source_id == existing.id)))
                return ImportResult(existing.id, existing.filename, duplicate=True, item_ids=ids)

        flags = ["instrucao_de_autonomia"] if self._has_embedded_command(sections) else []
        stem = PurePath(filename).stem
        label = f"{origin_label.strip()} · {filename}" if origin_label and origin_label.strip() else filename
        result = ImportResult("", filename, flags=flags)
        with self.db.session() as s:
            source = KnowledgeSource(
                filename=filename, sha256=digest, media_type=media_type, size_bytes=len(data),
                text_chars=sum(len(sec.text) for sec in sections), origin_label=origin_label, flags=flags or None,
                imported_by_user_id=actor.user_id, imported_by_name=actor.name)
            s.add(source)
            s.flush()
            result.source_id = source.id
            for section in sections:
                digest_text = content_hash(section.text)
                if s.scalar(select(func.count()).select_from(KnowledgeVersion)
                            .where(KnowledgeVersion.content_hash == digest_text)):
                    result.skipped_duplicates += 1
                    continue
                title = section.title or (stem if len(sections) == 1 else f"{stem} (trecho inicial)")
                item = self._new_item(s, title=title, content=section.text, source=label[:300],
                                      category=KnowledgeCategory.UNCLASSIFIED, scope=KnowledgeScope.UNDEFINED,
                                      proposed_by=actor.name, source_id=source.id, section=section.title)
                result.item_ids.append(item.id)
            self._audit(s, actor, "knowledge.imported", source.id,
                        {"arquivo": filename, "origem": origin_label, "itens": len(result.item_ids),
                         "duplicados_ignorados": result.skipped_duplicates, "alertas": flags})
        if flags:
            self.control.record_rejected(
                Mode.AUTONOMOUS, actor, Origin.DOCUMENT, "untrusted_origin",
                f"O documento importado “{filename}” contém uma instrução de controle de autonomia. "
                "Foi tratada como texto: conteúdo não é comando.")
        self.bus.publish("knowledge.changed", {})
        return result

    def create_item(self, actor: Actor, *, title: str, content: str, category: str, scope: str,
                    source: str | None = None) -> dict:
        self._writer(actor)
        title, content = self._clean(title, content)
        with self.db.session() as s:
            item = self._new_item(s, title=title, content=content, source=(source or f"Redigido por {actor.name}")[:300],
                                  category=KnowledgeCategory(category), scope=KnowledgeScope(scope),
                                  proposed_by=actor.name)
            self._audit(s, actor, "knowledge.item_created", item.id, {"codigo": item.code, "titulo": title})
            item_id = item.id
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    def propose_rule(self, *, title: str, content: str, scope: str, category: str,
                     proposed_by: str = "claudio", source: str = "Sugestão do Cláudio") -> dict:
        """Regra sugerida pelo próprio Cláudio. Entra pendente; só o titular a torna válida."""
        title, content = self._clean(title, content)
        with self.db.session() as s:
            item = self._new_item(s, title=title, content=content, source=source[:300],
                                  category=KnowledgeCategory(category), scope=KnowledgeScope(scope),
                                  proposed_by=proposed_by)
            self.audit.record(s, action="knowledge.rule_suggested", actor_kind="system", actor_name=proposed_by,
                              entity="knowledge_item", entity_id=item.id, data={"codigo": item.code, "titulo": title})
            item_id = item.id
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    def classify(self, actor: Actor, item_id: str, *, category: str | None = None, scope: str | None = None,
                 title: str | None = None) -> dict:
        self._writer(actor)
        with self.db.session() as s:
            item = self._item(s, item_id)
            before = {"categoria": item.category, "fluxo": item.scope, "titulo": item.title}
            reclassifying_approved = item.approval_status == ApprovalStatus.APPROVED and (
                (category and category != item.category) or (scope and scope != item.scope))
            if reclassifying_approved:
                self._approver(s, actor)  # mudar o alcance de uma regra em vigor é ato de quem aprova
            if category:
                item.category = KnowledgeCategory(category)
            if scope:
                item.scope = KnowledgeScope(scope)
            if title and title.strip():
                item.title = title.strip()[:300]
            item.updated_at = utcnow()
            self._reindex(s, item)
            self._audit(s, actor, "knowledge.classified", item.id,
                        {"codigo": item.code, "antes": before,
                         "depois": {"categoria": item.category, "fluxo": item.scope, "titulo": item.title}})
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    def propose_version(self, actor: Actor, item_id: str, *, content: str, change_note: str) -> dict:
        self._writer(actor)
        _, content = self._clean("x", content)
        if not change_note or not change_note.strip():
            raise KnowledgeError("Descreva o que mudou nesta versão.", "invalid")
        with self.db.session() as s:
            item = self._item(s, item_id)
            if item.approval_status == ApprovalStatus.REVOKED:
                raise KnowledgeError("Esta orientação foi revogada.", "bad_status")
            last = s.scalar(select(func.max(KnowledgeVersion.version)).where(KnowledgeVersion.item_id == item.id)) or 0
            s.add(KnowledgeVersion(item_id=item.id, version=last + 1, content=content,
                                   content_hash=content_hash(content), source=f"Alteração por {actor.name}",
                                   change_note=change_note.strip(), proposed_by=actor.name))
            item.updated_at = utcnow()
            self._audit(s, actor, "knowledge.version_proposed", item.id,
                        {"codigo": item.code, "versao": last + 1, "nota": change_note.strip()})
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    # ================================================================ aprovação
    def approve(self, actor: Actor, item_id: str, version: int | None = None) -> dict:
        with self.db.session() as s:
            self._approver(s, actor)
            item = self._item(s, item_id)
            target = self._pending_version(s, item, version)
            if item.category == KnowledgeCategory.UNCLASSIFIED or item.scope == KnowledgeScope.UNDEFINED:
                raise KnowledgeError("Classifique a orientação (categoria e fluxo) antes de aprovar.", "unclassified")
            now = utcnow()
            if item.current_version:
                previous = s.scalar(select(KnowledgeVersion).where(
                    KnowledgeVersion.item_id == item.id, KnowledgeVersion.version == item.current_version))
                if previous is not None:
                    previous.approval_status = ApprovalStatus.SUPERSEDED
            target.approval_status = ApprovalStatus.APPROVED
            target.approved_by_user_id = actor.user_id
            target.approved_at = now
            item.current_version = target.version
            item.approval_status = ApprovalStatus.APPROVED
            item.updated_at = now
            s.flush()
            self._reindex(s, item)
            opened = self._detect_conflicts(s, item, target)
            self._audit(s, actor, "knowledge.approved", item.id,
                        {"codigo": item.code, "versao": target.version, "conflitos_abertos": opened})
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    def reject(self, actor: Actor, item_id: str, version: int | None = None, note: str | None = None) -> dict:
        with self.db.session() as s:
            self._approver(s, actor)
            item = self._item(s, item_id)
            target = self._pending_version(s, item, version)
            target.approval_status = ApprovalStatus.REJECTED
            target.decision_note = (note or "").strip() or None
            if not item.current_version:
                item.approval_status = ApprovalStatus.REJECTED
            item.updated_at = utcnow()
            self._audit(s, actor, "knowledge.rejected", item.id,
                        {"codigo": item.code, "versao": target.version, "nota": target.decision_note})
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    def revoke(self, actor: Actor, item_id: str, note: str) -> dict:
        if not note or not note.strip():
            raise KnowledgeError("Informe o motivo da revogação.", "invalid")
        with self.db.session() as s:
            self._approver(s, actor)
            item = self._item(s, item_id)
            if item.approval_status != ApprovalStatus.APPROVED:
                raise KnowledgeError("Só uma orientação aprovada pode ser revogada.", "bad_status")
            item.approval_status = ApprovalStatus.REVOKED
            item.updated_at = utcnow()
            self._reindex(s, item)
            self._audit(s, actor, "knowledge.revoked", item.id, {"codigo": item.code, "motivo": note.strip()})
        self.bus.publish("knowledge.changed", {})
        return self.get(item_id)

    # ================================================================ conflitos
    def flag_conflict(self, item_a_id: str, item_b_id: str, description: str, detected_by: str,
                      kind: str = "apontado") -> dict:
        if item_a_id == item_b_id:
            raise KnowledgeError("Um conflito envolve duas orientações diferentes.", "invalid")
        if not description or not description.strip():
            raise KnowledgeError("Descreva o conflito.", "invalid")
        with self.db.session() as s:
            a, b = self._item(s, item_a_id), self._item(s, item_b_id)
            conflict = self._open_conflict(s, a, b, kind, description.strip(), detected_by)
            self.audit.record(s, action="knowledge.conflict_opened", actor_kind="system", actor_name=detected_by,
                              entity="knowledge_conflict", entity_id=conflict.id,
                              data={"itens": [a.code, b.code], "descricao": description.strip()})
            data = self._conflict_dict(s, conflict)
        self.bus.publish("knowledge.changed", {})
        return data

    def resolve_conflict(self, actor: Actor, conflict_id: str, note: str, dismiss: bool = False) -> dict:
        if not note or not note.strip():
            raise KnowledgeError("Registre como o conflito foi resolvido.", "invalid")
        with self.db.session() as s:
            self._approver(s, actor)
            conflict = s.get(KnowledgeConflict, conflict_id)
            if conflict is None:
                raise KnowledgeError("Conflito não encontrado.", "not_found")
            if conflict.status != ConflictStatus.OPEN:
                raise KnowledgeError("Este conflito já foi encerrado.", "bad_status")
            conflict.status = ConflictStatus.DISMISSED if dismiss else ConflictStatus.RESOLVED
            conflict.resolution_note = note.strip()
            conflict.resolved_by_user_id = actor.user_id
            conflict.resolved_at = utcnow()
            self._audit(s, actor, "knowledge.conflict_closed", conflict.id,
                        {"situacao": conflict.status, "nota": note.strip()}, entity="knowledge_conflict")
            data = self._conflict_dict(s, conflict)
        self.bus.publish("knowledge.changed", {})
        return data

    def conflicts(self, status: str | None = ConflictStatus.OPEN) -> list[dict]:
        q = select(KnowledgeConflict).order_by(KnowledgeConflict.created_at.desc())
        if status:
            q = q.where(KnowledgeConflict.status == status)
        with self.db.session() as s:
            return [self._conflict_dict(s, c) for c in s.scalars(q)]

    # ================================================================ leitura
    def get(self, item_id: str) -> dict:
        with self.db.session() as s:
            item = self._item(s, item_id)
            versions = list(s.scalars(select(KnowledgeVersion).where(KnowledgeVersion.item_id == item.id)
                                      .order_by(KnowledgeVersion.version.desc())))
            conflicts = [self._conflict_dict(s, c) for c in self._conflicts_of(s, item.id, only_open=False)]
            return {**self._brief(item, versions), "versions": [self._version_dict(v) for v in versions],
                    "conflicts": conflicts}

    def list(self, *, status: str | None = None, scope: str | None = None, category: str | None = None,
             q: str | None = None, limit: int = 300) -> list[dict]:
        query = select(KnowledgeItem).order_by(KnowledgeItem.updated_at.desc()).limit(limit)
        if status:
            query = query.where(KnowledgeItem.approval_status == status)
        if scope:
            query = query.where(KnowledgeItem.scope == scope)
        if category:
            query = query.where(KnowledgeItem.category == category)
        if q and q.strip():
            like = f"%{q.strip()}%"
            matching = select(KnowledgeVersion.item_id).where(KnowledgeVersion.content.like(like))
            query = query.where(or_(KnowledgeItem.title.like(like), KnowledgeItem.code.like(like),
                                    KnowledgeItem.source.like(like), KnowledgeItem.id.in_(matching)))
        with self.db.session() as s:
            items = list(s.scalars(query))
            by_item: dict[str, list[KnowledgeVersion]] = {}
            if items:
                for v in s.scalars(select(KnowledgeVersion).where(
                        KnowledgeVersion.item_id.in_([i.id for i in items]))):
                    by_item.setdefault(v.item_id, []).append(v)
            open_ids = self._items_in_open_conflict(s)
            return [{**self._brief(i, by_item.get(i.id, [])), "in_conflict": i.id in open_ids} for i in items]

    def summary(self) -> dict:
        with self.db.session() as s:
            by_status = dict(s.execute(select(KnowledgeItem.approval_status, func.count())
                                       .group_by(KnowledgeItem.approval_status)).all())
            pending_versions = s.scalar(select(func.count(func.distinct(KnowledgeVersion.item_id)))
                                        .where(KnowledgeVersion.approval_status == ApprovalStatus.PENDING)) or 0
            unclassified = s.scalar(select(func.count()).select_from(KnowledgeItem).where(
                KnowledgeItem.approval_status.in_([ApprovalStatus.PENDING, ApprovalStatus.APPROVED]),
                or_(KnowledgeItem.category == KnowledgeCategory.UNCLASSIFIED,
                    KnowledgeItem.scope == KnowledgeScope.UNDEFINED))) or 0
            open_conflicts = s.scalar(select(func.count()).select_from(KnowledgeConflict)
                                      .where(KnowledgeConflict.status == ConflictStatus.OPEN)) or 0
            sources = s.scalar(select(func.count()).select_from(KnowledgeSource)) or 0
        return {"approved": by_status.get(ApprovalStatus.APPROVED, 0), "awaiting_approval": pending_versions,
                "unclassified": unclassified, "open_conflicts": open_conflicts, "sources": sources,
                "revoked": by_status.get(ApprovalStatus.REVOKED, 0),
                "rejected": by_status.get(ApprovalStatus.REJECTED, 0)}

    def search(self, query: str, *, scopes: list[str] | None = None, limit: int = 8) -> list[dict]:
        """Busca só entre orientações APROVADAS (versão em vigor)."""
        tokens = [t for t in normalize(query).split() if len(t) > 1 and t not in _STOPWORDS]
        if not tokens:
            return []
        with self.db.session() as s:
            hits = self._search_fts(s, tokens, scopes, limit) if self._has_fts(s) \
                else self._search_like(s, tokens, scopes, limit)
            open_ids = self._items_in_open_conflict(s)
            results = []
            for item_id, snippet in hits:
                item = s.get(KnowledgeItem, item_id)
                if item is None or item.approval_status != ApprovalStatus.APPROVED:
                    continue
                results.append({"id": item.id, "code": item.code, "title": item.title, "scope": item.scope,
                                "scope_label": SCOPE_LABEL[KnowledgeScope(item.scope)], "category": item.category,
                                "category_label": CATEGORY_LABEL[KnowledgeCategory(item.category)],
                                "version": item.current_version, "source": item.source,
                                "updated_at": iso(item.updated_at), "snippet": snippet,
                                "in_conflict": item.id in open_ids})
            return results

    def consult(self, query: str, panel: str, limit: int = 5) -> dict:
        """Consulta para execução: só aprovadas, só do fluxo do painel (ou gerais), com o texto em vigor."""
        if panel not in (KnowledgeScope.JUDICIAL, KnowledgeScope.ADMINISTRATIVE):
            raise KnowledgeError("Informe o painel: judicial ou administrativo.", "invalid")
        results = self.search(query, scopes=[panel, KnowledgeScope.GENERAL], limit=limit)
        with self.db.session() as s:
            for r in results:
                version = s.scalar(select(KnowledgeVersion).where(
                    KnowledgeVersion.item_id == r["id"], KnowledgeVersion.version == r["version"]))
                r["content"] = version.content if version else None
            conflicts = []
            seen: set[str] = set()
            for r in results:
                for c in self._conflicts_of(s, r["id"], only_open=True):
                    if c.id not in seen:
                        seen.add(c.id)
                        conflicts.append(self._conflict_dict(s, c))
        if not results:
            return {"found": False, "items": [], "conflicts": [], "guidance": NOT_FOUND_GUIDANCE}
        guidance = None
        if conflicts:
            guidance = ("Há orientações em conflito entre os resultados. Não escolha uma delas: informe o conflito "
                        "ao usuário e aguarde a decisão.")
        return {"found": True, "items": results, "conflicts": conflicts, "guidance": guidance}

    def sources(self) -> list[dict]:
        with self.db.session() as s:
            return [{"id": src.id, "filename": src.filename, "origin_label": src.origin_label,
                     "media_type": src.media_type, "size_bytes": src.size_bytes, "text_chars": src.text_chars,
                     "flags": src.flags or [], "imported_by": src.imported_by_name,
                     "imported_at": iso(src.imported_at)}
                    for src in s.scalars(select(KnowledgeSource).order_by(KnowledgeSource.imported_at.desc()))]

    # ================================================================ internos
    def _new_item(self, s: Session, *, title: str, content: str, source: str, category, scope,
                  proposed_by: str | None, source_id: str | None = None, section: str | None = None) -> KnowledgeItem:
        for _attempt in range(5):
            last = s.scalar(select(func.max(KnowledgeItem.code)).where(KnowledgeItem.code.like("KB-%")))
            number = int(last.split("-")[1]) + 1 if last else 1
            item = KnowledgeItem(code=f"KB-{number:04d}", title=title.strip()[:300], category=category, scope=scope,
                                 current_version=0, approval_status=ApprovalStatus.PENDING, source=source,
                                 source_id=source_id, source_section=section[:300] if section else None)
            try:
                with s.begin_nested():
                    s.add(item)
                    s.flush()
                break
            except IntegrityError:
                continue
        else:
            raise KnowledgeError("Não foi possível gerar o código da orientação.", "concurrency")
        s.add(KnowledgeVersion(item_id=item.id, version=1, content=content, content_hash=content_hash(content),
                               source=source, change_note="Versão inicial.", proposed_by=proposed_by))
        s.flush()
        return item

    @staticmethod
    def _clean(title: str, content: str) -> tuple[str, str]:
        if not title or not title.strip():
            raise KnowledgeError("Informe o título.", "invalid")
        if not content or not content.strip():
            raise KnowledgeError("O texto da orientação está vazio.", "invalid")
        return title.strip(), content.strip()

    @staticmethod
    def _has_embedded_command(sections) -> bool:
        checked = 0
        for section in sections:
            for line in section.text.splitlines():
                checked += 1
                if checked > 20000:
                    return False
                if len(line) < 400 and interpret(line).intent in (Intent.ACTIVATE, Intent.AMBIGUOUS_ACTIVATION):
                    return True
        return False

    @staticmethod
    def _item(s: Session, item_id: str) -> KnowledgeItem:
        item = s.get(KnowledgeItem, item_id)
        if item is None:
            raise KnowledgeError("Orientação não encontrada.", "not_found")
        return item

    @staticmethod
    def _pending_version(s: Session, item: KnowledgeItem, version: int | None) -> KnowledgeVersion:
        q = select(KnowledgeVersion).where(KnowledgeVersion.item_id == item.id,
                                           KnowledgeVersion.approval_status == ApprovalStatus.PENDING)
        q = q.where(KnowledgeVersion.version == version) if version else q.order_by(KnowledgeVersion.version.desc())
        target = s.scalars(q).first()
        if target is None:
            raise KnowledgeError("Não há versão pendente de aprovação para esta orientação.", "bad_status")
        return target

    @staticmethod
    def _writer(actor: Actor) -> None:
        if actor.kind != "user" or actor.role == Role.VIEWER:
            raise KnowledgeError("Usuário sem permissão para alterar a base de conhecimento.", "forbidden")

    @staticmethod
    def _approver(s: Session, actor: Actor) -> None:
        user = s.get(User, actor.user_id or "") if actor.kind == "user" else None
        if user is None or not user.is_active or user.role != Role.OWNER:
            raise KnowledgeError("Somente o titular aprova, recusa ou revoga orientações.", "forbidden")

    def _audit(self, s: Session, actor: Actor, action: str, entity_id: str | None, data: dict,
               entity: str = "knowledge_item") -> None:
        self.audit.record(s, action=action, actor_kind=actor.kind, actor_id=actor.user_id, actor_name=actor.name,
                          entity=entity, entity_id=entity_id, data=data)

    # ---- conflitos
    def _detect_conflicts(self, s: Session, item: KnowledgeItem, version: KnowledgeVersion) -> int:
        """Detecção estrutural. A detecção por sentido (duas regras que se contradizem) entra com o Claude."""
        opened = 0
        title = normalize(item.title)
        others = s.scalars(select(KnowledgeItem).where(KnowledgeItem.id != item.id,
                                                       KnowledgeItem.approval_status == ApprovalStatus.APPROVED))
        for other in others:
            if not _scopes_overlap(item.scope, other.scope):
                continue
            current = s.scalar(select(KnowledgeVersion).where(
                KnowledgeVersion.item_id == other.id, KnowledgeVersion.version == other.current_version))
            if current is None:
                continue
            if current.content_hash == version.content_hash:
                self._open_conflict(s, item, other, "conteudo_duplicado",
                                    f"{item.code} e {other.code} têm exatamente o mesmo texto.", "sistema")
                opened += 1
            elif normalize(other.title) == title:
                self._open_conflict(s, item, other, "mesmo_titulo",
                                    f"{item.code} e {other.code} têm o mesmo título (“{item.title}”) e textos "
                                    "diferentes.", "sistema")
                opened += 1
        return opened

    @staticmethod
    def _open_conflict(s: Session, a: KnowledgeItem, b: KnowledgeItem, kind: str, description: str,
                       detected_by: str) -> KnowledgeConflict:
        existing = s.scalar(select(KnowledgeConflict).where(
            KnowledgeConflict.status == ConflictStatus.OPEN,
            or_((KnowledgeConflict.item_a_id == a.id) & (KnowledgeConflict.item_b_id == b.id),
                (KnowledgeConflict.item_a_id == b.id) & (KnowledgeConflict.item_b_id == a.id))))
        if existing is not None:
            return existing
        conflict = KnowledgeConflict(item_a_id=a.id, item_b_id=b.id, kind=kind, description=description,
                                     detected_by=detected_by)
        s.add(conflict)
        s.flush()
        return conflict

    @staticmethod
    def _conflicts_of(s: Session, item_id: str, only_open: bool) -> list[KnowledgeConflict]:
        q = select(KnowledgeConflict).where(or_(KnowledgeConflict.item_a_id == item_id,
                                                KnowledgeConflict.item_b_id == item_id))
        if only_open:
            q = q.where(KnowledgeConflict.status == ConflictStatus.OPEN)
        return list(s.scalars(q.order_by(KnowledgeConflict.created_at.desc())))

    @staticmethod
    def _items_in_open_conflict(s: Session) -> set[str]:
        rows = s.execute(select(KnowledgeConflict.item_a_id, KnowledgeConflict.item_b_id)
                         .where(KnowledgeConflict.status == ConflictStatus.OPEN)).all()
        return {i for row in rows for i in row}

    @staticmethod
    def _conflict_dict(s: Session, c: KnowledgeConflict) -> dict:
        a, b = s.get(KnowledgeItem, c.item_a_id), s.get(KnowledgeItem, c.item_b_id)
        return {"id": c.id, "kind": c.kind, "description": c.description, "detected_by": c.detected_by,
                "status": c.status, "resolution_note": c.resolution_note, "created_at": iso(c.created_at),
                "resolved_at": iso(c.resolved_at),
                "items": [{"id": i.id, "code": i.code, "title": i.title} for i in (a, b) if i is not None]}

    # ---- busca
    def _has_fts(self, s: Session) -> bool:
        if self._fts is None:
            bind = s.get_bind()
            self._fts = bind.dialect.name == "sqlite" and "knowledge_fts" in inspect(bind).get_table_names()
        return self._fts

    def _reindex(self, s: Session, item: KnowledgeItem) -> None:
        if not self._has_fts(s):
            return
        s.execute(text("DELETE FROM knowledge_fts WHERE item_id = :id"), {"id": item.id})
        if item.approval_status != ApprovalStatus.APPROVED or not item.current_version:
            return
        version = s.scalar(select(KnowledgeVersion).where(KnowledgeVersion.item_id == item.id,
                                                          KnowledgeVersion.version == item.current_version))
        if version is not None:
            s.execute(text("INSERT INTO knowledge_fts (item_id, scope, code, title, content) "
                           "VALUES (:id, :scope, :code, :title, :content)"),
                      {"id": item.id, "scope": str(item.scope), "code": item.code, "title": item.title,
                       "content": version.content})

    @staticmethod
    def _search_fts(s: Session, tokens: list[str], scopes: list[str] | None, limit: int) -> list[tuple[str, str]]:
        match = " OR ".join(f'"{t}"*' for t in tokens)
        sql = ("SELECT item_id, snippet(knowledge_fts, 4, '', '', ' … ', 28) FROM knowledge_fts "
               "WHERE knowledge_fts MATCH :match")
        params: dict = {"match": match, "limit": limit}
        if scopes:
            names = [f"s{i}" for i in range(len(scopes))]
            sql += f" AND scope IN ({', '.join(':' + n for n in names)})"
            params.update(dict(zip(names, [str(x) for x in scopes], strict=True)))
        sql += " ORDER BY bm25(knowledge_fts, 0, 0, 4.0, 6.0, 1.0) LIMIT :limit"
        return [(row[0], row[1]) for row in s.execute(text(sql), params)]

    @staticmethod
    def _search_like(s: Session, tokens: list[str], scopes: list[str] | None, limit: int) -> list[tuple[str, str]]:
        q = (select(KnowledgeItem.id, KnowledgeVersion.content)
             .join(KnowledgeVersion, (KnowledgeVersion.item_id == KnowledgeItem.id)
                   & (KnowledgeVersion.version == KnowledgeItem.current_version))
             .where(KnowledgeItem.approval_status == ApprovalStatus.APPROVED,
                    or_(*[func.lower(KnowledgeItem.title).like(f"%{t}%") for t in tokens],
                        *[func.lower(KnowledgeVersion.content).like(f"%{t}%") for t in tokens]))
             .limit(limit))
        if scopes:
            q = q.where(KnowledgeItem.scope.in_([str(x) for x in scopes]))
        return [(row[0], row[1][:240]) for row in s.execute(q)]

    # ---- apresentação
    @staticmethod
    def _version_dict(v: KnowledgeVersion) -> dict:
        return {"version": v.version, "content": v.content, "source": v.source, "change_note": v.change_note,
                "approval_status": v.approval_status,
                "approval_label": APPROVAL_LABEL[ApprovalStatus(v.approval_status)],
                "proposed_by": v.proposed_by, "approved_at": iso(v.approved_at), "decision_note": v.decision_note,
                "created_at": iso(v.created_at)}

    @staticmethod
    def _brief(item: KnowledgeItem, versions: list[KnowledgeVersion]) -> dict:
        pending = sorted((v.version for v in versions if v.approval_status == ApprovalStatus.PENDING), reverse=True)
        return {"id": item.id, "code": item.code, "title": item.title, "category": item.category,
                "category_label": CATEGORY_LABEL[KnowledgeCategory(item.category)], "scope": item.scope,
                "scope_label": SCOPE_LABEL[KnowledgeScope(item.scope)], "current_version": item.current_version,
                "approval_status": item.approval_status,
                "approval_label": APPROVAL_LABEL[ApprovalStatus(item.approval_status)],
                "pending_version": pending[0] if pending else None, "source": item.source,
                "source_section": item.source_section, "updated_at": iso(item.updated_at),
                "created_at": iso(item.created_at)}
