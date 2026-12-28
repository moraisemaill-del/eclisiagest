# Segurança do EcclesiaGest

## Modelo de ameaça (resumo)

| Quem ataca | O que pode tentar |
|---|---|
| Alguém de fora, só com a apiKey (que é pública em todo app Firebase) | Criar conta e ler/alterar dados chamando a API direto |
| Usuário de uma congregação | Ver ou mexer em dados de outra congregação; aumentar o próprio cargo |
| Tesoureiro | Apagar/alterar lançamentos, aprovar a própria prestação de contas, forjar o log |
| Ex-membro (perfil desativado) | Continuar usando a conta |
| Quem pega o computador | Usar a sessão aberta |

**Regra de ouro:** o programa (cliente) não é confiável. Tudo que importa é garantido em `firestore.rules`.

## O que está protegido e onde

| Proteção | Onde |
|---|---|
| Conta nova não vira administrador; perfil só é criado pela Sede ou por convite com e-mail verificado e idêntico ao convite | `firestore.rules` › users / userInvites |
| Ninguém muda o próprio cargo, permissões ou status | `firestore.rules` › users |
| Isolamento por congregação (ler e gravar) | `canAccessCongregation` |
| Permissões finas (`viewFinance`, `viewMembers` etc.) valem no banco, não só na tela | `perm(...)` |
| Lançamento financeiro não se apaga nem se altera; só estorno com motivo ou anexar comprovante faltante | `firestore.rules` › transactions |
| Mês com prestação enviada/aprovada fica fechado para lançamentos | `periodOpen` |
| Prestação de contas: máquina de estados, histórico só cresce, quem envia não aprova, não se apaga | `firestore.rules` › accountability |
| Log de auditoria gravado no mesmo lote da operação, com hora do servidor, em nome de quem fez, imutável | `commitAudited` + regras auditLogs |
| Uploads só PNG/JPEG/WEBP (e PDF em comprovante), com limite de tamanho | regras + `readFileAsDataUrl` |
| Sessão expira após 30 min sem uso; logout apaga sessão e cache do disco | `AuthContext` + `ecclesiaDesktop.clearSession` |
| Programa desktop isolado (sandbox, sem Node na tela, CSP, sem navegação externa, sem janelas extras, sem permissões de câmera/microfone, fuses) | `electron/main.cjs`, `package.json › build.electronFuses` |
| Fontes e código embarcados (nada carregado de CDN) | `src/main.tsx` |

## Testes de ataque

```powershell
npm test
```

Sobe o emulador do Firestore localmente (precisa de Java 25+) e roda `tests/rules/firestore.rules.test.mjs`. Cada teste reproduz um ataque da auditoria de 28/12/2026 e confirma que ele é bloqueado. Nunca toca o banco real.

## Publicar as regras (passo manual, obrigatório)

As regras novas **só valem depois de publicadas** no Console do Firebase:

1. Console do Firebase › projeto `p-key-hdlipt0dknss` › Firestore Database.
2. Escolher o banco **`ai-studio-1d095473-6122-410e-9ebb-6c1f6972445c`** (não o "(default)").
3. Aba **Regras** › colar o conteúdo de `firestore.rules` › **Publicar**.

Antes de publicar, confirmar que o perfil da Sede (`users/<uid>`) existe com `role: administrador_geral` e `active: true`.

## Outras configurações recomendadas no Console

- **Restringir a apiKey** (Google Cloud › Credenciais): só as APIs Identity Toolkit, Token Service e Cloud Firestore.
- **Authentication › Configurações**: ativar proteção contra enumeração de e-mail.
- Login com Google no programa desktop exige um cliente OAuth do tipo "Desktop". Até lá, o desktop usa e-mail e senha.

## Agente de cibersegurança

O projeto tem um agente especialista em `.claude/agents/ciberseguranca.md`. Ele revisa mudanças de segurança, escreve um teste para cada ataque e só considera algo seguro com o teste passando.

## Reportar uma falha

Avise o administrador do sistema diretamente, sem abrir issue pública.
