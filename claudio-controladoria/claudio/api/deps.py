"""Dependências comuns da API: serviços, identidade e proteção de origem."""

from __future__ import annotations

from fastapi import Depends, HTTPException, Request

from claudio.auth.service import Actor
from claudio.models.enums import Origin, Role
from claudio.services import Services

COOKIE = "claudio_session"
CLIENT_HEADER = "x-claudio-client"


def services(request: Request) -> Services:
    return request.app.state.services


def session_token(request: Request) -> str | None:
    auth = request.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return request.cookies.get(COOKIE)


def optional_actor(request: Request, svc: Services = Depends(services)) -> Actor | None:
    return svc.auth.resolve(session_token(request))


def current_actor(actor: Actor | None = Depends(optional_actor)) -> Actor:
    if actor is None:
        raise HTTPException(401, detail={"code": "unauthenticated", "message": "Sessão ausente ou expirada."})
    return actor


def operator(actor: Actor = Depends(current_actor)) -> Actor:
    if actor.role == Role.VIEWER:
        raise HTTPException(403, detail={"code": "forbidden", "message": "Perfil somente leitura."})
    return actor


def request_origin(request: Request) -> Origin:
    """Botão da interface ou chamada direta de API. Ambos exigem sessão autenticada."""
    return Origin.UI_BUTTON if request.headers.get(CLIENT_HEADER) == "ui" else Origin.API
