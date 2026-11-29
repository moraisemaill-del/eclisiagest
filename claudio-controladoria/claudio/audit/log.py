"""Trilha de auditoria somente-inserção, encadeada por SHA-256.

Cada registro guarda o hash do anterior. Alterar ou apagar qualquer linha
quebra a cadeia, e ``verify`` aponta onde. O banco também recusa UPDATE e
DELETE nessa tabela (gatilhos criados na migração).
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from claudio.core.clock import iso, utcnow
from claudio.models.audit import AuditEntry, AuditHead

GENESIS = "0" * 64


def _digest(seq: int, at: datetime, actor_kind: str, actor_id: str | None, actor_name: str | None,
            action: str, entity: str | None, entity_id: str | None, data: Any, prev_hash: str) -> str:
    body = json.dumps(
        {
            "seq": seq,
            "at": iso(at),
            "actor_kind": actor_kind,
            "actor_id": actor_id,
            "actor_name": actor_name,
            "action": action,
            "entity": entity,
            "entity_id": entity_id,
            "data": data,
            "prev_hash": prev_hash,
        },
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ChainReport:
    ok: bool
    entries: int
    broken_at_seq: int | None = None
    problem: str | None = None


class AuditLog:
    def record(
        self,
        session: Session,
        *,
        action: str,
        actor_kind: str = "system",
        actor_id: str | None = None,
        actor_name: str | None = None,
        entity: str | None = None,
        entity_id: str | None = None,
        data: dict | None = None,
    ) -> AuditEntry:
        """Acrescenta um registro dentro da transação de ``session``.

        O registro só existe se a transação do chamador for confirmada: o fato
        e a sua auditoria são gravados juntos ou não são gravados.
        """
        # Tocar a ponta primeiro garante exclusividade até o commit (SQLite e PostgreSQL).
        touched = session.execute(
            update(AuditHead).where(AuditHead.id == 1).values(last_seq=AuditHead.last_seq + 1)
        )
        if touched.rowcount != 1:
            session.add(AuditHead(id=1, last_seq=1, last_hash=GENESIS))
            session.flush()
        seq, prev_hash = session.execute(
            select(AuditHead.last_seq, AuditHead.last_hash).where(AuditHead.id == 1)
        ).one()
        at = utcnow()
        data = json.loads(json.dumps(data, ensure_ascii=False, default=str)) if data is not None else None
        entry_hash = _digest(seq, at, actor_kind, actor_id, actor_name, action, entity, entity_id, data, prev_hash)
        entry = AuditEntry(
            seq=seq, at=at, actor_kind=actor_kind, actor_id=actor_id, actor_name=actor_name,
            action=action, entity=entity, entity_id=entity_id, data=data,
            prev_hash=prev_hash, hash=entry_hash,
        )
        session.add(entry)
        session.execute(update(AuditHead).where(AuditHead.id == 1).values(last_hash=entry_hash))
        session.flush()
        return entry

    def verify(self, session: Session) -> ChainReport:
        prev = GENESIS
        expected_seq = 1
        count = 0
        for e in session.scalars(select(AuditEntry).order_by(AuditEntry.seq)):
            count += 1
            if e.seq != expected_seq:
                return ChainReport(False, count, e.seq, f"sequência interrompida: esperado {expected_seq}")
            if e.prev_hash != prev:
                return ChainReport(False, count, e.seq, "encadeamento não confere com o registro anterior")
            if _digest(e.seq, e.at, e.actor_kind, e.actor_id, e.actor_name, e.action,
                       e.entity, e.entity_id, e.data, e.prev_hash) != e.hash:
                return ChainReport(False, count, e.seq, "conteúdo do registro foi alterado")
            prev = e.hash
            expected_seq += 1
        head = session.execute(select(AuditHead.last_seq, AuditHead.last_hash).where(AuditHead.id == 1)).one_or_none()
        if head and (head[0] != count or (count and head[1] != prev)):
            return ChainReport(False, count, count or None, "registros finais foram removidos")
        return ChainReport(True, count)
