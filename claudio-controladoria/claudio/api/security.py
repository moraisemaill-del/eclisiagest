"""Proteção do serviço local contra páginas da internet.

O Cláudio escuta só em 127.0.0.1, mas o navegador do usuário também alcança
esse endereço. Sem estas travas, uma página maliciosa poderia tentar mandar
comandos ao serviço local. Três barreiras:

1. ``Host`` precisa ser o endereço local esperado (barra DNS rebinding).
2. Requisições que alteram estado com ``Origin`` de outro site são recusadas.
3. O cookie de sessão é ``SameSite=Strict`` e ``HttpOnly`` (definido no login).
"""

from __future__ import annotations

import json

from starlette.types import ASGIApp, Receive, Scope, Send

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}

# A interface exibe texto de intimações e documentos, que é conteúdo de terceiros.
# Com esta política, nem que um texto malicioso chegasse à tela ele conseguiria executar script.
SECURITY_HEADERS = [
    (b"content-security-policy",
     b"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
     b"connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"),
    (b"x-content-type-options", b"nosniff"),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"no-referrer"),
    (b"cache-control", b"no-store"),
]


class LocalOnlyMiddleware:
    def __init__(self, app: ASGIApp, port: int, extra_hosts: tuple[str, ...] = ()):
        self.app = app
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}", *extra_hosts}
        self.hosts = hosts
        self.origins = {f"http://{h}" for h in hosts}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        host = headers.get("host", "")
        if host not in self.hosts:
            await self._deny(send, "bad_host", "Endereço de acesso não reconhecido.")
            return
        if scope["method"] not in SAFE_METHODS:
            origin = headers.get("origin")
            if origin is not None and origin not in self.origins:
                await self._deny(send, "cross_origin", "Requisição de outra origem recusada.")
                return
            if headers.get("sec-fetch-site") in ("cross-site", "same-site"):
                await self._deny(send, "cross_origin", "Requisição de outra origem recusada.")
                return

        async def send_with_headers(message) -> None:
            if message["type"] == "http.response.start":
                message.setdefault("headers", []).extend(SECURITY_HEADERS)
            await send(message)

        await self.app(scope, receive, send_with_headers)

    @staticmethod
    async def _deny(send: Send, code: str, message: str) -> None:
        body = json.dumps({"detail": {"code": code, "message": message}}).encode()
        await send({"type": "http.response.start", "status": 403,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})
