"""Leituras do painel administrativo."""

from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from claudio.core.clock import iso
from claudio.models.administrative import AdministrativeIntimation, AdministrativeTask
from claudio.models.enums import AdministrativeStatus

OPEN_STATUSES = [s.value for s in AdministrativeStatus if s != AdministrativeStatus.CLOSED]

STATUS_LABEL = {
    AdministrativeStatus.RECEIVED: "Recebida",
    AdministrativeStatus.CLASSIFIED: "Classificada",
    AdministrativeStatus.IN_ANALYSIS: "Em análise",
    AdministrativeStatus.AWAITING_ACTION: "Aguardando providência",
    AdministrativeStatus.AWAITING_AUTHORIZATION: "Aguardando autorização",
    AdministrativeStatus.IN_PROGRESS: "Em acompanhamento",
    AdministrativeStatus.CLOSED: "Encerrada",
}


def summary(s: Session, today: date | None = None) -> dict:
    today = today or date.today()
    I = AdministrativeIntimation
    open_ = I.status.in_(OPEN_STATUSES)

    def count(*conditions) -> int:
        return s.scalar(select(func.count()).select_from(I).where(*conditions)) or 0

    return {
        "open": count(open_),
        "received": count(I.status == AdministrativeStatus.RECEIVED),
        "awaiting_action": count(I.status == AdministrativeStatus.AWAITING_ACTION),
        "awaiting_authorization": count(I.status == AdministrativeStatus.AWAITING_AUTHORIZATION),
        "overdue": count(open_, I.due_date < today),
        "due_soon": count(open_, I.due_date >= today, I.due_date <= today + timedelta(days=3)),
        "without_due_date": count(open_, I.due_date.is_(None)),
        "without_responsible": count(open_, I.responsible.is_(None)),
        "unclassified": count(open_, I.classification.is_(None)),
        "closed": count(I.status == AdministrativeStatus.CLOSED),
    }


def brief(i: AdministrativeIntimation) -> dict:
    return {
        "id": i.id, "received_at": iso(i.received_at), "agency": i.agency, "subject": i.subject,
        "classification": i.classification, "protocol_number": i.protocol_number,
        "interested_party": i.interested_party, "status": i.status,
        "status_label": STATUS_LABEL.get(AdministrativeStatus(i.status), i.status),
        "responsible": i.responsible, "due_date": i.due_date.isoformat() if i.due_date else None,
        "summary": i.summary, "requirements": i.requirements or [],
        "pending_issues": i.pending_issues or [], "source": i.source,
    }


def detail(s: Session, intimation_id: str) -> dict | None:
    i = s.get(AdministrativeIntimation, intimation_id)
    if i is None:
        return None
    tasks = s.scalars(select(AdministrativeTask).where(AdministrativeTask.intimation_id == i.id)
                      .order_by(AdministrativeTask.created_at)).all()
    return {
        **brief(i), "content": i.content, "due_date_basis": i.due_date_basis,
        "procedure_item_id": i.procedure_item_id, "external_id": i.external_id, "closed_at": iso(i.closed_at),
        "tasks": [{"id": t.id, "title": t.title, "responsible": t.responsible, "status": t.status,
                   "due_date": t.due_date.isoformat() if t.due_date else None,
                   "completed_at": iso(t.completed_at)} for t in tasks],
    }


def listing(s: Session, *, status: str | None = None, q: str | None = None,
            only_open: bool = True, limit: int = 200) -> list[dict]:
    I = AdministrativeIntimation
    query = select(I).order_by(I.due_date.is_(None), I.due_date, I.received_at.desc()).limit(limit)
    if status:
        query = query.where(I.status == status)
    elif only_open:
        query = query.where(I.status.in_(OPEN_STATUSES))
    if q:
        like = f"%{q.strip()}%"
        query = query.where(or_(I.agency.like(like), I.subject.like(like), I.protocol_number.like(like),
                                I.responsible.like(like), I.interested_party.like(like)))
    return [brief(i) for i in s.scalars(query)]
