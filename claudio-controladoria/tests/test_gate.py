"""Portão de execução: as sete verificações que separam o plano do Claude da ação real."""

from __future__ import annotations

import pytest

from claudio.autonomy.gate import ActionRequest, Verdict
from claudio.models.enums import (
    ApprovalStatus, AutonomyPolicy, KnowledgeCategory, KnowledgeScope, OpOrigin, Origin, Panel, Sensitivity,
)
from claudio.models.knowledge import KnowledgeItem
from claudio.models.settings import ActionPermission

ACTION = "teste.registrar_providencia"


@pytest.fixture
def catalog(svc):
    """Catálogo e procedimento de teste. Em produção vêm das Fases 6, 7, 8 e 11."""
    with svc.db.session() as s:
        s.add(ActionPermission(action_key=ACTION, panel=Panel.JUDICIAL.value, description="ação de teste",
                               autonomy_policy=AutonomyPolicy.AUTO))
        s.add(ActionPermission(action_key="teste.so_com_autorizacao", panel=Panel.JUDICIAL.value,
                               description="ação de teste", autonomy_policy=AutonomyPolicy.ASK))
        s.add(ActionPermission(action_key="teste.nunca", panel=Panel.JUDICIAL.value,
                               description="ação de teste", autonomy_policy=AutonomyPolicy.NEVER))
        for key, kind in (("teste.pagamento", Sensitivity.PAYMENT), ("teste.exclusao", Sensitivity.DELETION),
                          ("teste.comunicacao", Sensitivity.EXTERNAL_COMMUNICATION),
                          ("teste.alteracao_juridica", Sensitivity.SENSITIVE_LEGAL_CHANGE)):
            s.add(ActionPermission(action_key=key, panel=Panel.JUDICIAL.value, description="ação sensível",
                                   sensitivity=kind, autonomy_policy=AutonomyPolicy.AUTO))
        s.add(KnowledgeItem(id="proc-aprovado", code="PJ-T01", title="Procedimento de teste",
                            category=KnowledgeCategory.JUDICIAL_PROCEDURE, scope=KnowledgeScope.JUDICIAL,
                            current_version=1, approval_status=ApprovalStatus.APPROVED, source="teste"))
        s.add(KnowledgeItem(id="proc-pendente", code="PJ-T02", title="Regra sugerida",
                            category=KnowledgeCategory.JUDICIAL_PROCEDURE, scope=KnowledgeScope.JUDICIAL,
                            current_version=0, approval_status=ApprovalStatus.PENDING, source="claudio"))
        s.add(KnowledgeItem(id="proc-administrativo", code="PA-T01", title="Procedimento administrativo",
                            category=KnowledgeCategory.ADMINISTRATIVE_PROCEDURE, scope=KnowledgeScope.ADMINISTRATIVE,
                            current_version=1, approval_status=ApprovalStatus.APPROVED, source="teste"))


def request(svc, **overrides) -> ActionRequest:
    base = dict(action_key=ACTION, panel=Panel.JUDICIAL, origin=OpOrigin.AUTONOMOUS,
                grant=svc.control.current_grant(), procedure_item_id="proc-aprovado",
                required_data={"processo": "0000000-00.0000.0.00.0000", "prazo": "2026-12-10"},
                responsible="Responsável de Teste")
    base.update(overrides)
    return ActionRequest(**base)


def failed(decision) -> list[int]:
    return [c.number for c in decision.checks if not c.passed]


def test_tudo_atendido_libera(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc))
    assert decision.verdict == Verdict.ALLOW and len(decision.checks) == 7 and failed(decision) == []


def test_1_sem_modo_autonomo_nega(svc, owner, catalog):
    decision = svc.gate.evaluate(request(svc))  # manual
    assert decision.verdict == Verdict.DENY and failed(decision) == [1]


def test_1_autorizacao_de_ciclo_anterior_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    old = svc.control.current_grant()
    svc.control.deactivate(owner, Origin.UI_BUTTON)
    svc.control.activate(owner, Origin.UI_BUTTON)
    assert failed(svc.gate.evaluate(request(svc, grant=old))) == [1]


def test_2_acao_fora_do_catalogo_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, action_key="acao.inventada"))
    assert decision.verdict == Verdict.DENY and 2 in failed(decision)


def test_2_acao_marcada_como_nunca_autonoma_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    assert svc.gate.evaluate(request(svc, action_key="teste.nunca")).verdict == Verdict.DENY


def test_2_acao_de_um_painel_nao_vale_no_outro(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, panel=Panel.ADMINISTRATIVE, procedure_item_id="proc-administrativo"))
    assert decision.verdict == Verdict.DENY and failed(decision) == [2]


def test_3_sem_procedimento_aprovado_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    for ref in (None, "inexistente", "proc-pendente"):
        decision = svc.gate.evaluate(request(svc, procedure_item_id=ref))
        assert decision.verdict == Verdict.DENY and failed(decision) == [3], ref


def test_3_procedimento_administrativo_nao_fundamenta_acao_judicial(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, procedure_item_id="proc-administrativo"))
    assert decision.verdict == Verdict.DENY and failed(decision) == [3]


def test_4_dados_insuficientes_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, required_data={"processo": None, "prazo": "  "}))
    assert decision.verdict == Verdict.DENY and failed(decision) == [4]
    assert "processo" in decision.explain() and "prazo" in decision.explain()


def test_5_responsavel_desconhecido_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, responsible=None))
    assert decision.verdict == Verdict.DENY and failed(decision) == [5]


def test_6_conflito_nega(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, conflicts=["prazo do despacho difere do prazo do procedimento"]))
    assert decision.verdict == Verdict.DENY and failed(decision) == [6]


def test_7_acao_nao_pre_aprovada_aguarda_autorizacao(svc, owner, catalog):
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, action_key="teste.so_com_autorizacao"))
    assert decision.verdict == Verdict.NEEDS_AUTHORIZATION and failed(decision) == [7]


@pytest.mark.parametrize("action", ["teste.pagamento", "teste.exclusao", "teste.comunicacao",
                                    "teste.alteracao_juridica"])
def test_7_operacoes_sensiveis_sempre_exigem_autorizacao_especifica(svc, owner, catalog, action):
    """Modo autônomo ligado e ação marcada como 'auto' NÃO bastam para pagamento, exclusão,
    comunicação externa ou alteração jurídica sensível."""
    svc.control.activate(owner, Origin.UI_BUTTON)
    decision = svc.gate.evaluate(request(svc, action_key=action))
    assert decision.verdict == Verdict.NEEDS_AUTHORIZATION and failed(decision) == [7]
    # mesmo comandada pelo usuário, sem autorização específica para a operação não passa
    manual = svc.gate.evaluate(request(svc, action_key=action, origin=OpOrigin.MANUAL, grant=None))
    assert manual.verdict == Verdict.NEEDS_AUTHORIZATION
    authorized = svc.gate.evaluate(request(svc, action_key=action, user_authorized=True))
    assert authorized.verdict == Verdict.ALLOW


def test_operacao_autorizada_pelo_usuario_nao_depende_do_modo_autonomo(svc, owner, catalog):
    decision = svc.gate.evaluate(request(svc, action_key="teste.so_com_autorizacao", grant=None,
                                         user_authorized=True))  # sistema em MANUAL
    assert decision.verdict == Verdict.ALLOW


def test_autorizacao_do_usuario_nao_dispensa_regra_dados_e_responsavel(svc, owner, catalog):
    decision = svc.gate.evaluate(request(svc, user_authorized=True, procedure_item_id=None, responsible=""))
    assert decision.verdict == Verdict.DENY and failed(decision) == [3, 5]
