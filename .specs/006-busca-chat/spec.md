# Spec 006 — Busca e chat

**GOAL** — Permitir que uma pessoa encontre trechos de reuniões autorizadas por busca textual ou semântica e, no desktop, faça uma pergunta sobre uma ou várias reuniões do workspace ativo. A resposta cita a reunião e o timestamp da transcrição ou informa que a evidência disponível é insuficiente.

**DONE MEANS**

- A primeira fatia entrega uma pergunta no detalhe de uma reunião sincronizada, com recuperação textual na API, resposta do Codex no desktop e citação clicável no trecho de origem.
- A busca global combina busca textual e semântica em pt-BR sobre segmentos finais das reuniões autorizadas. O usuário pode selecionar várias reuniões do mesmo workspace para uma pergunta. As respostas apontam para as fontes correspondentes.
- Revogar acesso ou excluir uma reunião impede novas consultas ao conteúdo. A exclusão remove os dados derivados, inclusive os vetores. A evidência cobre autorização, ausência de suporte, isolamento do Codex, privacidade de logs e exclusão.

**NEVER**

- Enviar áudio, credenciais da conta Pauta, notas, resumos ou segmentos fora do escopo ao Codex. Manter tokens do Codex exclusivamente no fluxo local da Spec 004.
- Classificar resultados ou calcular limites sobre conteúdo de outro tenant, de reuniões privadas de terceiros ou de compartilhamentos revogados. `owner` e `admin` do workspace seguem a mesma política de leitura da Spec 005.
- Habilitar ferramentas no Codex, usar fallback para serviço pago, executar migrações em banco real ou usar conteúdo real de reuniões nas fixtures.
- Entregar automações, servidor MCP ou dashboard web neste marco.

## Referências e decisões de entrada

- O [Roadmap](../../ROADMAP.md) define o marco e as dependências. A [Spec 004](../004-codex-resumo/spec.md) fornece a sessão individual e o runner local. A [Spec 005](../005-api-auth-workspaces/spec.md) fornece autenticação, workspace ativo, política de visibilidade e exclusão. O [PRD](../../docs/PRD.md#rag-e-mcp) define autorização antes da busca e remoção dos índices.
- O mantenedor aprovou `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` em QUInt8 para inferência local, com 384 dimensões. A primeira fatia usa apenas a busca textual. A busca semântica é necessária para concluir a Spec 006. [Issue #6](https://github.com/techBPO/pauta-ai/issues/6) · [Evidências](embeddings.md)
- O [Spike S4](../001-spikes/evidencias.md#s4-elegibilidade-do-codex) validou resumo com a conta individual no desktop. A validação manual do chat usa a mesma fronteira, com dados sintéticos. Se o chat não for elegível, a geração fica bloqueada até uma decisão sobre uma alternativa oficial. A busca da conta Pauta continua disponível.

## 1. Busca e autorização

- A API autentica pela sessão Pauta e aplica em uma mesma consulta o workspace solicitado, a associação atual do usuário e a visibilidade da reunião. A leitura segue a política da Spec 005 para reunião própria, compartilhada explicitamente e visível ao workspace. Apenas segmentos com `final = true` entram no corpus consultado. A política vale tanto para o conjunto global quanto para uma seleção explícita de reuniões.
- A autorização vem antes da correspondência textual, da distância vetorial, do ranking e do limite. Resultado vazio, contagem, erro e resposta da busca não denunciam a existência de reunião inacessível. Seleção explícita com algum ID inexistente ou inacessível recebe a mesma resposta `404` nos dois casos. Alterações em reuniões inacessíveis não mudam os hits do usuário.
- Cada resultado contém a identidade da reunião e do segmento, trecho da transcrição e timestamp de origem. O texto da primeira fatia usa a configuração portuguesa do PostgreSQL. Na fatia semântica, a vetorização é local à implantação, com modelo e versão pinados após a decisão da issue #6. Conteúdo pendente ou com falha de vetorização continua pesquisável pelo texto.
- Indexação e reindexação preservam o vínculo com o segmento original. Reexecuções são idempotentes. Tanto a exclusão explícita quanto a purga da Spec 005 removem os dados derivados por cascata. A autorização de busca consulta o estado atual da reunião e das concessões, inclusive quando a atualização dos vetores está pendente.

## 2. Pergunta no desktop

- A pessoa envia a pergunta ao selecionar **Perguntar**. A tela informa que a pergunta e os trechos recuperados autorizados serão enviados ao ChatGPT pelo plano individual. A busca pode funcionar com a sessão Pauta sem conectar o ChatGPT. O chat de workspace exige ambas as sessões, conexão e um workspace ativo. O fluxo local existente da Spec 004 continua disponível conforme suas próprias regras.
- O desktop pede à API um conjunto limitado de trechos a cada pergunta. Monta o turno com a pergunta e o texto desses trechos, trata a transcrição como dado e roda o Codex isolado pelo fluxo da Spec 004. Sem trechos recuperados, mostra insuficiência de evidência sem chamar o Codex. O orçamento de trechos e bytes faz parte do contrato e deve ter limites testados.
- O resultado é validado integralmente antes de ser mostrado. Uma resposta fundamentada deve referenciar ao menos um dos trechos efetivamente enviados naquele turno. A referência é vinculada à reunião e ao segmento de origem. A aplicação deriva título e timestamp dos dados recuperados, rejeita saída malformada ou referência fora do conjunto do turno e oferece um estado de evidência insuficiente. O teste de referência comprova a origem da citação. A fidelidade da resposta é verificada também com exemplos sintéticos de conteúdo com e sem suporte.
- Antes de mostrar uma resposta remota, o desktop confirma que o workspace, a sessão e o acesso a todos os trechos enviados continuam válidos. Ao abrir uma citação, reutiliza o fluxo de detalhe autorizado e aponta para o timestamp da transcrição. Revogação observada, exclusão, troca de escopo ou logout descartam o resultado. Cópias `remote_readonly` e respostas anteriores não servem de contexto para novas perguntas. O estado da tela vive em memória e é limpo ao trocar de escopo.
- Erros de rede, autenticação, elegibilidade, cota ou validação têm mensagens próprias e preservam a transcrição. A API e o desktop registram apenas metadados operacionais necessários, como código de erro, sem pergunta, resposta, termos de busca, trechos, vetores ou credenciais. A revalidação impede a exibição de um resultado após revogação detectada, mesmo que a solicitação já tenha sido enviada pelo desktop enquanto o acesso era válido.

## 3. Critérios de aceite

1. Em um workspace de teste, o usuário abre uma reunião sincronizada, pergunta por um fato presente em um segmento final e recebe uma resposta com timestamp igual ao da fixture. O clique abre a transcrição no segmento correspondente. Conteúdo sintético fora dos trechos recuperados não sustenta resposta.
2. Com duas reuniões autorizadas, uma pergunta pode citar ambas. Busca textual encontra um termo da fixture. Busca semântica encontra um trecho de referência com formulação diferente em pt-BR. Trechos parciais, reunião privada de terceiro, outro workspace e acesso revogado ficam fora da busca e do turno do Codex.
3. Testes de propriedade e de integração com PostgreSQL descartável comprovam que adicionar, reordenar ou alterar segmentos inacessíveis não modifica os resultados do ator. Cobrir `private`, `shared`, `workspace`, remoção de membro, retirada de concessão, exclusão explícita e purga pelo workspace, com os limites aplicados após o filtro.
4. Testes com runner simulado comprovam zero envio sem ação explícita, zero chamada do Codex em busca sem evidência, rejeição de IDs inventados ou fora do escopo, timestamp vindo da fonte, recusa de ferramentas, descarte de resposta em voo após mudança de acesso e preservação da transcrição em 403/429. Usar canários sintéticos para verificar ausência de conteúdo e segredos nos logs.
5. `pnpm verify` passa. A evidência registra o teste de banco com vetores reais, o roteiro e o resultado da validação no Windows e os limites conhecidos. Os testes automatizados não usam conta ou chamada real ao Codex.
