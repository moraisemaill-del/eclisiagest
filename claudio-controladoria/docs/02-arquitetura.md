# 2. Arquitetura e decisões

## Visão geral

```
┌───────────────────────── computador do usuário (Windows) ─────────────────────────┐
│                                                                                    │
│  Janela do Cláudio (WebView2)          Voz (Fase 10)                               │
│  HTML + CSS + JS, sem build            palavra de ativação, STT, TTS               │
│        │  HTTP + eventos (SSE)                 │ transcrição                       │
│        ▼                                       ▼                                   │
│  ┌──────────────────── Serviço local (FastAPI, 127.0.0.1) ─────────────────────┐  │
│  │  API ── identidade ── proteção de origem                                     │  │
│  │   │                                                                          │  │
│  │   ├─ Central de Comando ── interpretador de comandos (regra fixa)            │  │
│  │   │         │                                                                │  │
│  │   │         ▼                                                                │  │
│  │   ├─ AUTONOMY CONTROL CENTER ◄── único que muda o modo                       │  │
│  │   │         │ autorização (epoch)                                            │  │
│  │   │         ▼                                                                │  │
│  │   ├─ AUTONOMY ENGINE ── rotinas ── executor por etapas                       │  │
│  │   │         │                                                                │  │
│  │   │         ▼                                                                │  │
│  │   ├─ Portão de execução (7 verificações) ── Registro de operações            │  │
│  │   │                                                                          │  │
│  │   ├─ Painel judicial      ├─ Painel administrativo   (módulos separados)     │  │
│  │   ├─ Base de conhecimento (Fase 6)   ├─ Cérebro Claude (Fase 5)              │  │
│  │   └─ Auditoria encadeada             └─ Integrações (Fase 11)                │  │
│  └──────────────────────────────┬───────────────────────────────────────────────┘  │
│                                 ▼                                                  │
│                    SQLite (WAL) + backups     →  PostgreSQL quando houver rede     │
└────────────────────────────────────────────────────────────────────────────────────┘
          │ HTTPS                         │ HTTPS
          ▼                               ▼
     API da Anthropic               ADVBox e demais fontes
```

## Tecnologias e por quê

| Camada | Escolha | Justificativa |
|---|---|---|
| Backend | Python 3.11+ e FastAPI | Proposto na especificação. Ecossistema de IA, voz e automação é de Python; FastAPI dá validação de entrada e documentação da API sem esforço. |
| Interface | HTML, CSS e JavaScript puros, numa janela WebView2 (pywebview) | Ver "Interface: por que não PySide6" abaixo. |
| Banco | SQLite com SQLAlchemy 2 e Alembic | Proposto na especificação. Um arquivo, sem servidor para instalar. Todo o acesso passa pelo SQLAlchemy, então trocar para PostgreSQL é mudar uma variável. Alembic versiona o esquema a cada fase. |
| Inteligência | API oficial da Anthropic, pelo SDK `anthropic` | Exigência da especificação. Entra na Fase 5. |
| Voz | Componentes locais, a escolher na Fase 10 | Ver `05-pesquisa-integracoes.md`. |
| Testes | pytest e Playwright | Playwright abre um Chromium de verdade e clica na interface. |

Dependências de execução: `fastapi`, `uvicorn`, `sqlalchemy`, `alembic`, `pydantic-settings`,
`pypdf` e `python-docx` (leitura de PDF e Word na base de conhecimento).
Opcional: `pywebview`. Não há Node, bundler nem framework de interface.

### Interface: por que não PySide6

A especificação pedia "PySide6 ou tecnologia desktop equivalente". Escolhi interface web local
numa janela nativa, por quatro motivos:

1. **O backend já é a fonte da verdade.** A especificação exige que o modo de autonomia seja
   controlado pelo backend e não pela interface. Uma interface que é só um cliente HTTP torna
   isso estrutural: ela não tem como guardar estado próprio que valha.
2. **Testável de ponta a ponta.** Os cenários "ativa pelo botão" e "estado aparece nos três
   painéis" são verificados clicando numa tela real, em teste automatizado.
3. **Onze telas com tabelas, filtros e gavetas** saem mais legíveis e mais baratas de manter
   em HTML e CSS do que em widgets Qt estilizados.
4. **Caminho para rede.** Quando a Controladoria quiser mais de um posto, a mesma interface
   serve pelo navegador, sem reescrever.

Custo da escolha: ícone de bandeja, atalho global e seleção de dispositivos de áudio ficam com
o processo Python (pywebview e bibliotecas de áudio), não com a página. Se isso se mostrar
limitante na Fase 10, a casca pode virar PySide6 com QWebEngine sem tocar no resto: a casca
tem cerca de cem linhas (`claudio/desktop/launcher.py`).

### Claude: API de mensagens, com o laço no backend

A Anthropic oferece agentes hospedados (Managed Agents), em que ela roda o laço do agente e as
ferramentas num contêiner dela. Não serve aqui: o requisito central é que **o backend local**
confira cada ação antes de executá-la, as ferramentas tocam o banco local e o ADVBox com as
credenciais do escritório, e os dados são de clientes. O Cláudio usará a API de mensagens com
uso de ferramentas, e o laço ficará no backend, passando pelo portão de execução a cada ação.

Modelo previsto: `claude-opus-5-5` (configurável). O Claude não receberá nenhuma ferramenta
capaz de mudar o modo de autonomia.

## Estrutura de pastas

```
claudio-controladoria/
├── pyproject.toml            dependências e comandos (claudio, claudio-server)
├── .env.example              configuração sem segredos
├── docs/                     esta documentação
├── claudio/
│   ├── config.py             configuração por variável de ambiente
│   ├── services.py           montagem dos serviços e sequência de partida
│   ├── app.py                aplicação FastAPI
│   ├── server.py             serviço local
│   ├── core/                 banco, relógio, eventos, migração e backup, preferências
│   ├── models/               tabelas (um arquivo por domínio)
│   ├── audit/                trilha encadeada por hash
│   ├── auth/                 usuários, senhas, sessões
│   ├── autonomy/             AUTONOMY CONTROL CENTER
│   │   ├── control_center.py   transições de modo, autorização, inicialização
│   │   ├── commands.py         interpretador determinístico dos comandos
│   │   ├── operations.py       registro de operações
│   │   └── gate.py             portão de execução (7 verificações)
│   ├── engine/               AUTONOMY ENGINE (laço de segundo plano e executor por etapas)
│   ├── command_center/       Central de Comando (canal de texto e voz)
│   ├── panels/
│   │   ├── judicial/           consultas e rotas do painel 01
│   │   └── administrative/     consultas e rotas do painel 02
│   ├── api/                  rotas de identidade, autonomia e sistema; proteção de origem
│   ├── desktop/              inicializador e janela
│   ├── migrations/           migrações Alembic
│   └── ui/                   interface (index.html, styles.css, js/)
└── tests/                    214 testes; tests/e2e usa navegador real
```

Também existe `claudio/knowledge/` (KNOWLEDGE BASE MANAGER: leitura de documentos, gerenciador e rotas).
E `claudio/brain/` (cliente com trava de modelo, ferramentas de leitura e conversa; ver `06-motor-de-inteligencia.md`).
Módulos previstos e ainda não criados: `claudio/voice` (Fase 10) e `claudio/integrations` (Fase 11).

## Como a autonomia é controlada

### O estado

Uma linha única na tabela `autonomy_state` guarda o modo e um contador, o **epoch**, que sobe a
cada mudança aplicada. Uma autorização de autonomia é o par (modo autônomo, epoch). Qualquer
coisa planejada sob um epoch deixa de valer quando ele muda. Por isso desativar e reativar
não ressuscita o planejamento antigo.

### Quem pode mudar

Todo pedido passa por `ControlCenter.request`, que decide pela **origem**:

| Origem | Regra |
|---|---|
| Botão, comando de texto, comando de voz, API autenticada | Usuário ativo, sessão válida e permissão de controle, conferidos no banco no momento do pedido. |
| Inicialização e segurança do sistema | Só podem reduzir a autonomia. |
| Política de inicialização | Única via em que o sistema ativa o modo autônomo; exige aprovação prévia, registrada, de quem tem permissão. |
| Documento, e-mail, intimação, página, mensagem de terceiros, integração, resultado de ferramenta, modelo | Sempre recusado. |

Pedidos recusados também ficam no histórico, com quem tentou e por onde.

### Os comandos

`commands.py` reconhece os comandos por expressões fixas, sem modelo de linguagem, com uma
assimetria proposital:

- **Desativar e pausar** são reconhecidos de forma ampla, inclusive com o homófono "haja" e com
  baixa confiança de voz. Na dúvida, o Cláudio para.
- **Ativar** exige que a frase inteira seja o comando. "Aja sozinho só no judicial", uma pergunta
  ou uma citação de documento viram "ambíguo": nada muda e o Cláudio explica a frase exata.
- **Por voz**, ativar pede confirmação falada por padrão (configurável: confirmar, direto ou
  desabilitado). Desativar por voz nunca pede confirmação.

### O que acontece ao desativar

Na mesma transação que muda o modo:

1. operações autônomas planejadas são canceladas (ou suspensas, se for pausa);
2. operações em execução recebem pedido de parada;
3. operações preparadas que aguardam autorização do usuário permanecem, porque só andam com
   um ato dele;
4. o relatório do que foi cancelado, suspenso ou está parando volta na resposta ao usuário.

O executor confere a autorização antes de cada etapa. Uma etapa em curso termina, porque
interrompê-la no meio deixaria o trabalho inconsistente; a seguinte não começa. A operação
fica como "interrompida", com o número de etapas feitas e a marca "precisa de tratamento" se
houve execução parcial.

Admitir uma operação autônoma e conferir a autorização acontecem na mesma transação, com
trava na linha de estado. Não existe janela em que uma operação nasce depois da desativação;
há um teste de corrida para isso.

### O portão de execução

Antes de qualquer ação com efeito, `ExecutionGate.evaluate` faz as sete verificações da
especificação e devolve liberar, pedir autorização ou negar, com o motivo de cada item:

1. modo autônomo em vigor (quando a ação é autônoma);
2. ação presente no catálogo e do painel certo;
3. procedimento **aprovado** da base de conhecimento, do fluxo certo;
4. dados indispensáveis presentes;
5. responsável identificado;
6. ausência de conflito;
7. autorização adicional: pagamento, exclusão, comunicação externa e alteração jurídica
   sensível **sempre** exigem autorização específica, mesmo em modo autônomo.

O catálogo de ações nasce vazio. Enquanto não houver integrações reais, o portão nega tudo.

### Verificação de resultado

Uma operação só vira "concluída" com uma evidência positiva de verificação (por exemplo, reler
o registro no sistema externo). Sem evidência, fica como falha com tratamento pendente.

## Dados

Dezesseis tabelas na migração inicial, mais duas e um índice de busca na segunda:

| Grupo | Tabelas |
|---|---|
| Identidade | `users`, `auth_sessions` |
| Autonomia | `autonomy_state`, `autonomy_events`, `autonomy_confirmations` |
| Execução | `operations`, `action_permissions` |
| Auditoria | `audit_log`, `audit_head` |
| Painel judicial | `judicial_intimations`, `judicial_tasks` |
| Painel administrativo | `administrative_intimations`, `administrative_tasks` |
| Base de conhecimento | `knowledge_items`, `knowledge_versions`, `knowledge_sources`, `knowledge_conflicts`, índice `knowledge_fts` |
| Preferências | `app_settings` |

Os dois painéis têm tabelas próprias de propósito: nenhuma consulta de um alcança o outro.
Cada intimação tem um `dedupe_hash` único, que barra duplicidade no próprio banco.
Cada item de conhecimento tem fonte, código, data, versão, categoria e situação de aprovação.

Tabelas de memória, conversas, integrações e notificações entram por migração nas fases
correspondentes, quando o formato real dos dados for conhecido.

## Segurança

- **Serviço só local.** Escuta em `127.0.0.1`; o servidor recusa subir em outro endereço.
- **Páginas da internet não comandam o Cláudio.** O navegador do usuário alcança `127.0.0.1`,
  então o serviço confere `Host` e `Origin` e usa cookie `SameSite=Strict` e `HttpOnly`.
- **Texto de terceiros é só texto.** A interface monta a tela sem `innerHTML` e a política de
  conteúdo (CSP) proíbe script que não seja o do próprio Cláudio.
- **Senhas** com scrypt; bloqueio temporário após cinco erros. Tokens de sessão guardados só
  como hash.
- **Auditoria** somente-inserção: gatilhos no banco recusam alterar e apagar, e a cadeia de
  hashes denuncia adulteração feita por fora.
- **Texto dos comandos não vai para a auditoria**, porque pode conter dado de cliente; fica a
  intenção reconhecida.
- **Segredos** (chave da Anthropic, token do ADVBox) irão para o Gerenciador de Credenciais do
  Windows, nas Fases 5 e 11. Nenhum segredo fica em arquivo de configuração.
- **Backup** automático do banco antes de cada migração, com verificação de integridade.
