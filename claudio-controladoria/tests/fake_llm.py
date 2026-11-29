"""Servidor de teste que fala o formato da API de mensagens (/v1/messages).

Não é parte do produto: existe só para os testes verificarem como o Cláudio reage a um
serviço que troca de modelo, estoura o limite, cai ou recusa a chave.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def text_message(text: str, model: str, stop_reason: str = "end_turn") -> dict:
    return {"id": "msg_teste", "type": "message", "role": "assistant", "model": model,
            "content": [{"type": "text", "text": text}], "stop_reason": stop_reason, "stop_sequence": None,
            "usage": {"input_tokens": 12, "output_tokens": 7}}


def tool_message(calls: list[tuple[str, dict]], model: str) -> dict:
    return {"id": "msg_teste", "type": "message", "role": "assistant", "model": model,
            "content": [{"type": "tool_use", "id": f"toolu_{i}", "name": name, "input": tool_input}
                        for i, (name, tool_input) in enumerate(calls)],
            "stop_reason": "tool_use", "stop_sequence": None, "usage": {"input_tokens": 20, "output_tokens": 9}}


def error(status: int, kind: str, message: str = "erro de teste", headers: dict | None = None) -> dict:
    return {"__status__": status, "__headers__": headers or {},
            "type": "error", "error": {"type": kind, "message": message}}


class FakeLLM:
    """Responde, em ordem, com o que estiver na fila ``script``. Guarda todos os pedidos recebidos."""

    def __init__(self) -> None:
        self.script: list = []
        self.requests: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0)) or 0) or b"{}")
                outer.requests.append({"path": self.path, "body": body,
                                       "headers": {k.lower(): v for k, v in self.headers.items()}})
                item = outer.script.pop(0) if outer.script else error(500, "api_error", "roteiro de teste vazio")
                if callable(item):
                    item = item(body)
                item = dict(item)  # o mesmo item pode estar várias vezes no roteiro
                status = item.pop("__status__", 200)
                extra = item.pop("__headers__", {})
                payload = json.dumps(item).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.send_header("request-id", "req_teste")
                for key, value in extra.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def start(self) -> "FakeLLM":
        self._thread.start()
        return self

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    @property
    def models_requested(self) -> list[str]:
        return [r["body"].get("model") for r in self.requests]
