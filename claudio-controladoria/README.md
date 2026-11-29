# CLÁUDIO — Controladoria Inteligente

Assistente da Controladoria jurídica com dois painéis operacionais independentes
(intimações judiciais e intimações administrativas) e uma Central de Comando.
Usa o Claude como cérebro, mas quem decide **quando** ele pode agir sozinho é o
usuário, e essa decisão é imposta pelo backend, não pelo prompt.

> Este projeto vive na pasta `claudio-controladoria/` e não tem relação com o
> EcclesiaGest, que ocupa o restante deste repositório.

## Situação

| Fase | Entrega | Situação |
|---|---|---|
| 1 | Análise do ambiente e arquitetura | Feita (Windows do usuário ainda não inspecionado) |
| 2 | Estrutura do software e banco | Feita e testada |
| 3 | Interface dos três painéis | Feita e testada em navegador; janela nativa do Windows não validada |
| 4 | Controle de autonomia | Feita e testada (15 cenários obrigatórios) |
| 5 | Motor de inteligência | Núcleo feito e testado contra servidor de teste, com trava de modelo; **não validado com modelo real** |
| 6 | Base de conhecimento | Estrutura feita e testada; conteúdo real aguarda os arquivos do usuário |
| 7 a 14 | Painéis com dados reais, voz, integrações, motor, implantação | Não iniciadas |

Detalhes em [`docs/03-plano-e-progresso.md`](docs/03-plano-e-progresso.md).

## O que já funciona

- Três modos (MANUAL, AUTÔNOMO, PAUSADO) guardados no banco. Reinício cai sempre em MANUAL.
- "Cláudio, aja sozinho", "Cláudio, não aja sozinho" e "Cláudio, pause todas as operações autônomas",
  por texto e pelo canal de comando de voz; o mesmo pela chave de modo da interface.
- Só usuário autenticado e com permissão muda o modo. Documento, e-mail, intimação, página
  ou resposta do modelo nunca valem como comando; a tentativa fica registrada.
- Desativar cancela o que estava planejado e interrompe o que estava rodando num ponto seguro.
- Histórico de autonomia e trilha de auditoria imutáveis, encadeados por hash.
- Painéis judicial e administrativo com tabelas, filas e indicadores separados (ainda sem fonte de dados).
- Base de conhecimento: importa .txt, .md, .docx e .pdf com texto; cada orientação tem fonte, código, versão,
  categoria e situação de aprovação; só o titular aprova; a consulta para execução só devolve orientação aprovada
  do fluxo certo; conflito aberto bloqueia o uso das orientações envolvidas.

- Motor de inteligência com endereço, chave e modelo configuráveis e **trava de modelo**: resposta de outro
  modelo é descartada e o Cláudio nunca troca de modelo sozinho. Ainda não validado com um modelo real.

O que **não** existe ainda: validação com modelo real, memória persistente, o conteúdo real da base de conhecimento, captura de intimações,
voz por microfone, integração com o ADVBox. Nada disso é simulado na interface.

## Instalar e rodar (Windows)

Requisitos: Windows 10 ou 11 e Python 3.11 ou mais novo.

```powershell
cd claudio-controladoria
py -m venv .venv
.venv\Scripts\activate
pip install -e ".[desktop]"
claudio
```

`claudio` sobe o serviço local em `http://127.0.0.1:8765` e abre a janela. Sem o extra
`desktop`, abre no navegador padrão. No primeiro acesso você cria a conta do titular.

Os dados ficam em `%LOCALAPPDATA%\Claudio` (banco, backups). Configurações em `.env.example`.

## Testes

```powershell
pip install -e ".[dev]"
playwright install chromium   # só para os testes de interface
pytest
```

214 testes. Os de interface (`tests/e2e`) são pulados se não houver Chromium.

## Documentação

1. [Análise do ambiente](docs/01-analise-do-ambiente.md)
2. [Arquitetura e decisões](docs/02-arquitetura.md)
3. [Plano e progresso](docs/03-plano-e-progresso.md)
4. [Riscos e custos](docs/04-riscos-e-custos.md)
5. [Pesquisa: NotebookLM, ADVBox e voz](docs/05-pesquisa-integracoes.md)
6. [Motor de inteligência e trava de modelo](docs/06-motor-de-inteligencia.md)
