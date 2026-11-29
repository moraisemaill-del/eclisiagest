# 1. Análise do ambiente

Feita em 29/11/2026.

## Onde o desenvolvimento aconteceu

A sessão de desenvolvimento roda num contêiner Linux na nuvem, **não no Windows do usuário**.
Nenhum computador estava conectado à sessão, então o ambiente Windows não foi inspecionado.

| Item | Encontrado |
|---|---|
| Sistema | Linux, x86-64, 15 GB de memória, 60 GB livres |
| Python | 3.13 |
| Node.js | 22 |
| SQLite | 3.53 |
| Navegador para testes | Chromium (Playwright) |
| Chave da API da Anthropic | Não disponível |
| ADVBox | Acesso de leitura confirmado: `GET /api/v1/settings` respondeu 200 |

O que só pode ser verificado na máquina do usuário:

- versão do Windows e do Python instalados;
- presença do WebView2 (vem com o Windows 11; no 10 costuma estar instalado pelo Edge);
- microfone, alto-falantes e seus drivers (Fase 10);
- antivírus ou política de rede que bloqueie o serviço local em `127.0.0.1`.

## Projeto e arquivos existentes

Os dois repositórios disponíveis (`eclisiagest` e `eclisiagestt`) têm conteúdo idêntico: o
**EcclesiaGest**, um sistema web de gestão eclesiástica em React, TypeScript e Firebase.
Não há nele código, dado ou procedimento da Controladoria.

Decisões tomadas:

- O Cláudio foi criado numa pasta nova, `claudio-controladoria/`, no repositório `eclisiagest`.
  Nenhum arquivo existente foi alterado, portanto não houve o que copiar de segurança.
- Nada foi gravado em `eclisiagestt`, para não manter duas cópias divergentes.
- Recomendação: mover o Cláudio para um repositório próprio. Misturar um sistema jurídico com
  um sistema de igrejas no mesmo repositório confunde histórico, permissões e publicação.

## Recursos disponíveis para o projeto

- **ADVBox**: API REST acessível. A resposta de `settings` trouxe usuários, origens, tipos de
  tarefa, fases, tipos de processo e dados financeiros, o que confirma que a conta está ativa.
  Só foi feita essa leitura; nenhum dado do escritório foi gravado no projeto.
- **Google Drive, Docs, Sheets, Gmail e Agenda**: há conectores na sessão de desenvolvimento.
  Eles servem ao desenvolvedor, não ao produto: o Cláudio instalado no Windows precisará das
  suas próprias credenciais para cada integração.
- **NotebookLM**: nenhum acesso. Ver `05-pesquisa-integracoes.md`.

## Pendências desta fase

1. Inspecionar o Windows do usuário (conectar o computador à sessão ou rodar o instalador lá).
2. Receber os arquivos da base de conhecimento.
3. Definir as fontes autorizadas de intimações.
