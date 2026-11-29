"""Auditoria: completa, encadeada e imutável."""

from __future__ import annotations

import sqlite3

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError

from claudio.models.audit import AuditEntry
from claudio.models.enums import Origin


def test_cadeia_integra_e_detecta_adulteracao(svc, owner, settings):
    svc.control.activate(owner, Origin.UI_BUTTON)
    svc.control.deactivate(owner, Origin.TEXT_COMMAND)
    with svc.db.session() as s:
        report = svc.audit.verify(s)
        actions = [e.action for e in s.scalars(select(AuditEntry).order_by(AuditEntry.seq))]
    assert report.ok and report.entries == len(actions) >= 5
    assert {"auth.owner_created", "auth.login", "autonomy.applied"} <= set(actions)

    # Alguém com acesso ao arquivo remove os gatilhos e edita um registro: a cadeia denuncia.
    raw = sqlite3.connect(settings.sqlite_path)
    raw.execute("DROP TRIGGER audit_log_no_update")
    raw.execute("UPDATE audit_log SET actor_name = 'Outra Pessoa' WHERE action = 'autonomy.applied'")
    raw.commit()
    raw.close()
    with svc.db.session() as s:
        tampered = svc.audit.verify(s)
    assert not tampered.ok and tampered.broken_at_seq is not None and "alterado" in tampered.problem


def test_remocao_de_registros_finais_e_detectada(svc, owner, settings):
    svc.control.activate(owner, Origin.UI_BUTTON)
    raw = sqlite3.connect(settings.sqlite_path)
    raw.execute("DROP TRIGGER audit_log_no_delete")
    raw.execute("DELETE FROM audit_log WHERE seq = (SELECT MAX(seq) FROM audit_log)")
    raw.commit()
    raw.close()
    with svc.db.session() as s:
        assert not svc.audit.verify(s).ok


@pytest.mark.parametrize("statement", [
    "UPDATE audit_log SET action = 'x'",
    "DELETE FROM audit_log",
    "UPDATE autonomy_events SET outcome = 'applied'",
    "DELETE FROM autonomy_events",
])
def test_banco_recusa_alterar_ou_apagar_historico(svc, owner, statement):
    svc.control.activate(owner, Origin.UI_BUTTON)
    with pytest.raises(DBAPIError, match="imutavel"):
        with svc.db.session() as s:
            s.execute(text(statement))


def test_auditoria_e_fato_sao_gravados_juntos(svc, owner):
    """Se a transação do fato falha, o registro de auditoria também não fica."""
    with svc.db.session() as s:
        before = s.scalar(text("SELECT COUNT(*) FROM audit_log"))
    with pytest.raises(RuntimeError):
        with svc.db.session() as s:
            svc.audit.record(s, action="teste.fato", data={"x": 1})
            raise RuntimeError("falha depois de auditar")
    with svc.db.session() as s:
        assert s.scalar(text("SELECT COUNT(*) FROM audit_log")) == before
        assert svc.audit.verify(s).ok


def test_escritas_concorrentes_nao_bifurcam_a_cadeia(svc, owner):
    import threading

    def writer(n: int) -> None:
        for i in range(15):
            with svc.db.session() as s:
                svc.audit.record(s, action="teste.concorrente", data={"t": n, "i": i})

    threads = [threading.Thread(target=writer, args=(n,)) for n in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    with svc.db.session() as s:
        report = svc.audit.verify(s)
        total = s.scalar(text("SELECT COUNT(*) FROM audit_log WHERE action = 'teste.concorrente'"))
    assert report.ok and total == 90


def test_comando_nao_grava_o_texto_digitado(svc, owner):
    svc.commands.handle("Cláudio, o cliente Fulano de Tal deve quanto?", owner, Origin.TEXT_COMMAND)
    with svc.db.session() as s:
        entry = s.scalar(select(AuditEntry).where(AuditEntry.action == "command.received"))
    assert entry is not None and "Fulano" not in str(entry.data)


def test_api_de_auditoria(logged):
    logged.post("/api/autonomy/activate", headers={"x-claudio-client": "ui"})
    items = logged.get("/api/audit").json()["items"]
    assert items[0]["action"] == "autonomy.applied" and items[0]["actor"] == "Titular da Controladoria"
    assert logged.get("/api/audit/verify").json()["ok"] is True
