"""Operações: idempotência, concorrência, verificação de resultado, recuperação e decisões do usuário."""

from __future__ import annotations

import threading

import pytest

from claudio.autonomy import AutonomyRevoked, Verification
from claudio.autonomy.errors import OperationError
from claudio.engine import Step
from claudio.models.enums import Mode, OpStatus, Origin, Role
from claudio.services import build_services
from tests.conftest import add_user


def plan(svc, key="op-1", **kw):
    base = dict(kind="teste.acao", panel="judicial", title="Operação de teste", idempotency_key=key)
    base.update(kw)
    return svc.operations.plan_autonomous(svc.control.current_grant(), **base)


def test_em_modo_manual_nenhuma_operacao_autonoma_e_admitida(svc, owner):
    from claudio.autonomy import Grant

    for epoch in (0, 1, 99):
        with pytest.raises(AutonomyRevoked):
            svc.operations.plan_autonomous(Grant(epoch), kind="teste.acao", panel="judicial",
                                           title="x", idempotency_key=f"k{epoch}")
    assert svc.operations.list() == []


def test_idempotencia_mesma_providencia_nunca_e_registrada_duas_vezes(svc, owner):
    svc.control.activate(owner, Origin.UI_BUTTON)
    first, created = plan(svc, "intimacao-123:criar-tarefa")
    again, created_again = plan(svc, "intimacao-123:criar-tarefa")
    assert created and not created_again and again.id == first.id
    assert len(svc.operations.list()) == 1


def test_duas_execucoes_simultaneas_da_mesma_operacao_so_uma_roda(svc, owner):
    svc.control.activate(owner, Origin.UI_BUTTON)
    grant = svc.control.current_grant()
    op, _ = plan(svc, steps_total=1)
    ran: list[int] = []
    barrier = threading.Barrier(4)

    def attempt(n: int) -> None:
        barrier.wait()
        svc.engine.runner.run(op.id, [Step("efeito externo", lambda: ran.append(n))],
                              lambda: Verification(True, "conferido"), grant)

    threads = [threading.Thread(target=attempt, args=(n,)) for n in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(ran) == 1 and svc.operations.get(op.id).status == OpStatus.COMPLETED


def test_sem_verificacao_positiva_a_operacao_nao_e_concluida(svc, owner):
    svc.control.activate(owner, Origin.UI_BUTTON)
    grant = svc.control.current_grant()
    op, _ = plan(svc, "sem-confirmacao", steps_total=1)
    done = svc.engine.runner.run(op.id, [Step("gravar", lambda: None)],
                                 lambda: Verification(False, "registro não encontrado na releitura"), grant)
    assert done.status == OpStatus.FAILED and done.requires_treatment
    assert "não confirmado" in done.status_note

    op2, _ = plan(svc, "verificacao-quebrou", steps_total=1)

    def broken_check():
        raise TimeoutError("fonte não respondeu")

    done2 = svc.engine.runner.run(op2.id, [Step("gravar", lambda: None)], broken_check, grant)
    assert done2.status == OpStatus.FAILED and done2.requires_treatment

    op3, _ = plan(svc, "ok", steps_total=1)
    done3 = svc.engine.runner.run(op3.id, [Step("gravar", lambda: None)],
                                  lambda: Verification(True, "relido e conferido"), grant)
    assert done3.status == OpStatus.COMPLETED and done3.verification["ok"] is True


def test_execucao_parcial_fica_registrada_para_tratamento(svc, owner):
    svc.control.activate(owner, Origin.UI_BUTTON)
    grant = svc.control.current_grant()
    op, _ = plan(svc, steps_total=3)

    def explode():
        raise ConnectionError("conexão perdida")

    done = svc.engine.runner.run(op.id, [Step("etapa 1", lambda: None), Step("etapa 2", explode),
                                         Step("etapa 3", lambda: None)],
                                 lambda: Verification(True, "ok"), grant)
    assert done.status == OpStatus.FAILED and done.steps_done == 1 and done.requires_treatment
    assert "etapa 2" in done.status_note and "conexão perdida" in done.status_note

    treated = svc.operations.resolve_treatment(op.id, owner, "Conferido no sistema externo; etapa 1 desfeita à mão.")
    assert not treated.requires_treatment and treated.treated_by_user_id == owner.user_id
    with pytest.raises(OperationError):
        svc.operations.resolve_treatment(op.id, owner, "de novo")


def test_reinicio_no_meio_de_uma_operacao(svc, owner, settings):
    svc.control.activate(owner, Origin.UI_BUTTON)
    grant = svc.control.current_grant()
    running, _ = plan(svc, "rodando", steps_total=2)
    queued, _ = plan(svc, "na-fila")
    svc.operations.begin(running.id, grant)
    svc.operations.step_done(running.id)
    svc.shutdown()  # queda de energia com uma operação pela metade

    restarted = build_services(settings)
    restarted.boot()
    try:
        assert restarted.control.snapshot().mode == Mode.MANUAL
        after = restarted.operations.get(running.id)
        assert after.status == OpStatus.INTERRUPTED and after.requires_treatment and after.steps_done == 1
        assert "encerramento do sistema" in after.status_note
        assert restarted.operations.get(queued.id).status == OpStatus.CANCELLED
        boot_event = restarted.control.history(limit=1)[0]
        assert boot_event["detail"]["operacoes"]["needs_treatment"][0]["id"] == running.id
    finally:
        restarted.shutdown()


def test_operacao_preparada_aguarda_o_usuario_e_sobrevive_a_desativacao(svc, owner):
    svc.control.activate(owner, Origin.UI_BUTTON)
    op, _ = plan(svc, "externa", awaiting_authorization=True, steps_total=1)
    with pytest.raises(OperationError):  # sem autorização não começa
        svc.operations.begin(op.id, svc.control.current_grant())

    off = svc.control.deactivate(owner, Origin.UI_BUTTON)
    assert [o["id"] for o in off.report.awaiting_decision] == [op.id]
    assert svc.operations.get(op.id).status == OpStatus.AWAITING_AUTHORIZATION

    # o usuário autoriza em modo MANUAL: passa a ser uma ordem dele e pode executar
    svc.operations.authorize(op.id, owner)
    done = svc.engine.runner.run(op.id, [Step("alteração externa", lambda: None)],
                                 lambda: Verification(True, "conferido"))
    assert done.status == OpStatus.COMPLETED and done.authorized_by_user_id == owner.user_id


def test_perfil_de_consulta_nao_autoriza_nem_recusa(svc, owner):
    viewer = add_user(svc, owner, "consulta", role=Role.VIEWER)
    svc.control.activate(owner, Origin.UI_BUTTON)
    op, _ = plan(svc, "externa", awaiting_authorization=True)
    for call in (lambda: svc.operations.authorize(op.id, viewer), lambda: svc.operations.reject(op.id, viewer)):
        with pytest.raises(OperationError) as err:
            call()
        assert err.value.code == "forbidden"
    assert svc.operations.reject(op.id, owner, "não é o caso").status == OpStatus.CANCELLED


def test_corrida_entre_desativar_e_planejar_nunca_deixa_operacao_viva(svc, owner):
    """Várias threads planejam sem parar enquanto o usuário desativa. Depois que a desativação
    retorna, não pode existir operação autônoma planejada, nem nascer uma nova."""
    svc.control.activate(owner, Origin.UI_BUTTON)
    grant = svc.control.current_grant()
    stop = threading.Event()
    admitted_after_off: list[str] = []
    off = threading.Event()

    def planner(n: int) -> None:
        i = 0
        while not stop.is_set():
            i += 1
            try:
                op, _ = svc.operations.plan_autonomous(grant, kind="teste.acao", panel="judicial",
                                                       title="corrida", idempotency_key=f"c-{n}-{i}")
                if off.is_set():
                    admitted_after_off.append(op.id)
            except AutonomyRevoked:
                return

    threads = [threading.Thread(target=planner, args=(n,)) for n in range(5)]
    for t in threads:
        t.start()
    while len(svc.operations.list(limit=20)) < 10:
        pass
    svc.control.deactivate(owner, Origin.UI_BUTTON)
    off.set()
    for t in threads:
        t.join(10)
    stop.set()

    alive = [o for o in svc.operations.list(limit=5000) if o.status in (OpStatus.PLANNED, OpStatus.RUNNING)]
    assert alive == [] and admitted_after_off == []
    assert all(o.status == OpStatus.CANCELLED for o in svc.operations.list(limit=5000))


def test_operacao_do_usuario_nao_depende_da_autonomia(svc, owner):
    op, created = svc.operations.create_manual(owner, kind="teste.acao", panel="administrative",
                                               title="Pedido direto", idempotency_key="manual-1", steps_total=1)
    assert created and svc.control.snapshot().mode == Mode.MANUAL
    done = svc.engine.runner.run(op.id, [Step("fazer", lambda: None)], lambda: Verification(True, "conferido"))
    assert done.status == OpStatus.COMPLETED
