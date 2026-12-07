# Plano de execução — Spec 006

A [spec](spec.md) define o aceite. Cada fatia de produto parte da anterior integrada. As fronteiras abaixo apontam os arquivos que podem mudar e os padrões existentes para reutilizar.

## Fatia 0 — Descoberta e decisão do modelo

| Área | Referência | API ou padrão a reutilizar |
| --- | --- | --- |
| Sessão e leitura | [`plugins/auth.ts`](../../apps/api/src/plugins/auth.ts), [`routes/meetings.ts`](../../apps/api/src/routes/meetings.ts) (`GET /v1/meetings`), [`shared/src/authz.ts`](../../packages/shared/src/authz.ts) | `createRequireAuth` e filtro SQL de workspace, membership e visibilidade. Usar o ator da sessão. |
| Persistência | [`schema.prisma`](../../packages/database/prisma/schema.prisma), [`routes/workspaces.ts`](../../apps/api/src/routes/workspaces.ts) | `TranscriptSegment` guarda `id`, `meetingId`, `startMs`, `endMs`, `text` e `final`. Cascata de reunião para segmento. Prisma SQL parametrizado e tratamento existente de purga. |
| Busca textual | [PostgreSQL 17 — busca textual](https://www.postgresql.org/docs/17/textsearch-controls.html), [consultas `WITH`](https://www.postgresql.org/docs/17/queries-with.html) | `to_tsvector`, `plainto_tsquery`, `ts_rank_cd`. `WITH … AS MATERIALIZED` permite delimitar segmentos autorizados antes de aplicar a busca e o ranking. |
| Busca vetorial | [pgvector](https://github.com/pgvector/pgvector), [`docker-compose.yml`](../../infra/docker-compose.yml) | Imagem PostgreSQL 17 com pgvector disponível. A fatia vetorial habilita a extensão na migration. Busca exata por distância cosseno (`<=>`) aplicada ao conjunto autorizado. |
| Codex e sincronização | [`ai/codex.rs`](../../apps/desktop/src-tauri/src/ai/codex.rs), [`ai/mod.rs`](../../apps/desktop/src-tauri/src/ai/mod.rs), [`sync/client.rs`](../../apps/desktop/src-tauri/src/sync/client.rs) | `run_codex_summary` mostra o transporte isolado, o turno com `outputSchema` e a recusa de ferramentas. O cliente de sync já autentica a API Pauta e renova a sessão. Cada credencial permanece no seu fluxo. |
| Citação e testes | [`MeetingDetailView.tsx`](../../apps/desktop/src/components/MeetingDetailView.tsx), [`App.test.tsx`](../../apps/desktop/src/App.test.tsx), [`tests/codex.rs`](../../apps/desktop/src-tauri/tests/codex.rs), [`meetings.integration.test.ts`](../../apps/api/src/routes/meetings.integration.test.ts) | Reutilizar o clique em evidência, o destaque da transcrição, o runner stdio simulado e o banco descartável da Spec 005. |

**Decisão de entrada.** A comparação com um corpus sintético comum em pt-BR levou à aprovação de `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` em QUInt8 em 07/12/2026. A Fatia 3 usará a revisão pinada, o tokenizer e a receita de quantização do benchmark. A Fatia 0 registra os resultados e as instruções de reprodução. [Issue #6](https://github.com/techBPO/pauta-ai/issues/6) · [Evidências](embeddings.md)

## Fatia 1 — Pergunta sobre uma reunião com busca textual e citação

**Fronteira.** `packages/shared/src/` (contrato e testes), `apps/api/src/routes/` (busca e validação de fontes), `apps/api/src/server.ts` (registro), `apps/desktop/src-tauri/src/{ai,sync}/`, `apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src-tauri/tests/codex.rs` e `apps/desktop/src/{App.tsx,App.test.tsx,components/,lib/backend.ts}`. A fatia usa as linhas existentes de `TranscriptSegment`.

- Implementar `POST /v1/search` com schema estrito, sessão Pauta e um ID de reunião no primeiro recorte. O corpo evita termos de consulta na URL. Derivar a lista de segmentos finais autorizados com o predicado da rota de reuniões. Usar a configuração portuguesa e ranking textual somente sobre essa lista. Fixar limites de pergunta, quantidade e bytes dos trechos, com ordenação estável em caso de empate. Retornar os campos de origem necessários para a citação.
- Implementar a revalidação de acesso dos trechos de um turno com uma consulta autenticada e limitada a IDs, reutilizando o mesmo predicado. Usar dados atuais, sem confiar na seleção do cliente ou na existência anterior do segmento. Retornar somente confirmação ou erro uniforme. Manter respostas sem cache com o padrão da API, inclusive em caso de erro.
- Extrair o transporte comum de `ai/codex.rs` mantendo o resumo com seu schema, validação e comportamento existentes. Para chat, rodar um turno efêmero separado com saída estrita `answered` ou `insufficient_evidence`. Referências precisam pertencer ao conjunto daquele turno. Carregar o contexto pela sessão Pauta, executar pelo cofre local do Codex e revalidar sessão, workspace e todos os trechos antes de publicar a resposta. Nenhum mutex de armazenamento deve ficar retido durante I/O.
- Adicionar a ação **Perguntar** no detalhe e usar o comportamento já existente de clique em evidência para abrir e destacar o trecho. Preservar as mensagens de 403/429 e limpar uma resposta em voo quando o escopo muda. O comando de pergunta não passa pela máquina de estados de resumo e não grava resposta ou pergunta no SQLite.

**Prova.** Integração PostgreSQL com resultado conhecido, `final = false`, outro workspace, reunião privada e revogação. Property test da independência em relação a trechos fora do escopo. Testes Rust com runner simulado para prompt, citação, recusa de ferramentas, 403/429, ausência de suporte e revogação em voo. Teste de interface do clique até o trecho com timestamp de fixture. Com o banco descartável provisionado, rodar `pnpm --filter @pauta/api test:integration`. No Windows, rodar `pnpm --filter @pauta/desktop test`, `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --test codex` e `pnpm verify`.

## Fatia 2 — Busca global e pergunta sobre várias reuniões

**Fronteira.** Os mesmos contratos, rotas, comandos e componentes de desktop da Fatia 1, incluindo a nova tela de busca e seus testes. As políticas de membro e compartilhamento continuam nas fronteiras da Spec 005.

- Abrir busca textual no workspace ativo e permitir uma seleção limitada de reuniões. Manter a distinção entre busca global e seleção explícita. Uma seleção com qualquer reunião inacessível ou inexistente falha uniformemente. Aplicar o mesmo limite global após autorização e ranking.
- Suportar referências de duas ou mais reuniões sem misturar identidades de origem. Revalidar o conjunto inteiro do turno, mesmo quando o Codex só cita parte dele. Na navegação para uma citação, usar o detalhe autorizado da reunião correspondente e tratar exclusão ou revogação como indisponibilidade.
- Manter na interface apenas os resultados do escopo atual. Testar troca de usuário e workspace enquanto a busca ou a resposta está em trânsito. Conteúdo removido nunca reaparece por resposta tardia.

**Prova.** Fixture com duas reuniões autorizadas e outras inacessíveis com termos idênticos. Verificar busca global, seleção explícita, duas citações com timestamps diferentes, preservação do resultado ao alterar conteúdo invisível e remoção ao revogar. Conferir a tela no Windows e executar `pnpm verify`.

## Fatia 3 — Busca semântica local e ciclo dos índices

**Fronteira.** `packages/database/prisma/{schema.prisma,migrations/}`, `packages/database/src/` (testes e consultas), `apps/api/src/` (indexação, busca e testes), contratos e tela de busca da Fatia 2. Alteração de manifesto ou lockfile somente para o motor local aprovado. A imagem atual já contém pgvector.

- Fixar a versão, dimensão e configuração do modelo aprovado. Criar migration versionada para a extensão e a relação vetorial com chave por segmento e versão de modelo, com `ON DELETE CASCADE`. O índice textual, se necessário, deriva da linha de origem. Não copiar títulos ou transcrição para uma tabela vetorial.
- Implementar preenchimento inicial e atualização incremental reexecutáveis, com lotes limitados. Validar no momento da gravação que o segmento final ainda está presente no mesmo escopo. Falha de geração não apaga a transcrição nem impede busca textual. Reexecução não duplica vetores e não recria derivados de conteúdo apagado. Usar apenas o caminho de dados local, inclusive ao gerar o vetor de uma consulta.
- Classificar pela busca exata vetorial dentro do conjunto autorizado e combinar a ordenação textual e semântica com desempate estável. Testar ambos os fluxos com os mesmos dados de autorização. Manter a autorização na consulta mesmo que dados derivados tenham sido gerados antes da revogação. Qualquer otimização de índice exige benchmark antes e depois conforme o `AGENTS.md`.

**Prova.** PostgreSQL descartável com extensão real e dados de teste controlados, mais o corpus pt-BR com o modelo aprovado. Cobrir paráfrase sem correspondência textual, tenant invisível com alta similaridade, pertinência de uma consulta sem evidência, reexecução, falha de inferência e exclusão enquanto há indexação pendente. Verificar cascata por exclusão explícita e pela purga de workspace. Rodar `pnpm verify`.

## Fatia 4 — Invariantes e evidências

**Fronteira.** [`docs/invariantes.md`](../../docs/invariantes.md) e `evidencias.md` nesta pasta. Referenciar testes e lacunas remanescentes de INV-04, INV-05, INV-07, INV-11 e INV-12. A cobertura de imutabilidade da INV-15 permanece registrada na Spec 005.

- Rodar `pnpm verify` com PostgreSQL descartável e os checks do Windows. Consolidar comandos, versões e resultados efetivamente medidos para autorização, revogação, fidelidade dos exemplos, exclusão e ausência de conteúdo nos logs. Os testes novos precisam falhar antes da implementação correspondente.
- Registrar um roteiro de validação no Windows com corpus sintético e, sob autorização, uma execução com conta individual elegível. Incluir evidência da pergunta, timestamps, ausência de evidência e navegação até a fonte. Se a elegibilidade do chat permanecer inconclusiva, documentar o bloqueio de geração e o estado da busca. O CI usa o runner simulado.
