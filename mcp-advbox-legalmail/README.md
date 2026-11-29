# MCP ADVBOX + LegalMail

Servidor [MCP](https://modelcontextprotocol.io) que conecta o Claude às APIs do **ADVBOX** (clientes, processos, tarefas, financeiro) e do **LegalMail** (processos nos tribunais, intimações e peticionamento eletrônico).

Um único servidor atende o escritório inteiro: você publica uma vez, e cada pessoa se conecta do próprio Claude com uma **chave pessoal** e um **nível de acesso**. O único custo é o das próprias APIs (ADVBOX e, se usar, os créditos do LegalMail) — a hospedagem recomendada é gratuita.

---

## Sumário

1. [Como funciona](#como-funciona)
2. [Publicar no Cloudflare (gratuito)](#publicar-no-cloudflare-gratuito)
3. [Criar as chaves de acesso](#criar-as-chaves-de-acesso)
4. [Conectar no Claude](#conectar-no-claude)
5. [Níveis de acesso](#níveis-de-acesso)
6. [Ferramentas disponíveis](#ferramentas-disponíveis)
7. [Proteções embutidas](#proteções-embutidas)
8. [Instalação local (alternativa)](#instalação-local-alternativa)
9. [Configuração](#configuração)
10. [Solução de problemas](#solução-de-problemas)
11. [Desenvolvimento e testes](#desenvolvimento-e-testes)
12. [O que foi e o que não foi validado](#o-que-foi-e-o-que-não-foi-validado)

---

## Como funciona

```
Claude de cada pessoa ──(URL + chave pessoal)──▶ este servidor ──▶ API do ADVBOX
                                                               └─▶ API do LegalMail
```

- **Os tokens das APIs ficam só no servidor.** Ninguém da equipe vê o token do ADVBOX nem a chave do LegalMail; cada pessoa recebe apenas a chave pessoal dela.
- **Duas formas de usar**, com o mesmo código:
  - **Remoto (recomendado):** publicado no Cloudflare Workers. Ninguém instala nada; cada pessoa só cola uma URL no Claude.
  - **Local:** roda na máquina de quem usa (Claude Desktop ou Claude Code), sem servidor.
- **Sem estado:** o servidor não guarda sessão, banco de dados nem dados de clientes. Cada chamada vai à API, devolve o resultado e termina.

## Publicar no Cloudflare (gratuito)

O plano gratuito do Cloudflare Workers cobre 100 mil requisições por dia, muito acima do uso de um escritório, e não exige cartão de crédito.

### Opção A — pelo painel, sem instalar nada

1. Crie uma conta em <https://dash.cloudflare.com>.
2. Vá em **Workers & Pages → Create → Import a repository** e conecte este repositório do GitHub.
3. Na configuração do projeto:
   - **Root directory:** `mcp-advbox-legalmail`
   - **Build command:** deixe vazio
   - **Deploy command:** `npx wrangler deploy`
4. Depois do primeiro deploy, abra o Worker → **Settings → Variables and Secrets** e adicione, sempre com o tipo **Secret**:

   | Nome | Valor |
   | --- | --- |
   | `ADVBOX_API_TOKEN` | token da API do ADVBOX |
   | `LEGALMAIL_API_KEY` | chave do Painel da API do LegalMail (opcional) |
   | `MCP_ACCESS_KEYS` | as chaves de acesso (veja a próxima seção) |

5. Abra `https://SEU-WORKER.workers.dev/health`. A resposta esperada é `"status":"ok"`. Se vier `"configuracao_invalida"`, a própria resposta lista o que falta.

> Os nomes dos menus do Cloudflare mudam de tempos em tempos; o que importa é: importar o repositório, apontar a pasta `mcp-advbox-legalmail` e cadastrar os três segredos.

### Opção B — pelo terminal

Requer [Node.js 22+](https://nodejs.org).

```bash
cd mcp-advbox-legalmail
npm install
npx wrangler login
npx wrangler secret put ADVBOX_API_TOKEN
npx wrangler secret put LEGALMAIL_API_KEY     # opcional
npx wrangler secret put MCP_ACCESS_KEYS
npm run deploy
```

O comando final imprime a URL do servidor (`https://mcp-advbox-legalmail.<sua-conta>.workers.dev`).

### Conferir depois de publicar

```bash
npm run smoke -- https://SEU-WORKER.workers.dev/mcp/SUA_CHAVE
```

O teste conecta como um cliente MCP de verdade, lista as ferramentas e confirma que as duas APIs aceitaram as credenciais. É somente leitura e não consome créditos.

## Criar as chaves de acesso

Cada pessoa tem **uma chave própria**. Assim dá para saber quem fez o quê nos logs e cortar o acesso de uma pessoa sem afetar as outras.

Com Node instalado:

```bash
npm run keygen -- gerson:admin bianca:operador estagiario:leitura
```

O comando imprime o valor pronto para o segredo `MCP_ACCESS_KEYS` e a chave de cada pessoa. Nada é gravado em arquivo.

Sem Node, monte à mão no formato `nome:papel:chave`, separando as pessoas por vírgula:

```
gerson:admin:CHAVE_DO_GERSON,bianca:operador:CHAVE_DA_BIANCA
```

Cada chave precisa ter **pelo menos 32 caracteres**, usando apenas letras, números, `-` e `_`. Use um gerador de senhas (43 caracteres ou mais é o ideal). Chaves curtas ou repetidas são recusadas na inicialização.

**Para cortar o acesso de alguém**, remova a entrada dessa pessoa de `MCP_ACCESS_KEYS` e salve o segredo. Vale na hora.

## Conectar no Claude

### Claude (site, aplicativo de computador e celular)

1. **Configurações → Conectores → Adicionar conector personalizado**.
2. Nome: `ADVBOX + LegalMail`.
3. URL: `https://SEU-WORKER.workers.dev/mcp/SUA_CHAVE_PESSOAL`
4. Salve e ative o conector na conversa.

Em planos Team/Enterprise, quem adiciona conectores personalizados é o administrador da organização. A disponibilidade de conectores personalizados depende do plano do Claude de cada pessoa.

> A chave vai na URL porque o cadastro de conector do Claude aceita apenas um endereço. Trate a URL completa como uma senha: não compartilhe e não publique prints dela.

### Claude Code

```bash
claude mcp add --transport http advbox-legalmail https://SEU-WORKER.workers.dev/mcp \
  --header "Authorization: Bearer SUA_CHAVE_PESSOAL"
```

### Primeiro teste

Peça ao Claude: **"Use servidor_status com testar_conexoes para verificar a conexão com o ADVBOX e o LegalMail."**

## Níveis de acesso

| Papel | Pode | Exemplo de quem recebe |
| --- | --- | --- |
| `leitura` | Consultar tudo; não altera nada | estagiário, atendimento |
| `operador` | Consultar e cadastrar/alterar (clientes, processos, tarefas, lançamentos, notas, rascunhos de petição, anexos) | advogados, secretaria |
| `admin` | Tudo acima, mais as operações sensíveis do LegalMail: **protocolar petição**, cancelar protocolo, excluir processo/parte, gerenciar usuários e autorizações de certificado | sócios |

Quem não tem o papel **nem enxerga** a ferramenta. E mesmo que tente chamá-la, o servidor recusa.

## Ferramentas disponíveis

### Diagnóstico

| Ferramenta | O que faz |
| --- | --- |
| `servidor_status` | Versão, seu nível de acesso, integrações ativas, estado dos limites; opcionalmente testa as credenciais |

### ADVBOX

| Ferramenta | O que faz | Papel |
| --- | --- | --- |
| `advbox_configuracoes` | IDs da conta: usuários, etapas, tipos de processo, origens, tipos de tarefa, financeiro | leitura |
| `advbox_listar_clientes` · `advbox_obter_cliente` · `advbox_listar_aniversariantes` | Busca e consulta de clientes | leitura |
| `advbox_listar_processos` · `advbox_obter_processo` | Busca e consulta de processos | leitura |
| `advbox_novas_intimacoes` | **Monitoramento de intimações:** o que chegou desde a última verificação, com tribunal, prazo e resumo | leitura |
| `advbox_listar_publicacoes` | Publicações/intimações por processo ou período; texto na íntegra por `ids` | leitura |
| `advbox_ultimas_movimentacoes` · `advbox_movimentacoes_processo` · `advbox_historico_tarefas_processo` | Andamentos e histórico de tarefas | leitura |
| `advbox_listar_tarefas` | Tarefas, compromissos e prazos | leitura |
| `advbox_listar_transacoes` · `advbox_obter_transacao` | Lançamentos financeiros | leitura |
| `advbox_consulta_avancada` | GET em qualquer rota da API ainda sem ferramenta própria | leitura |
| `advbox_criar_cliente` · `advbox_atualizar_cliente` | Cadastra e atualiza cliente | operador |
| `advbox_criar_processo` · `advbox_atualizar_processo` | Cria e atualiza processo | operador |
| `advbox_criar_movimentacao` | Registra andamento manual | operador |
| `advbox_criar_tarefa` | Cria tarefa/prazo | operador |
| `advbox_criar_transacao` · `advbox_atualizar_transacao` | Lança e atualiza receitas/despesas | operador |
| `advbox_escrita_avancada` | POST/PUT em qualquer rota ainda sem ferramenta própria | operador |

#### Intimações no ADVBOX

O ADVBOX recebe as publicações judiciais em lote, de madrugada (por volta de 1h, horário de Brasília). Por isso "observar intimações" significa ler o que chegou desde a última verificação:

1. `advbox_novas_intimacoes` devolve as novas, da mais antiga para a mais recente, com um **cursor**.
2. Na verificação seguinte, o cursor é passado de volta e só vem o que chegou depois — sem repetir e sem pular.
3. Para tratar uma intimação: texto completo com `advbox_listar_publicacoes` (`ids` + `texto: "completo"`), prazo com `advbox_criar_tarefa`, e cadastro do processo com `advbox_criar_processo` quando ele ainda não existir no ADVBOX.

Exemplo de pedido ao Claude: **"Veja as intimações novas do ADVBOX, resuma por advogado e me diga quais têm prazo correndo."**

Limites da própria API do ADVBOX, confirmados em teste:

- Consulta por período cobre no máximo **31 dias** por vez (por processo não há esse limite).
- **Não é possível marcar uma publicação como concluída pela API** (a rota só aceita leitura); isso continua sendo feito na tela do ADVBOX.
- A edição de tarefas existentes não está disponível para o token de API.
- A API não envia avisos (webhooks). O "aviso quando chegar" é feito por uma verificação agendada — uma por manhã já cobre o lote da madrugada.

### LegalMail

A API do LegalMail tem mais de 130 operações. Em vez de uma ferramenta para cada (o que atrapalharia o Claude), o servidor traz o **catálogo oficial embutido** e quatro ferramentas que cobrem todas elas, além de atalhos para o dia a dia.

| Ferramenta | O que faz | Papel |
| --- | --- | --- |
| `legalmail_saldo` | Saldo de créditos da API (gratuito) | leitura |
| `legalmail_listar_processos` · `legalmail_buscar_processos` · `legalmail_detalhar_processo` · `legalmail_listar_autos` | Processos e autos | leitura |
| `legalmail_listar_intimacoes` | Intimações capturadas | leitura |
| `legalmail_listar_protocolos` | Petições enviadas e seus status | leitura |
| `legalmail_buscar_endpoints` | Encontra qualquer operação da API por palavra-chave | leitura |
| `legalmail_descrever_endpoint` | Documentação oficial completa da operação: parâmetros, corpo, custo, avisos | leitura |
| `legalmail_consultar` | Executa qualquer operação de leitura | leitura |
| `legalmail_executar` | Executa qualquer operação de escrita, com upload de arquivos | operador (sensíveis: admin) |

## Proteções embutidas

- **Falha fechada.** Sem chaves de acesso válidas, o servidor HTTP não atende nada.
- **Chaves comparadas em tempo constante** e guardadas em memória apenas como hash.
- **Segredos nunca aparecem** em respostas, mensagens de erro ou logs. A `api_key` do LegalMail é injetada pelo servidor e recusada se alguém tentar informá-la; se uma API ecoar um segredo, ele é ocultado antes de chegar ao Claude.
- **Validação antes de sair para a rede.** Parâmetro com nome errado é recusado em vez de ignorado (um filtro ignorado devolveria dados sem filtro). No LegalMail, os parâmetros são conferidos contra o OpenAPI oficial.
- **Confirmação em duas etapas** para protocolar petição, cancelar protocolo, excluir, criar/alterar usuário e escritas que consomem créditos: a primeira chamada **não executa nada** e devolve um resumo com um token assinado; a execução só acontece na segunda chamada, com os **mesmos** parâmetros. Mudou um parâmetro, o token deixa de valer. O token é pessoal, expira em 10 minutos e vale para **uma única execução** — se o envio falhar ou ficar incerto, é preciso consultar o estado e pedir nova aprovação.
- **Ritmo controlado.** ADVBOX: até 25 requisições por minuto. LegalMail: **uma chamada por vez**, no máximo 1 por segundo e 50 por minuto, conforme a orientação oficial. Um `429` do LegalMail **nunca é repetido** — três em 10 minutos bloqueiam o workspace do escritório — e o servidor entra em pausa pelo maior prazo que a API informar; chamadas que estavam na fila são recusadas sem sair para a rede.
- **Método e chave protegidos.** Nenhum parâmetro consegue trocar o método HTTP (`_method`) nem a chave de API, em nenhuma grafia.
- **Escritas nunca são repetidas automaticamente.** Em falha de rede, o erro avisa que o resultado é incerto e orienta a consultar antes de tentar de novo. Só leituras são repetidas (até 3 vezes, em falha de rede ou 502/503/504).
- **Operações bloqueadas.** Envio de certificado digital (`.pfx` e senha) e cadastro de login/senha de tribunal não passam por este servidor: esse material não deve trafegar por um assistente de IA. Faça direto na plataforma LegalMail.
- **Respostas grandes são cortadas com aviso**, nunca em silêncio: o Claude é informado de quantos itens ficaram de fora e orientado a paginar.
- **Upload por URL protegido contra SSRF:** só `https`, sem IP literal, sem nomes internos, redirecionamentos revalidados e download interrompido ao passar do tamanho máximo.
- **Logs de auditoria** de cada chamada (quem, qual ferramenta, resultado, duração), sem dados pessoais nem conteúdo.

## Instalação local (alternativa)

Para quem prefere rodar na própria máquina, sem servidor. Cada pessoa precisa de Node.js 20.11+ e das credenciais das APIs.

```bash
cd mcp-advbox-legalmail
npm install
npm run build
```

**Claude Desktop** — em *Configurações → Desenvolvedor → Editar configuração*, adicione:

```json
{
  "mcpServers": {
    "advbox-legalmail": {
      "command": "node",
      "args": ["/caminho/completo/mcp-advbox-legalmail/dist/entry/stdio.js"],
      "env": {
        "ADVBOX_API_TOKEN": "seu-token",
        "LEGALMAIL_API_KEY": "sua-chave"
      }
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add advbox-legalmail \
  --env ADVBOX_API_TOKEN=seu-token --env LEGALMAIL_API_KEY=sua-chave \
  -- node /caminho/completo/mcp-advbox-legalmail/dist/entry/stdio.js
```

No modo local não há chave de acesso; o nível de acesso vem de `MCP_LOCAL_ROLE` (padrão `admin`).

**Servidor HTTP próprio (VPS, contêiner):** `npm start` sobe o mesmo endpoint em `PORT`/`HOST`. Coloque um proxy com HTTPS na frente antes de expor à internet.

## Configuração

Todas as variáveis estão descritas em [`.env.example`](.env.example).

| Variável | Obrigatória | Descrição |
| --- | --- | --- |
| `ADVBOX_API_TOKEN` | uma das duas | Token da API do ADVBOX |
| `LEGALMAIL_API_KEY` | uma das duas | Chave da API do LegalMail |
| `MCP_ACCESS_KEYS` | no modo HTTP | `nome:papel:chave`, separadas por vírgula |
| `MCP_LOCAL_ROLE` | não | Papel no modo local (padrão `admin`) |
| `MCP_MAX_RESPONSE_CHARS` | não | Tamanho máximo de resposta (padrão 60000) |
| `UPSTREAM_TIMEOUT_MS` | não | Tempo limite por chamada (padrão 30000) |
| `MCP_MAX_FILE_BYTES` | não | Tamanho máximo de arquivo (padrão 10 MB) |
| `ADVBOX_RATE_LIMIT_PER_MINUTE` | não | Teto por minuto (padrão 25, máx. 30) |
| `LEGALMAIL_RATE_LIMIT_PER_MINUTE` | não | Teto por minuto (padrão 50, máx. 60) |
| `LOG_LEVEL` | não | `debug`, `info`, `warn`, `error` ou `silent` |

Só é registrada a integração que tem credencial: sem `LEGALMAIL_API_KEY`, as ferramentas `legalmail_*` simplesmente não aparecem.

## Solução de problemas

| Sintoma | Causa provável | O que fazer |
| --- | --- | --- |
| `/health` responde `configuracao_invalida` | Segredo faltando ou malformado | A resposta lista o problema; corrija o segredo |
| Claude não conecta / erro 401 | Chave errada ou removida | Confira a URL; gere nova chave se preciso |
| `erro.tipo = autenticacao` (advbox) | Token do ADVBOX inválido | Atualize `ADVBOX_API_TOKEN` |
| `erro.tipo = permissao` (advbox, HTTP 403) | Restrição de IP na chave do ADVBOX | O Cloudflare não tem IP fixo. Libere o acesso no ADVBOX ou use a instalação local / servidor próprio com IP fixo |
| `erro.tipo = autenticacao` (legalmail) | Chave do LegalMail inválida ou revogada | Atualize `LEGALMAIL_API_KEY` |
| `erro.tipo = saldo_insuficiente` | Créditos do LegalMail acabaram | Recarregue no Painel da API |
| `erro.tipo = limite_requisicoes` | Ritmo de chamadas alto demais | Aguarde o prazo em `tentar_novamente_em_segundos`; não insista |
| `erro.tipo = permissao` em rotas `tasks` do LegalMail | Módulo Gestor de Tarefas inativo | Ative o módulo ou use `lawsuit/assign` |
| Ferramenta não aparece | Papel insuficiente ou integração sem credencial | Veja `servidor_status` |
| `meta.truncado` na resposta | Resultado maior que o limite | Refine filtros ou pagine com `limit`/`offset` |

Logs: no Cloudflare, Worker → **Logs**. Cada linha é um JSON com `event`, `usuario`, `nome` da ferramenta, `ok` e `ms`.

## Desenvolvimento e testes

```bash
npm install
npm run check        # verificação de tipos + todos os testes
npm test             # compila e roda os testes
npm run dev:worker   # roda o Worker localmente (crie .dev.vars a partir de .dev.vars.example)
```

Estrutura:

```
src/
  core/         configuração, autenticação, confirmação, ritmo, cliente HTTP, arquivos, erros
  advbox/       cliente e ferramentas do ADVBOX
  legalmail/    catálogo (gerado do OpenAPI), política de acesso, cliente e ferramentas
  entry/        worker.ts (Cloudflare) · node-http.ts (Node) · stdio.ts (local)
  server.ts     montagem do servidor MCP
  httpHandler.ts  endpoint HTTP sem estado
scripts/        keygen · smoke · sync-legalmail-spec
test/           unidades, ferramentas contra APIs simuladas e ponta a ponta
```

**Atualizar o catálogo do LegalMail** quando a API ganhar endpoints novos:

```bash
npm run legalmail:sync   # baixa o OpenAPI oficial e regenera src/legalmail/catalog.generated.ts
npm run check            # os testes acusam rota renomeada/removida que a política ainda cite
```

Endpoints novos entram automaticamente com a regra padrão (GET = leitura; POST/PUT = escrita; DELETE = escrita com confirmação). Revise `src/legalmail/policy.ts` se algum deles for sensível.

## O que foi e o que não foi validado

**Validado por testes automatizados** (157 testes): configuração, autenticação, papéis, confirmação em duas etapas, controle de ritmo, tratamento de cada código de erro das duas APIs, uploads, cortes de resposta, monitoramento de intimações e o protocolo MCP de ponta a ponta com o cliente oficial do SDK — em HTTP, em stdio e no runtime real do Cloudflare Workers (workerd) rodando localmente.

**Validado contra a API real do ADVBOX (somente leitura):** todas as ferramentas de consulta foram executadas pelo servidor contra a conta do escritório — configurações, clientes, processos, movimentações, histórico, tarefas, lançamentos e intimações (inclusive uma varredura completa pelo cursor, que fechou com o total informado pela API). As rotas e os filtros foram conferidos um a um; o que a API real mostrou diferente da fonte inicial foi corrigido (rota de publicações, chave `lawsuit_types`, total de registros na paginação).

**Revisão independente:** o código passou por uma revisão separada de segurança e correção. Ela não encontrou brecha de autenticação nem de papéis e apontou 10 defeitos, todos corrigidos e cobertos por testes de regressão (`test/review.test.ts`).

**Limite conhecido do modo Cloudflare:** o controle de ritmo, a pausa após `429` e o registro de tokens já usados vivem na memória de cada instância do Worker. Para o volume de um escritório o Cloudflare normalmente mantém uma única instância ativa, mas isso não é garantido: se duas instâncias atenderem ao mesmo tempo, cada uma aplica os limites por conta própria. O teto conservador (50 de 120 requisições por minuto) existe para absorver esse caso.

**Contrato do LegalMail:** vem do OpenAPI oficial publicado pela própria LegalMail e do guia oficial para agentes de IA.

**Ainda não executado contra a API real:**

- **Escritas no ADVBOX** (criar/atualizar cliente, processo, tarefa, movimentação e lançamento). Nada foi criado nem alterado na conta durante os testes. As rotas existem (confirmado sem alterar dados), mas os nomes dos campos de envio vêm do conector de comunidade `n8n-nodes-advbox`. Faça o primeiro uso de cada uma com um registro de teste; se a API recusar um campo, o erro vem estruturado com o detalhe devolvido por ela.
- **LegalMail inteiro.** O contrato vem do OpenAPI oficial e do guia oficial para agentes, mas nenhuma chamada real foi feita (não havia chave).

**Antes de liberar para a equipe, rode `npm run smoke`** e teste uma consulta de cada tipo.
