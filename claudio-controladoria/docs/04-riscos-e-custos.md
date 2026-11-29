# 4. Riscos técnicos e custos

## Riscos

| Risco | Efeito | Tratamento |
|---|---|---|
| Dados de clientes enviados à API da Anthropic | Teor de intimações sai do escritório | Decisão do usuário antes da Fase 5. Conferir a política de retenção vigente da Anthropic; enviar só o necessário; avaliar anonimização de nomes e documentos. Sigilo profissional e LGPD se aplicam. |
| Instrução escondida em intimação ou documento | Tentar fazer o Cláudio agir | Já tratado na base: conteúdo nunca é comando, o modelo não terá ferramenta de autonomia e toda ação passa pelo portão. Continua sendo o principal risco da Fase 5 em diante e terá testes próprios. |
| Qualquer pessoa na sala fala "Cláudio, aja sozinho" | Ativação indevida por voz | Padrão: confirmação falada e sessão aberta de quem tem permissão. Pode ser desabilitada por completo. Reconhecimento de locutor fica como opção para a Fase 10. A confirmação reduz o risco, não o elimina. |
| Base de conhecimento do NotebookLM não é exportável por API | Atraso na Fase 6 | Trabalhar com os arquivos originais. Ver `05-pesquisa-integracoes.md`. |
| ADVBox só lista publicações por processo e limita a 30 leituras por minuto | Monitoramento lento em carteiras grandes | Usar `last_movements` com janela de datas e buscar publicações só dos processos que mudaram. Validar na Fase 11; os limites vieram de trechos de busca, não da leitura direta da documentação. |
| Prazo calculado errado pelo modelo | Perda de prazo | O Cláudio registra a base do prazo e a fonte; prazo sem base clara vira pendência para conferência humana. Cálculo de prazo processual por regra, não por modelo, sempre que possível. |
| Janela nativa e voz não testadas em Windows | Falha na primeira execução | O inicializador cai para o navegador se a janela não abrir. Validar na máquina do usuário antes de declarar pronto. |
| SQLite com mais de um posto de trabalho | Travamentos | SQLite atende um posto. Para rede, PostgreSQL: o código já não depende do SQLite. |
| Queda de energia no meio de uma operação | Trabalho pela metade em sistema externo | Operações têm chave de idempotência e etapas; ao reiniciar, o que estava em execução vira "interrompida, precisa de tratamento", com o número de etapas feitas. |
| Alguém edita o arquivo do banco por fora | Adulteração de histórico | A cadeia de hashes denuncia. Não impede quem tem acesso ao disco: backup externo periódico é a defesa real. |
| Projeto dentro do repositório de outro sistema | Confusão de histórico e permissões | Mover para repositório próprio. |
| Código ainda não está no GitHub | Perda do trabalho se o contêiner expirar | O envio foi recusado por falta de permissão. Há commits locais e um arquivo compactado entregue ao usuário. |

## Custos

### Sem custo de licença

Python, FastAPI, SQLAlchemy, Alembic, SQLite, pywebview, pytest e Playwright são de código
aberto. O Cláudio roda no computador do usuário: não há servidor nem hospedagem.

### API da Anthropic (Fase 5 em diante)

Preços de tabela consultados em novembro de 2026, por milhão de tokens:

| Modelo | Entrada | Saída |
|---|---|---|
| Claude Opus 5.5 (previsto como padrão) | US$ 4 | US$ 20 |
| Claude Sonnet 5.5 | US$ 2 | US$ 10 |
| Claude Haiku 5.5 | US$ 0,10 | US$ 0,50 |

**Estimativa, não medição.** Supondo que analisar uma intimação consuma cerca de 8 mil tokens
de entrada (instruções, procedimento aplicável e teor) e 3 mil de saída, o custo por intimação
no Opus 5.5 fica perto de US$ 0,09. Com mil intimações por mês, algo em torno de US$ 90, mais
o uso da conversa. O cache de prompt reduz a parte repetida da entrada. O volume real da
Controladoria ainda não é conhecido; a Fase 5 medirá o consumo de verdade e este número será
substituído. A escolha de um modelo mais barato para triagem é decisão do usuário.

### ADVBox

O acesso à API já existe. Não identifiquei cobrança adicional por uso; a documentação fala em
acesso "para parceiros e integradores aprovados", a confirmar com o ADVBox.

### Voz (Fase 10)

As opções locais avaliadas são gratuitas. A alternativa comercial de palavra de ativação
(Picovoice) teria encerrado o plano gratuito em junho de 2026, segundo fonte de terceiros.
Serviços de voz em nuvem têm custo e mandam áudio ou texto para fora; ficam como opcional.

### Tempo do usuário

O custo que mais pesa no cronograma: reunir os arquivos da base de conhecimento, revisar e
aprovar os procedimentos importados (Fase 6) e validar o comportamento nos dois painéis.
