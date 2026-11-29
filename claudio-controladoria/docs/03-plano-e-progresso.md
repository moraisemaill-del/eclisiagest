# 3. Plano de implementação e progresso

Atualizado em 29/11/2026. Regra do projeto: uma fase só é marcada como feita com teste que a comprove.

## Quadro geral

| Fase | Entrega | Situação | Depende de |
|---|---|---|---|
| 1 | Análise do ambiente e arquitetura | Feita, com uma pendência | Inspecionar o Windows do usuário |
| 2 | Estrutura do software e banco | **Feita e testada** | |
| 3 | Interface dos três painéis | **Feita e testada em navegador** | Validar a janela nativa no Windows |
| 4 | Motor de controle de autonomia | **Feita e testada** | |
| 5 | Integração com Claude | Não iniciada | Chave da API da Anthropic |
| 6 | Base de conhecimento | Não iniciada | Arquivos do NotebookLM |
| 7 | Painel de intimações judiciais | Não iniciada | Fases 5 e 6; fonte de intimações |
| 8 | Painel de intimações administrativas | Não iniciada | Fases 5 e 6; fonte de intimações |
| 9 | Central de comando | Parcial: só comandos de autonomia e consulta de modo | Fase 5 |
| 10 | Sistema de voz | Não iniciada | Windows do usuário, microfone |
| 11 | Integrações (ADVBox, APIs, MCP) | Não iniciada | Token do ADVBox, definição das fontes |
| 12 | Monitoramento e execução autônoma | Estrutura pronta e testada; nenhuma rotina real | Fases 7, 8 e 11 |
| 13 | Segurança, auditoria e recuperação | Base pronta e testada | Cofre de segredos nas Fases 5 e 11 |
| 14 | Testes gerais e implantação | Não iniciada | Todas |

## Cenários obrigatórios do controle de autonomia (item 14 da especificação)

| Nº | Cenário | Onde está comprovado |
|---|---|---|
| 1 | Inicia em modo manual | `test_01_*`, `test_01b_*` (reinício) |
| 2 | Ativa por voz | `test_02_*` (com confirmação, direto e com fala pouco nítida) |
| 3 | Ativa por texto | `test_03_*`, e2e `test_comandos_de_texto_na_central` |
| 4 | Ativa pelo botão | `test_04_*`, e2e `test_cenarios_4_8_e_14_*` |
| 5 | Começa as rotinas permitidas | `test_05_*`, `test_05b_*` (serviço de segundo plano real) |
| 6 | Desativa por voz | `test_06_*` |
| 7 | Desativa por texto | `test_07_*` |
| 8 | Desativa pelo botão | `test_08_*`, e2e `test_cenarios_4_8_e_14_*` |
| 9 | Novas operações deixam de ser iniciadas | `test_09_*`, `test_09b_*`, `test_corrida_entre_desativar_e_planejar_*` |
| 10 | Operações em andamento tratadas com segurança | `test_10_*`, `test_10b_*`, `test_reinicio_no_meio_de_uma_operacao` |
| 11 | Não reativa sozinho | `test_11_*` |
| 12 | Documentos externos não ativam | `test_12_*`, `test_12b_*`, `test_12c_*`, e2e `test_conteudo_de_intimacao_e_so_texto` |
| 13 | Falhas de conexão não alteram o estado | `test_13_*`, `test_13b_*` |
| 14 | Estado correto nos três painéis | `test_14_*`, e2e `test_cenarios_4_8_e_14_*`, `test_tela_acompanha_mudanca_*` |
| 15 | Histórico registra todas as alterações | `test_15_*` |
| extra | Pessoas não autorizadas | `tests/test_unauthorized.py`, `tests/test_api_security.py` |

**Limite do que "por voz" significa hoje.** Os cenários 2 e 6 exercitam o canal de comando de
voz do backend recebendo uma transcrição e um grau de confiança. A captura de áudio, a palavra
de ativação e o reconhecimento de fala são a Fase 10 e não existem ainda.

## Erros encontrados pelos testes e corrigidos

- Rotina em falha com intervalo zero não recuava: ficava martelando a fonte fora do ar. Agora
  recua de 5 segundos até 5 minutos.
- O executor levantava erro ao receber uma operação já cancelada, em vez de simplesmente não iniciar.
- O sistema fazia "backup" de um banco recém-criado e vazio.
- Na interface, a gaveta de detalhe cobria a chave de modo, e uma faixa vazia aparecia sob a barra.

## O que cada fase seguinte entrega

**Fase 5 — Claude.** Módulo `brain`: cliente da API, laço de ferramentas no backend, ferramentas
somente de leitura primeiro (consultar painéis, base de conhecimento, operações), memória
persistente, tratamento de recusa e de indisponibilidade. Toda ferramenta com efeito passa pelo
portão. Teste que garante que não existe ferramenta de autonomia no conjunto dado ao modelo.

**Fase 6 — Base de conhecimento.** Módulo `knowledge`: importação de arquivos (PDF, DOCX, TXT,
Markdown, Google Docs exportado), classificação nas dez categorias, versão, situação de
aprovação, busca textual (FTS5) e detecção de conflito entre orientações. Regras sugeridas pelo
Cláudio ficam pendentes até aprovação.

**Fases 7 e 8 — Painéis.** Ingestão com deduplicação, classificação, identificação de processo,
órgão, responsável e prazo, vínculo ao procedimento aprovado, criação e acompanhamento de
tarefas, encerramento, relatórios. Cada painel com seu catálogo de ações.

**Fase 9 — Central de comando.** Conversa completa com o Claude sobre os dois painéis,
histórico persistente, autorização de operações pela conversa.

**Fase 10 — Voz.** Palavra de ativação local, reconhecimento e síntese de fala, interrupção da
fala, detecção de silêncio, seleção de dispositivos, recuperação de falhas.

**Fase 11 — Integrações.** Cliente ADVBox com limite de taxa, repetição e deduplicação; cofre
de credenciais; verificação de disponibilidade; indisponibilidade isolada por integração.

**Fase 12 — Motor.** Rotinas reais de monitoramento registradas no motor que já existe.

**Fase 13 — Segurança.** Backup agendado, restauração testada, revisão de permissões.

**Fase 14 — Implantação.** Instalador para Windows, início com o sistema, manual de operação.

## O que preciso do usuário

| Para | Preciso de |
|---|---|
| Fase 5 | Chave da API da Anthropic e a decisão sobre envio de dados de clientes à API (ver riscos) |
| Fase 6 | Arquivos originais ou exportações do notebook; indicação do que é judicial e do que é administrativo |
| Fases 7, 8 e 11 | Lista das fontes autorizadas de intimações (ADVBox, diário eletrônico, e-mail, outras) |
| Fases 3 e 10 | O computador Windows conectado, com microfone |
| Salvar o código | Permissão de escrita do Claude no repositório (o envio ao GitHub foi recusado com erro 403) |
