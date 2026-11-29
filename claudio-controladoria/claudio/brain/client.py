"""Cliente do motor de inteligência, com TRAVA DE MODELO.

O Cláudio fala o formato da API de mensagens da Anthropic, pelo SDK oficial. O endereço é
configurável: a API oficial ou qualquer serviço compatível (um gateway local, por exemplo).

A trava vale para qualquer um deles e fica deste lado, não no serviço:

* o pedido leva sempre o modelo configurado, pelo nome; "auto" não é aceito;
* cada resposta informa qual modelo respondeu; se não for o configurado, a resposta é
  DESCARTADA, a ocorrência vai para a auditoria e nada dela é usado;
* limite estourado, sobrecarga ou queda: o Cláudio espera e tenta de novo o MESMO modelo,
  um número limitado de vezes. Nunca troca de modelo por conta própria;
* nenhum mecanismo de "modelo reserva" do serviço é pedido.

Limite conhecido: a trava confia no nome de modelo que o serviço devolve. Um intermediário
que troque o modelo e continue devolvendo o nome pedido não pode ser detectado daqui.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from urllib.parse import urlparse

import anthropic

from claudio.audit import AuditLog
from claudio.config import Settings
from claudio.core.clock import iso, utcnow
from claudio.core.db import Database
from claudio.core.events import EventBus


class BrainError(Exception):
    code = "brain"

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class BrainNotConfigured(BrainError):
    code = "not_configured"


class BrainRejected(BrainError):
    """O serviço recusou o pedido (chave inválida, modelo inexistente, pedido malformado). Repetir não adianta."""

    code = "rejected"


class BrainUnavailable(BrainError):
    """Limite, sobrecarga ou falta de conexão, depois de esgotadas as tentativas no mesmo modelo."""

    code = "unavailable"


class ModelDrift(BrainError):
    """O serviço respondeu com um modelo diferente do configurado. A resposta foi descartada."""

    code = "model_drift"

    def __init__(self, expected: str, served: str):
        super().__init__(f"O serviço respondeu com o modelo “{served}” em vez do configurado “{expected}”. "
                         "A resposta foi descartada.")
        self.expected = expected
        self.served = served


def model_matches(expected: str, served: str | None, accepted: tuple[str, ...] = ()) -> bool:
    if not served:
        return False
    e, s = expected.strip().lower(), served.strip().lower()
    if s == e or s in {a.strip().lower() for a in accepted if a.strip()}:
        return True
    # A API oficial pode devolver a versão datada do mesmo modelo (ex.: "...-20260401").
    suffix = s[len(e) + 1:] if s.startswith(e + "-") else ""
    return suffix.isdigit() and len(suffix) == 8


class BrainClient:
    def __init__(self, settings: Settings, db: Database, audit: AuditLog, bus: EventBus,
                 sleep: Callable[[float], None] = time.sleep):
        self.settings = settings
        self.db = db
        self.audit = audit
        self.bus = bus
        self._sleep = sleep
        self._lock = threading.Lock()
        self._sdk: anthropic.Anthropic | None = None
        self._state = {"last_ok_at": None, "last_model": None, "last_error": None, "last_error_at": None,
                       "last_error_code": None, "calls": 0, "drifts": 0}

    # ---- configuração ------------------------------------------------------
    @property
    def model(self) -> str:
        return self.settings.brain_model.strip()

    @property
    def accepted(self) -> tuple[str, ...]:
        return tuple(a for a in self.settings.brain_accepted_models.split(",") if a.strip())

    def problem(self) -> str | None:
        """Motivo pelo qual o motor não pode ser usado, ou ``None`` se está configurado."""
        if not self.settings.brain_key:
            return "Nenhuma chave de API configurada para o motor de inteligência."
        if not self.model:
            return "Nenhum modelo configurado."
        if self.settings.brain_model_lock and self.model.lower().split(":")[0] == "auto":
            return ("O modelo configurado é “auto”, que deixa o serviço escolher. Com a trava de modelo ligada, "
                    "informe o nome de um modelo específico.")
        parsed = urlparse(self.settings.brain_base_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return "O endereço do motor de inteligência é inválido."
        if parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
            return "Endereço sem criptografia (http) só é aceito para serviço no próprio computador."
        return None

    @property
    def configured(self) -> bool:
        return self.problem() is None

    def describe(self) -> dict:
        parsed = urlparse(self.settings.brain_base_url)
        host = parsed.hostname or ""
        return {"endpoint": f"{parsed.scheme}://{host}{':' + str(parsed.port) if parsed.port else ''}",
                "official_api": host == "api.anthropic.com",
                "local": host in ("127.0.0.1", "localhost", "::1"),
                "model": self.model, "model_lock": self.settings.brain_model_lock,
                "has_key": bool(self.settings.brain_key), "problem": self.problem()}

    def status(self) -> dict:
        with self._lock:
            state = dict(self._state)
        info = self.describe()
        if info["problem"]:
            return {**info, **state, "state": "off", "label": f"Motor de inteligência desligado: {info['problem']}"}
        if state["last_error_at"] and (not state["last_ok_at"] or state["last_error_at"] >= state["last_ok_at"]):
            return {**info, **state, "state": "warning", "label": f"Motor de inteligência com falha: {state['last_error']}"}
        if state["last_ok_at"]:
            return {**info, **state, "state": "ok", "label": f"Motor de inteligência respondendo: {state['last_model']}"}
        return {**info, **state, "state": "idle",
                "label": f"Motor de inteligência configurado ({self.model}), ainda não testado"}

    # ---- chamada -----------------------------------------------------------
    def create(self, *, system: str, messages: list, tools: list | None = None, max_tokens: int | None = None):
        """Uma chamada ao modelo configurado. Devolve a mensagem do SDK ou levanta ``BrainError``."""
        problem = self.problem()
        if problem:
            raise BrainNotConfigured(problem)
        params: dict = {"model": self.model, "max_tokens": max_tokens or self.settings.brain_max_tokens,
                        "system": system, "messages": messages}
        if tools:
            params["tools"] = tools
        if self.settings.brain_effort:
            params["output_config"] = {"effort": self.settings.brain_effort}

        attempts = max(1, self.settings.brain_attempts)
        failure: BrainError | None = None
        for attempt in range(1, attempts + 1):
            wait = min(2.0 ** attempt, self.settings.brain_max_wait_seconds)
            try:
                message = self._client().messages.create(**params)
            except anthropic.RateLimitError as exc:
                failure = BrainUnavailable("O limite de uso do modelo foi atingido.")
                wait = self._retry_after(exc, wait)
            except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as exc:
                raise self._fail(BrainRejected("A chave de API foi recusada pelo serviço.")) from exc
            except anthropic.NotFoundError as exc:
                raise self._fail(BrainRejected(
                    f"O serviço não reconhece o modelo “{self.model}” ou o endereço configurado.")) from exc
            except anthropic.APIStatusError as exc:
                if exc.status_code < 500:
                    raise self._fail(BrainRejected(f"O serviço recusou o pedido (erro {exc.status_code}).")) from exc
                failure = BrainUnavailable(f"O serviço está indisponível (erro {exc.status_code}).")
                wait = self._retry_after(exc, wait)
            except anthropic.APIConnectionError:
                failure = BrainUnavailable("Sem conexão com o serviço do motor de inteligência.")
            else:
                served = getattr(message, "model", None)
                if self.settings.brain_model_lock and not model_matches(self.model, served, self.accepted):
                    failure = ModelDrift(self.model, served or "não informado")
                    self._record_drift(failure, attempt)
                else:
                    self._record_ok(message, attempt)
                    return message
            if attempt < attempts:
                self._sleep(min(wait, self.settings.brain_max_wait_seconds))
        assert failure is not None
        raise self._fail(failure, attempts)

    # ---- internos ----------------------------------------------------------
    def _client(self) -> anthropic.Anthropic:
        if self._sdk is None:
            key = self.settings.brain_key
            # Tudo explícito: nada de credencial ou endereço herdado do ambiente. max_retries=0 porque a
            # repetição é feita aqui, sempre no mesmo modelo.
            base = self.settings.brain_base_url.rstrip("/")
            if base.endswith("/v1"):  # o SDK já acrescenta /v1/messages
                base = base[:-3]
            kwargs = {"base_url": base, "max_retries": 0,
                      "timeout": self.settings.brain_timeout_seconds}
            if self.settings.brain_auth == "x-api-key":
                # O SDK atual envia a chave em "Authorization: Bearer". Serviços que ainda leem o
                # cabeçalho antigo recebem os dois.
                kwargs["default_headers"] = {"x-api-key": key}
            self._sdk = anthropic.Anthropic(api_key=key, **kwargs)
        return self._sdk

    @staticmethod
    def _retry_after(exc: anthropic.APIStatusError, default: float) -> float:
        try:
            return max(0.0, float(exc.response.headers.get("retry-after", default)))
        except (TypeError, ValueError):
            return default

    def _record_ok(self, message, attempt: int) -> None:
        usage = getattr(message, "usage", None)
        with self._lock:
            self._state.update(last_ok_at=iso(utcnow()), last_model=message.model)
            self._state["calls"] += 1
        self._audit("brain.response", {
            "modelo_configurado": self.model, "modelo_que_respondeu": message.model, "tentativa": attempt,
            "motivo_de_parada": getattr(message, "stop_reason", None),
            "tokens_entrada": getattr(usage, "input_tokens", None),
            "tokens_saida": getattr(usage, "output_tokens", None),
            "id_do_pedido": getattr(message, "_request_id", None)})

    def _record_drift(self, drift: ModelDrift, attempt: int) -> None:
        with self._lock:
            self._state["drifts"] += 1
        self._audit("brain.model_drift", {"modelo_configurado": drift.expected, "modelo_que_respondeu": drift.served,
                                          "tentativa": attempt, "providencia": "resposta descartada"})

    def _fail(self, failure: BrainError, attempts: int = 1) -> BrainError:
        with self._lock:
            self._state.update(last_error=failure.message, last_error_at=iso(utcnow()), last_error_code=failure.code)
        self._audit("brain.failed", {"codigo": failure.code, "motivo": failure.message, "tentativas": attempts,
                                     "modelo_configurado": self.model})
        self.bus.publish("brain.changed", {})
        return failure

    def _audit(self, action: str, data: dict) -> None:
        try:
            with self.db.session() as s:
                self.audit.record(s, action=action, entity="brain", data=data)
        except Exception:  # noqa: BLE001 - auditoria indisponível não pode esconder o erro original
            pass
