"""Controle de autonomia pela API. É o que o botão da interface chama.

Estes endpoints não passam pela conversa nem pelo Claude: falam direto com o
Autonomy Control Center.
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from claudio.api.deps import current_actor, optional_actor, request_origin, services
from claudio.auth.service import Actor
from claudio.core.settings_store import VOICE_ACTIVATION, get_setting, set_setting
from claudio.models.enums import Mode, Origin, Outcome
from claudio.services import Services

router = APIRouter(prefix="/api", tags=["autonomia"])


class ReasonIn(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


class CommandIn(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    # Só existem dois canais de comando. Conteúdo de documento não entra por aqui.
    origin: Literal["text", "voice"] = "text"
    stt_confidence: float | None = Field(default=None, ge=0, le=1)


class AutonomySettingsIn(BaseModel):
    start_autonomous: bool | None = None
    voice_activation: Literal["confirm", "allowed", "disabled"] | None = None


def _respond(result) -> dict:
    if result.outcome == Outcome.REJECTED:
        status = 401 if result.rejection_code == "unauthenticated" else 403
        raise HTTPException(status, detail={"code": result.rejection_code, "message": result.message,
                                            "state": result.snapshot.to_dict()})
    return result.to_dict()


def _button(target: Mode, request: Request, body: ReasonIn | None, actor: Actor | None, svc: Services) -> dict:
    # Sem sessão, a tentativa ainda vai ao Control Center para ficar registrada como recusada.
    actor = actor or Actor.anonymous()
    return _respond(svc.control.request(target, actor, request_origin(request), body.reason if body else None))


@router.get("/autonomy/state")
def state(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    return svc.control.snapshot().to_dict()


@router.post("/autonomy/activate")
def activate(request: Request, body: ReasonIn | None = None, actor: Actor | None = Depends(optional_actor),
             svc: Services = Depends(services)) -> dict:
    return _button(Mode.AUTONOMOUS, request, body, actor, svc)


@router.post("/autonomy/deactivate")
def deactivate(request: Request, body: ReasonIn | None = None, actor: Actor | None = Depends(optional_actor),
               svc: Services = Depends(services)) -> dict:
    return _button(Mode.MANUAL, request, body, actor, svc)


@router.post("/autonomy/pause")
def pause(request: Request, body: ReasonIn | None = None, actor: Actor | None = Depends(optional_actor),
          svc: Services = Depends(services)) -> dict:
    return _button(Mode.PAUSED, request, body, actor, svc)


@router.get("/autonomy/history")
def history(limit: int = 100, outcome: str | None = None, _: Actor = Depends(current_actor),
            svc: Services = Depends(services)) -> dict:
    return {"events": svc.control.history(min(max(limit, 1), 500), outcome)}


@router.get("/autonomy/settings")
def get_settings(_: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    with svc.db.session() as s:
        voice = (get_setting(s, VOICE_ACTIVATION) or {}).get("mode", "confirm")
    return {"startup_policy": svc.control.startup_policy(), "voice_activation": voice}


@router.put("/autonomy/settings")
def put_settings(body: AutonomySettingsIn, actor: Actor = Depends(current_actor),
                 svc: Services = Depends(services)) -> dict:
    allowed, why = svc.control.can_control(actor)
    if not allowed:
        raise HTTPException(403, detail={"code": "forbidden", "message": why})
    if body.start_autonomous is not None:
        svc.control.set_startup_policy(actor, body.start_autonomous)
    if body.voice_activation is not None:
        with svc.db.session() as s:
            set_setting(s, VOICE_ACTIVATION, {"mode": body.voice_activation}, actor.user_id)
            svc.audit.record(s, action="autonomy.voice_activation_set", actor_kind="user",
                             actor_id=actor.user_id, actor_name=actor.name,
                             data={"modo": body.voice_activation})
    return get_settings(actor, svc)


@router.post("/command")
def command(body: CommandIn, actor: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    origin = Origin.VOICE_COMMAND if body.origin == "voice" else Origin.TEXT_COMMAND
    return svc.commands.handle(body.text, actor, origin, body.stt_confidence).to_dict()
