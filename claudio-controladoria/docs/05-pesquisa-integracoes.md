# 5. Pesquisa: NotebookLM, ADVBox e voz

Feita em 29/11/2026.

**Ressalva importante.** A sessão de desenvolvimento não conseguiu abrir as páginas de
documentação diretamente (bloqueio de rede). Tudo o que está marcado como "fonte" abaixo veio
de **trechos devolvidos pela busca**, não da leitura integral das páginas. A exceção é o que
está marcado como "verificado diretamente". Antes de programar cada integração, a documentação
será lida por inteiro e este documento corrigido.

## NotebookLM

Segundo o blog do Google, o produto foi renomeado para **Gemini Notebook** em julho de 2026.

| Pergunta | O que as fontes indicam |
|---|---|
| Existe API oficial? | Sim, a Gemini Notebook API (`notebook.googleapis.com`), em prévia pública, com OAuth. Atenderia só contas Google pessoais; contas Workspace ainda não. |
| O que ela faz? | Criar, obter, listar e alterar notebooks; criar, obter e listar fontes. |
| Ela exporta o conteúdo das fontes ou responde perguntas? | **Não confirmado.** Nos trechos lidos não aparece método de consulta nem de download do texto das fontes, só metadados. |
| E a versão Enterprise? | API em `discoveryengine.googleapis.com`, pré-lançamento, exige licença Enterprise. Gerencia notebooks e fontes. |
| Dá para exportar notas? | Sim, pela interface: notas vão para Google Docs ou Sheets. O arquivo exportado não sincroniza de volta. |
| Exportação pelo administrador? | Em Workspace, a ferramenta de exportação de dados incluiria histórico, conteúdo enviado e notas. |
| Bibliotecas não oficiais? | Existem (por exemplo `notebooklm-py`). Usam interfaces não documentadas, que podem mudar sem aviso, e a própria documentação delas admite zona cinzenta nos termos de uso. **Não serão usadas.** |

Fontes: `developers.google.com/notebook/docs`, `developers.google.com/notebook/reference/rest`,
`support.google.com/notebooklm/answer/16262519`,
`knowledge.workspace.google.com/admin/migrate/export-notebooklm-data`,
`github.com/teng-lin/notebooklm-py`.

**Caminho adotado para a Fase 6:** importar os **arquivos originais** que alimentaram o notebook,
mais as notas exportadas para Google Docs. A API oficial, pelo que foi possível apurar, serve
para alimentar e listar notebooks, não para extrair o conhecimento deles. O Cláudio não presume
acesso à memória interna do NotebookLM.

## ADVBox

**Verificado diretamente:** `GET https://app.advbox.com.br/api/v1/settings` respondeu 200 com
usuários, origens, tipos de tarefa, fases, tipos de processo e dados financeiros.

Da documentação oficial (`api.softwareadvbox.com.br/docs`), por trechos de busca:

| Recurso | Endpoints citados |
|---|---|
| Configurações | `GET /settings` |
| Clientes | `GET /customers`, `POST /customers`, `GET /customers/{id}`, `GET /customers/birthdays` |
| Processos | `GET /lawsuits`, `POST /lawsuits`, `GET /lawsuits/{id}`, `PUT /lawsuits/{id}` |
| Andamentos | `GET /last_movements` (um por processo, com `date_start` e `date_end`), `GET /movements/{lawsuit_id}` |
| Histórico de tarefas | `GET /history/{lawsuit_id}` |
| Publicações | `GET /publications/{lawsuit_id}` |
| Tarefas | `GET /posts`, criação de tarefa |
| Financeiro | `GET /transactions`, `GET /transactions/{id}`, `POST /transactions`, `PUT /transactions` |
| Documentos | `GET /documents`, `GET /documents/{id}/download` |

Limites citados: 30 leituras por minuto; 500 gravações por dia por rota; excesso devolve 429.

Não encontrado ou incerto:

- **Webhooks:** nenhuma menção. O monitoramento será por consulta periódica.
- **Publicações de todos os processos de uma vez:** só por processo. O único endpoint transversal
  é `last_movements`.
- Caminho exato para criar tarefa e para lançar andamento manual: os trechos divergem.
- Relato de terceiro: parâmetros desconhecidos são aceitos e ignorados, e `GET /posts` pode
  devolver menos itens do que o total informado. A conferir na Fase 11.

Nenhum endpoint será usado no código antes de ser confirmado na documentação e com uma chamada real.

## Voz local em Windows, português do Brasil

| Função | Opção | Licença e custo | Offline | Observação |
|---|---|---|---|---|
| Palavra de ativação | Vosk com gramática restrita | Apache 2.0, gratuito | Sim | Modelo pequeno em português tem erro alto em fala livre, mas a gramática restrita a "cláudio" reduz o problema. Candidato inicial. |
| Palavra de ativação | openWakeWord | Código Apache 2.0, gratuito | Sim | Só inglês de fábrica; "Cláudio" exigiria treinar um modelo próprio. |
| Palavra de ativação | Picovoice Porcupine | Proprietário | Sim | Suporta português e palavra personalizada, mas o plano gratuito teria sido encerrado. |
| Fala para texto | faster-whisper | Gratuito | Sim, após baixar o modelo | Roda em CPU. Não é contínuo: transcreve por trechos. |
| Texto para fala | Piper | Motor GPL 3.0 | Sim | Voz brasileira disponível. A licença GPL pesa se o Cláudio for distribuído fechado. |
| Texto para fala | Vozes do Windows (SAPI) | Incluídas no Windows | Sim | Qualidade mais robótica; serve de reserva. |
| Texto para fala | edge-tts, ElevenLabs | Não oficial e proprietário | Não | Mandam texto para fora. Só como opcional, por sigilo. |

A qualidade real de cada opção em português não foi medida. A escolha final da Fase 10 será
feita testando no computador e no microfone do usuário.
