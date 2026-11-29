"""Estado geral, operações, auditoria e fluxo de eventos para a interface."""

from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select, text

from claudio import __version__
from claudio.api.deps import current_actor, operator, services
from claudio.auth.service import Actor
from claudio.autonomy.errors import OperationError
from claudio.autonomy.operations import op_dict
from claudio.core.clock import iso
from claudio.models.audit import AuditEntry
from claudio.panels.administrative import queries as administrative
from claudio.panels.judicial import queries as judicial
from claudio.services import Services

router = APIRouter(prefix="/api", tags=["sistema"])


class NoteIn(BaseModel):
    note: str | None = Field(default=None, max_length=2000)


@router.get("/health")
def health(svc: Services = Depends(services)) -> dict:
    return {"status": "ok", "version": __version__, "needs_setup": svc.auth.needs_setup()}


@router.get("/status")
def status(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    """Tudo o que a barra superior e o dashboard mostram. Só fatos: nada de indicador 'verde' de enfeite."""
    try:
        with svc.db.session() as s:
            s.execute(text("SELECT 1"))
            j, a = judicial.summary(s), administrative.summary(s)
        database = {"state": "ok", "label": "Banco de dados em operação"}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, detail={"code": "database", "message": f"Banco indisponível: {exc}"}) from exc
    engine = svc.engine.status()
    queues = svc.operations.counts()
    if not engine["service_running"]:
        eng = {"state": "error", "label": "Motor autônomo parado"}
    elif not engine["authorized"]:
        eng = {"state": "idle", "label": "Motor autônomo ocioso (sem autorização)"}
    elif any(r["failing"] for r in engine["routines"]):
        eng = {"state": "warning", "label": "Motor autônomo com rotina em falha"}
    elif engine["routines"]:
        eng = {"state": "ok", "label": "Motor autônomo em atividade"}
    else:
        eng = {"state": "idle", "label": "Motor autorizado, sem rotinas configuradas"}
    return {
        "autonomy": svc.control.snapshot().to_dict(),
        "engine": engine,
        "queues": queues,
        "panels": {"judicial": j, "administrative": a},
        "knowledge": svc.knowledge.summary(),
        "indicators": {
            "claude": {k: v for k, v in svc.brain_client.status().items() if k in ("state", "label")},
            "services": database,
            "engine": eng,
            "microphone": {"state": "off", "label": "Voz não configurada (Fase 10)"},
            "integrations": {"state": "off", "label": "Nenhuma integração conectada (Fase 11)"},
            "queues": {"state": "warning" if queues["needs_treatment"] else "ok",
                       "label": f"{queues['running']} em execução, {queues['planned']} planejadas, "
                                f"{queues['awaiting_authorization']} aguardando autorização, "
                                f"{queues['needs_treatment']} para tratar"},
        },
    }


# ---- motor de inteligência -------------------------------------------------
@router.get("/brain/status")
def brain_status(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return svc.brain_client.status()


@router.post("/brain/test")
def brain_test(_: Actor = Depends(operator), svc: Services = Depends(services)) -> dict:
    """Faz uma chamada mínima ao modelo configurado e informa qual modelo respondeu."""
    from claudio.brain.client import BrainError

    try:
        message = svc.brain_client.create(
            system="Teste de conexão.", messages=[{"role": "user", "content": "Responda apenas: ok"}], max_tokens=64)
    except BrainError as exc:
        return {"ok": False, "code": exc.code, "message": exc.message, **svc.brain_client.status()}
    return {"ok": True, "message": f"O modelo {message.model} respondeu.", **svc.brain_client.status()}


# ---- operações -------------------------------------------------------------
@router.get("/operations")
def operations(panel: str | None = None, open_only: bool = False, needs_treatment: bool = False,
               _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    ops = svc.operations.list(panel=panel, open_only=open_only, needs_treatment=needs_treatment)
    return {"items": [op_dict(o) for o in ops], "counts": svc.operations.counts()}


def _op_call(fn, *args) -> dict:
    try:
        return op_dict(fn(*args))
    except OperationError as exc:
        status = {"not_found": 404, "forbidden": 403}.get(exc.code, 409)
        raise HTTPException(status, detail={"code": exc.code, "message": exc.message}) from exc


@router.post("/operations/{op_id}/authorize")
def authorize(op_id: str, actor: Actor = Depends(operator), svc: Services = Depends(services)) -> dict:
    return _op_call(svc.operations.authorize, op_id, actor)


@router.post("/operations/{op_id}/reject")
def reject(op_id: str, body: NoteIn | None = None, actor: Actor = Depends(operator),
           svc: Services = Depends(services)) -> dict:
    return _op_call(svc.operations.reject, op_id, actor, body.note if body else None)


@router.post("/operations/{op_id}/treat")
def treat(op_id: str, body: NoteIn, actor: Actor = Depends(operator), svc: Services = Depends(services)) -> dict:
    return _op_call(svc.operations.resolve_treatment, op_id, actor, body.note or "")


# ---- auditoria -------------------------------------------------------------
@router.get("/audit")
def audit(limit: int = 100, before_seq: int | None = None, action: str | None = None,
          _: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    q = select(AuditEntry).order_by(AuditEntry.seq.desc()).limit(min(max(limit, 1), 500))
    if before_seq:
        q = q.where(AuditEntry.seq < before_seq)
    if action:
        q = q.where(AuditEntry.action.like(f"{action}%"))
    with svc.db.session() as s:
        rows = [{"seq": e.seq, "at": iso(e.at), "actor_kind": e.actor_kind, "actor": e.actor_name,
                 "action": e.action, "entity": e.entity, "entity_id": e.entity_id, "data": e.data,
                 "hash": e.hash} for e in s.scalars(q)]
    return {"items": rows}


@router.get("/audit/verify")
def audit_verify(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    with svc.db.session() as s:
        report = svc.audit.verify(s)
    return {"ok": report.ok, "entries": report.entries, "broken_at_seq": report.broken_at_seq,
            "problem": report.problem}


# ---- eventos em tempo real (SSE) -------------------------------------------
@router.get("/events")
async def events(request: Request, _: Actor = Depends(current_actor), svc: Services = Depends(services)):
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=200)

    def listener(topic: str, payload: dict) -> None:
        def put() -> None:
            if not queue.full():
                queue.put_nowait((topic, payload))
        loop.call_soon_threadsafe(put)

    unsubscribe = svc.bus.subscribe(listener)

    async def stream():
        try:
            yield "retry: 2000\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    topic, payload = await asyncio.wait_for(queue.get(), timeout=15)
                    yield f"event: {topic}\ndata: {json.dumps(payload, ensure_ascii=False, default=str)}\n\n"
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            unsubscribe()

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
