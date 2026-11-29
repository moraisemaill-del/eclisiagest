from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from claudio.api.deps import current_actor, services
from claudio.auth.service import Actor
from claudio.knowledge.extract import MAX_BYTES
from claudio.knowledge.manager import KnowledgeError
from claudio.models.enums import CATEGORY_LABEL, SCOPE_LABEL, KnowledgeCategory, KnowledgeScope
from claudio.services import Services

router = APIRouter(prefix="/api/knowledge", tags=["base de conhecimento"])

_STATUS = {"not_found": 404, "forbidden": 403, "invalid": 422, "unclassified": 409, "bad_status": 409}


class ItemIn(BaseModel):
    title: str = Field(min_length=1, max_length=300)
    content: str = Field(min_length=1, max_length=400_000)
    category: KnowledgeCategory
    scope: KnowledgeScope
    source: str | None = Field(default=None, max_length=300)


class ClassifyIn(BaseModel):
    category: KnowledgeCategory | None = None
    scope: KnowledgeScope | None = None
    title: str | None = Field(default=None, max_length=300)


class VersionIn(BaseModel):
    content: str = Field(min_length=1, max_length=400_000)
    change_note: str = Field(min_length=1, max_length=1000)


class NoteIn(BaseModel):
    note: str | None = Field(default=None, max_length=2000)


class ConflictIn(BaseModel):
    item_a_id: str
    item_b_id: str
    description: str = Field(min_length=1, max_length=2000)


class ResolveIn(BaseModel):
    note: str = Field(min_length=1, max_length=2000)
    dismiss: bool = False


def _call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except KnowledgeError as exc:
        raise HTTPException(_STATUS.get(exc.code, 400), detail={"code": exc.code, "message": exc.message}) from exc


@router.get("/options")
def options(_: Actor = Depends(current_actor)) -> dict:
    return {"categories": [{"value": k.value, "label": v} for k, v in CATEGORY_LABEL.items()],
            "scopes": [{"value": k.value, "label": v} for k, v in SCOPE_LABEL.items()]}


@router.get("/summary")
def summary(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return svc.knowledge.summary()


@router.get("/items")
def items(status: str | None = None, scope: str | None = None, category: str | None = None, q: str | None = None,
          _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return {"items": svc.knowledge.list(status=status, scope=scope, category=category, q=q)}


@router.post("/items")
def create(body: ItemIn, actor: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.create_item, actor, title=body.title, content=body.content,
                 category=body.category, scope=body.scope, source=body.source)


@router.get("/items/{item_id}")
def item(item_id: str, _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.get, item_id)


@router.put("/items/{item_id}/classification")
def classify(item_id: str, body: ClassifyIn, actor: Actor = Depends(current_actor),
             svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.classify, actor, item_id, category=body.category, scope=body.scope, title=body.title)


@router.post("/items/{item_id}/versions")
def propose(item_id: str, body: VersionIn, actor: Actor = Depends(current_actor),
            svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.propose_version, actor, item_id, content=body.content, change_note=body.change_note)


@router.post("/items/{item_id}/approve")
def approve(item_id: str, version: int | None = None, actor: Actor = Depends(current_actor),
            svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.approve, actor, item_id, version)


@router.post("/items/{item_id}/reject")
def reject(item_id: str, body: NoteIn | None = None, version: int | None = None,
           actor: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.reject, actor, item_id, version, body.note if body else None)


@router.post("/items/{item_id}/revoke")
def revoke(item_id: str, body: NoteIn, actor: Actor = Depends(current_actor),
           svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.revoke, actor, item_id, body.note or "")


@router.post("/import")
async def import_document(request: Request, filename: str, origin: str | None = None,
                          actor: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    """Recebe o arquivo no corpo da requisição (bytes). Um arquivo por chamada."""
    declared = int(request.headers.get("content-length") or 0)
    if declared > MAX_BYTES:
        raise HTTPException(413, detail={"code": "too_large", "message": "O arquivo passa de 25 MB."})
    data = await request.body()
    try:
        result = await run_in_threadpool(svc.knowledge.import_document, actor, filename, data, origin)
    except KnowledgeError as exc:
        status = 403 if exc.code == "forbidden" else 422
        raise HTTPException(status, detail={"code": exc.code, "message": exc.message}) from exc
    return result.to_dict()


@router.get("/sources")
def sources(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return {"items": svc.knowledge.sources()}


@router.get("/search")
def search(q: str, panel: Literal["judicial", "administrative"] | None = None,
           _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    if panel:
        return _call(svc.knowledge.consult, q, panel)
    results = svc.knowledge.search(q)
    return {"found": bool(results), "items": results, "conflicts": [], "guidance": None}


@router.get("/conflicts")
def conflicts(status: str | None = "open", _: Actor = Depends(current_actor),
              svc: Services = Depends(services)) -> dict:
    return {"items": svc.knowledge.conflicts(status or None)}


@router.post("/conflicts")
def flag(body: ConflictIn, actor: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    if actor.role == "viewer":
        raise HTTPException(403, detail={"code": "forbidden", "message": "Perfil somente leitura."})
    return _call(svc.knowledge.flag_conflict, body.item_a_id, body.item_b_id, body.description, actor.name)


@router.post("/conflicts/{conflict_id}/resolve")
def resolve(conflict_id: str, body: ResolveIn, actor: Actor = Depends(current_actor),
            svc: Services = Depends(services)) -> dict:
    return _call(svc.knowledge.resolve_conflict, actor, conflict_id, body.note, body.dismiss)
