"""Leituras do painel judicial."""

from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from claudio.core.clock import iso
from claudio.models.enums import JudicialStatus
from claudio.models.judicial import JudicialIntimation, JudicialTask

OPEN_STATUSES = [s.value for s in JudicialStatus if s not in (JudicialStatus.DONE, JudicialStatus.ARCHIVED)]

STATUS_LABEL = {
    JudicialStatus.NEW: "Nova",
    JudicialStatus.IN_ANALYSIS: "Em análise",
    JudicialStatus.AWAITING_ACTION: "Aguardando providência",
    JudicialStatus.AWAITING_AUTHORIZATION: "Aguardando autorização",
    JudicialStatus.IN_PROGRESS: "Em andamento",
    JudicialStatus.DONE: "Concluída",
    JudicialStatus.ARCHIVED: "Arquivada",
}
KIND_LABEL = {
    "nao_classificada": "Não classificada", "despacho": "Despacho", "decisao": "Decisão",
    "sentenca": "Sentença", "acordao": "Acórdão", "ato_ordinatorio": "Ato ordinatório", "outro": "Outro",
}


def summary(s: Session, today: date | None = None) -> dict:
    today = today or date.today()
    I = JudicialIntimation
    open_ = I.status.in_(OPEN_STATUSES)

    def count(*conditions) -> int:
        return s.scalar(select(func.count()).select_from(I).where(*conditions)) or 0

    return {
        "open": count(open_),
        "new": count(I.status == JudicialStatus.NEW),
        "awaiting_action": count(I.status == JudicialStatus.AWAITING_ACTION),
        "awaiting_authorization": count(I.status == JudicialStatus.AWAITING_AUTHORIZATION),
        "overdue": count(open_, I.deadline < today),
        "due_soon": count(open_, I.deadline >= today, I.deadline <= today + timedelta(days=3)),
        "without_deadline": count(open_, I.deadline.is_(None)),
        "without_responsible": count(open_, I.responsible.is_(None)),
        "without_process": count(open_, I.process_number.is_(None)),
        "done": count(I.status == JudicialStatus.DONE),
    }


def brief(i: JudicialIntimation) -> dict:
    return {
        "id": i.id, "received_at": iso(i.received_at), "process_number": i.process_number,
        "court": i.court, "court_unit": i.court_unit, "kind": i.kind,
        "kind_label": KIND_LABEL.get(i.kind, i.kind), "status": i.status,
        "status_label": STATUS_LABEL.get(JudicialStatus(i.status), i.status),
        "responsible": i.responsible, "deadline": i.deadline.isoformat() if i.deadline else None,
        "summary": i.summary, "pending_issues": i.pending_issues or [], "source": i.source,
    }


def detail(s: Session, intimation_id: str) -> dict | None:
    i = s.get(JudicialIntimation, intimation_id)
    if i is None:
        return None
    tasks = s.scalars(select(JudicialTask).where(JudicialTask.intimation_id == i.id)
                      .order_by(JudicialTask.created_at)).all()
    return {
        **brief(i), "published_at": iso(i.published_at), "parties": i.parties or [], "lawyers": i.lawyers or [],
        "content": i.content, "required_action": i.required_action, "deadline_basis": i.deadline_basis,
        "procedure_item_id": i.procedure_item_id, "external_id": i.external_id,
        "concluded_at": iso(i.concluded_at),
        "tasks": [{"id": t.id, "title": t.title, "responsible": t.responsible, "status": t.status,
                   "due_date": t.due_date.isoformat() if t.due_date else None,
                   "completed_at": iso(t.completed_at)} for t in tasks],
    }


def listing(s: Session, *, status: str | None = None, q: str | None = None,
            only_open: bool = True, limit: int = 200) -> list[dict]:
    I = JudicialIntimation
    query = select(I).order_by(I.deadline.is_(None), I.deadline, I.received_at.desc()).limit(limit)
    if status:
        query = query.where(I.status == status)
    elif only_open:
        query = query.where(I.status.in_(OPEN_STATUSES))
    if q:
        like = f"%{q.strip()}%"
        query = query.where(or_(I.process_number.like(like), I.court.like(like),
                                I.responsible.like(like), I.summary.like(like)))
    return [brief(i) for i in s.scalars(query)]
