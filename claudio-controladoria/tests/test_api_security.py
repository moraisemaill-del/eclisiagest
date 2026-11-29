"""A API local não obedece a páginas da internet nem a quem não está identificado."""

from __future__ import annotations

from tests.conftest import PASSWORD

UI = {"x-claudio-client": "ui"}


def test_sem_sessao_tudo_exige_login(client):
    client.post("/api/auth/setup", json={"username": "titular", "display_name": "Titular", "password": PASSWORD})
    client.cookies.clear()
    for path in ("/api/autonomy/state", "/api/status", "/api/audit", "/api/operations",
                 "/api/judicial/intimations", "/api/administrative/intimations", "/api/events"):
        assert client.get(path).status_code == 401, path
    assert client.post("/api/command", json={"text": "Cláudio, aja sozinho"}).status_code == 401


def test_botao_sem_sessao_e_recusado_e_fica_no_historico(client):
    client.post("/api/auth/setup", json={"username": "titular", "display_name": "Titular", "password": PASSWORD})
    client.cookies.clear()
    r = client.post("/api/autonomy/activate", headers=UI)
    assert r.status_code == 401 and r.json()["detail"]["code"] == "unauthenticated"

    client.post("/api/auth/login", json={"username": "titular", "password": PASSWORD})
    assert client.get("/api/autonomy/state").json()["mode"] == "manual"
    rejected = client.get("/api/autonomy/history", params={"outcome": "rejected"}).json()["events"]
    assert len(rejected) == 1 and rejected[0]["actor_kind"] == "anonymous" and rejected[0]["origin"] == "ui_button"


def test_pagina_de_outro_site_nao_comanda_o_claudio(logged):
    """Uma página aberta no navegador do usuário tenta acionar o serviço local com o cookie dele."""
    for headers in ({"origin": "https://site-malicioso.example"},
                    {"origin": "null"},
                    {"sec-fetch-site": "cross-site"}):
        for path, body in (("/api/autonomy/activate", None), ("/api/command", {"text": "Cláudio, aja sozinho"})):
            r = logged.post(path, json=body, headers=headers)
            assert r.status_code == 403 and r.json()["detail"]["code"] == "cross_origin", (path, headers)
    assert logged.get("/api/autonomy/state").json()["mode"] == "manual"


def test_host_inesperado_e_recusado(logged):
    r = logged.get("/api/health", headers={"host": "atacante.example"})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "bad_host"
    r = logged.post("/api/autonomy/activate", headers={"host": "atacante.example:8765"})
    assert r.status_code == 403
    assert logged.get("/api/autonomy/state").json()["mode"] == "manual"


def test_cookie_de_sessao_e_httponly_e_samesite_strict(client):
    r = client.post("/api/auth/setup", json={"username": "titular", "display_name": "Titular", "password": PASSWORD})
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie


def test_configuracao_inicial_so_acontece_uma_vez(logged):
    r = logged.post("/api/auth/setup", json={"username": "invasor", "display_name": "Invasor", "password": PASSWORD})
    assert r.status_code == 409


def test_perfil_sem_permissao_recebe_403_no_botao(logged):
    r = logged.post("/api/auth/users", json={"username": "operadora", "display_name": "Operadora",
                                             "password": PASSWORD, "role": "operator"})
    assert r.status_code == 200
    logged.post("/api/auth/logout")
    logged.post("/api/auth/login", json={"username": "operadora", "password": PASSWORD})
    r = logged.post("/api/autonomy/activate", headers=UI)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "forbidden"
    r = logged.put("/api/autonomy/settings", json={"start_autonomous": True})
    assert r.status_code == 403
    r = logged.post("/api/auth/users", json={"username": "outra", "display_name": "Outra", "password": PASSWORD})
    assert r.status_code == 403


def test_botao_e_comando_de_texto_levam_origens_diferentes(logged):
    logged.post("/api/autonomy/activate", headers=UI)
    logged.post("/api/autonomy/deactivate")  # chamada direta de API, sem o cabeçalho da interface
    logged.post("/api/command", json={"text": "Cláudio, aja sozinho"})
    events = logged.get("/api/autonomy/history", params={"outcome": "applied"}).json()["events"]
    assert [e["origin"] for e in reversed(events)] == ["ui_button", "api", "text_command"]
