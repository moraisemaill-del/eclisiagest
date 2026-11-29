from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from claudio.api.deps import COOKIE, current_actor, optional_actor, services, session_token
from claudio.auth.service import Actor, AuthError
from claudio.models.enums import Role
from claudio.services import Services

router = APIRouter(prefix="/api/auth", tags=["identidade"])


class SetupIn(BaseModel):
    username: str = Field(min_length=3, max_length=64)
    display_name: str = Field(min_length=2, max_length=120)
    password: str = Field(min_length=8, max_length=200)


class LoginIn(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=200)


class UserIn(SetupIn):
    role: Role = Role.OPERATOR
    can_control_autonomy: bool = False


def actor_dict(actor: Actor) -> dict:
    return {"id": actor.user_id, "name": actor.name, "role": actor.role,
            "can_control_autonomy": actor.can_control_autonomy}


def _set_cookie(response: Response, token: str, svc: Services) -> None:
    response.set_cookie(COOKIE, token, httponly=True, samesite="strict", path="/",
                        max_age=svc.settings.session_hours * 3600)


def _fail(exc: AuthError) -> HTTPException:
    status = {"invalid_credentials": 401, "locked": 423, "forbidden": 403,
              "already_setup": 409, "duplicate": 409}.get(exc.code, 400)
    return HTTPException(status, detail={"code": exc.code, "message": exc.message})


@router.get("/me")
def me(actor: Actor | None = Depends(optional_actor), svc: Services = Depends(services)) -> dict:
    return {"needs_setup": svc.auth.needs_setup(), "user": actor_dict(actor) if actor else None}


@router.post("/setup")
def setup(body: SetupIn, response: Response, svc: Services = Depends(services)) -> dict:
    try:
        svc.auth.setup_owner(body.username, body.display_name, body.password)
        token, actor = svc.auth.login(body.username, body.password)
    except AuthError as exc:
        raise _fail(exc) from exc
    _set_cookie(response, token, svc)
    return {"user": actor_dict(actor)}


@router.post("/login")
def login(body: LoginIn, response: Response, svc: Services = Depends(services)) -> dict:
    try:
        token, actor = svc.auth.login(body.username, body.password)
    except AuthError as exc:
        raise _fail(exc) from exc
    _set_cookie(response, token, svc)
    return {"user": actor_dict(actor), "token": token}


@router.post("/logout")
def logout(request: Request, response: Response, svc: Services = Depends(services)) -> dict:
    token = session_token(request)
    if token:
        svc.auth.logout(token)
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@router.post("/users")
def create_user(body: UserIn, actor: Actor = Depends(current_actor), svc: Services = Depends(services)) -> dict:
    try:
        user = svc.auth.create_user(actor, body.username, body.display_name, body.password,
                                    body.role, body.can_control_autonomy)
    except AuthError as exc:
        raise _fail(exc) from exc
    return {"id": user.id, "username": user.username, "role": user.role,
            "can_control_autonomy": user.can_control_autonomy}
