from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from claudio.api.deps import current_actor, services
from claudio.auth.service import Actor
from claudio.panels.administrative import queries
from claudio.services import Services

router = APIRouter(prefix="/api/administrative", tags=["painel administrativo"])


@router.get("/summary")
def summary(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    with svc.db.session() as s:
        return queries.summary(s)


@router.get("/intimations")
def intimations(status: str | None = None, q: str | None = None, only_open: bool = True,
                _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    with svc.db.session() as s:
        return {"items": queries.listing(s, status=status, q=q, only_open=only_open)}


@router.get("/intimations/{intimation_id}")
def intimation(intimation_id: str, _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    with svc.db.session() as s:
        found = queries.detail(s, intimation_id)
    if found is None:
        raise HTTPException(404, detail={"code": "not_found", "message": "Intimação administrativa não encontrada."})
    return found
