# Contribuindo com o Pauta

Obrigado pelo interesse! O Pauta é um assistente de reuniões open source (AGPL-3.0) que roda sem bot.

1. Leia o [`AGENTS.md`](AGENTS.md): as regras valem para pessoas e para agentes de IA.
2. Procure uma issue aberta ou abra uma antes de começar algo grande. Issues com o label `decisão` esperam uma escolha do mantenedor: comente, mas não implemente ainda.
3. Faça um fork, crie uma branch e abra o PR contra `main`.

## Ambiente
- Node LTS + pnpm, Rust stable e Docker.
- Desktop: Windows 10 ou 11 com as ferramentas de build do Visual Studio (exigência do Tauri).
- As versões exatas ficam fixadas em `.nvmrc`, `rust-toolchain.toml` e `packageManager`.

## Como os PRs são tratados
- O CI roda em PRs de fork **sem acesso a secrets**.
- Todo PR externo é revisado e mergeado por um mantenedor humano.
- Ao contribuir, você concorda em licenciar sua contribuição sob a AGPL-3.0.

## Código de conduta
Seja respeitoso. Assédio e ataques pessoais levam a banimento.
