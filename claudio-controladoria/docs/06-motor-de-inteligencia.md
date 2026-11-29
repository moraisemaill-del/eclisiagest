# 6. Motor de inteligência e trava de modelo

## O que existe (núcleo da Fase 5)

- **Cliente** no formato da API de mensagens da Anthropic, pelo SDK oficial, com endereço,
  chave e modelo configuráveis. Serve para a API oficial e para qualquer serviço que fale o
  mesmo formato em `/v1/messages`, inclusive um gateway rodando no próprio computador.
- **Trava de modelo**, ligada por padrão, implementada no Cláudio e não no serviço:
  - o pedido leva sempre o modelo configurado, pelo nome; `auto` é recusado na configuração;
  - cada resposta é conferida pelo nome do modelo que respondeu; se for outro, a resposta é
    **descartada**, nada dela é usado e o fato vai para a auditoria (`brain.model_drift`);
  - limite estourado, sobrecarga ou queda: espera (respeitando o tempo pedido pelo serviço,
    com teto) e repete o **mesmo** modelo, até três vezes; depois informa a falha;
  - nenhum "modelo reserva" é pedido ao serviço.
- **Conversa na Central de Comando**: o que não é comando de autonomia vai para o motor.
  Os comandos de autonomia continuam resolvidos por regra, sem sair do computador.
- **Cinco ferramentas, todas de leitura**: consultar painel, ver intimação, consultar a base
  de conhecimento, consultar operações e consultar o modo de operação. Não existe ferramenta
  que mude o modo, autorize operação ou aprove orientação.
- **Auditoria de cada chamada**: modelo configurado, modelo que respondeu, tokens e tentativa.
  O texto da conversa não é gravado.
- **Tela**: em Configurações, o bloco "Motor de inteligência" mostra endereço, modelo, estado
  da trava e o botão **Testar conexão**. A chave nunca é exibida.

## O que foi e o que não foi comprovado

Comprovado por teste automatizado (`tests/test_brain.py`), contra um servidor local que imita o
formato da API: a trava, as esperas, as recusas, o laço de ferramentas e a impossibilidade de o
modelo alterar o modo de operação.

**Não comprovado: a conversa com um modelo de verdade.** Nenhuma chave real foi usada. A
primeira validação real é o botão "Testar conexão" no computador do usuário.

Limite conhecido da trava: ela confia no nome de modelo que o serviço devolve na resposta. Um
intermediário que troque o modelo e continue devolvendo o nome pedido não é detectável daqui.

## Como configurar

Crie um arquivo chamado `.env` dentro da pasta `claudio-controladoria` (ele não vai para o
repositório). A chave é colada nesse arquivo, no seu computador, e em nenhum outro lugar.

### API oficial da Anthropic

```
CLAUDIO_BRAIN_API_KEY=cole-aqui-a-chave
CLAUDIO_BRAIN_MODEL=claude-opus-5-5
```

### FreeLLMAPI rodando neste computador

O endereço aparece no painel do FreeLLMAPI, em Chaves, "Chave de API unificada", campo
"URL base". Use o botão "Copiar" para a chave.

```
CLAUDIO_BRAIN_BASE_URL=http://127.0.0.1:31415
CLAUDIO_BRAIN_API_KEY=cole-aqui-a-chave-unificada
CLAUDIO_BRAIN_MODEL=nome-exato-de-um-modelo
```

- O **modelo** precisa ser o nome exato de um modelo da aba "Modelos" do FreeLLMAPI. `auto`,
  `auto:fast` e `auto:smart` são recusados, porque deixam o serviço escolher.
- Se o "Testar conexão" disser que respondeu um modelo com nome diferente do configurado, há
  dois casos. Se for **o mesmo modelo com outro nome** (por exemplo, com o prefixo do provedor),
  acrescente esse nome em `CLAUDIO_BRAIN_ACCEPTED_MODELS`. Se for **outro modelo**, é a troca
  que a trava existe para barrar.
- O FreeLLMAPI precisa estar aberto enquanto o Cláudio estiver em uso.

Depois de salvar o `.env`, feche e abra o Cláudio, vá em Configurações e clique em
**Testar conexão**.

### Ressalva sobre sigilo

Com um gateway de planos gratuitos, o teor que o Cláudio enviar segue para o provedor do modelo
escolhido, sob os termos desse provedor. Fixar um modelo reduz isso a uma empresa só; conferir
os termos dela antes de enviar dado de cliente é decisão do usuário.

A chave no `.env` fica em texto no disco. É provisório: a guarda no Gerenciador de Credenciais
do Windows entra junto com a tela de edição dessas configurações.

## O que falta na Fase 5

- validação com modelo real;
- memória persistente (hoje o histórico da conversa vive só enquanto o programa está aberto);
- ferramentas com efeito, que passam pelo portão de execução (chegam com os painéis);
- detecção de conflito por sentido e classificação sugerida na base de conhecimento;
- tela para editar endereço, modelo e chave, com a chave no cofre do Windows;
- medição de custo e de qualidade por modelo.
