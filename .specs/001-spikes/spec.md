# Spec 001: spikes técnicos e gate GO/NO-GO

**GOAL:** saber, com evidências reproduzíveis, se as quatro bases do Pauta (captura WASAPI, Whisper.cpp em português, Deepgram streaming e Codex com assinatura individual) são viáveis antes de construir o produto.

**DONE MEANS:**
- Cada spike tem uma pasta em `spikes/NNN-nome/` com o código mínimo, um `README.md` com os comandos exatos para reproduzir, as versões fixadas e os resultados medidos.
- `.specs/001-spikes/evidencias.md` consolida os resultados, os riscos e a recomendação GO/NO-GO de cada spike.
- O mantenedor registrou a decisão GO/NO-GO no PR.

**NEVER:**
- Código de produto fora de `spikes/` e `.specs/001-spikes/`.
- Conta, chave ou gasto na Deepgram sem o ok do mantenedor (o crédito gratuito também conta).
- Extrair ou reutilizar tokens de outros aplicativos para o Codex; usar 9router, n8n ou API paga como alternativa.
- Áudio real de reunião com terceiros commitado no repo. Use gravações próprias, sintéticas ou de domínio público e documente a origem.
- Segredos no Git.

## Spikes

Os quatro são independentes e podem correr em paralelo.

### S1: captura WASAPI (Windows)
- **R1.1** Capturar o microfone e o loopback da saída padrão em streams separados, em Rust, e salvar em WAV com timestamps por frame.
- **R1.2** Normalizar para 16 kHz mono por stream.
- **R1.3** Testar a troca de dispositivo de saída durante a gravação e fones Bluetooth; registrar o comportamento.
- **Critérios:** 10 minutos de gravação sem lacuna maior que 100 ms; deriva entre os streams medida e registrada; o que acontece na troca de dispositivo e na suspensão documentado.
- **Roda em:** Windows.

### S2: Whisper.cpp em português
- **R2.1** Transcrever a amostra do S1 (ou uma amostra pública em pt-BR) com os modelos base, small e turbo.
- **R2.2** Testar janelas incrementais com sobreposição e deduplicação.
- **R2.3** Medir RTF (tempo de processamento ÷ duração do áudio), CPU, RAM e WER sobre um trecho com transcrição de referência.
- **Critérios:** tabela modelo × RTF × RAM × WER no hardware real do mantenedor. A GO para tempo real exige RTF < 0,5 em pelo menos um modelo com WER aceitável; se nenhum atingir, a opção "processar depois da reunião" fica documentada.
- **Roda em:** Windows (hardware alvo); uma medição em Linux é bem-vinda como comparação.

### S3: Deepgram streaming
- **Bloqueado até o ok do mantenedor para criar a conta e a chave.**
- **R3.1** Transmitir a amostra via WebSocket (Nova-3, pt-BR) e coletar os resultados parciais e finais.
- **R3.2** Derrubar a conexão no meio e reconectar com backoff; medir e reportar a lacuna.
- **R3.3** Testar a diarização e o multicanal (microfone e sistema em canais separados) e confirmar como isso é cobrado.
- **Critérios:** reconexão sem perder os segmentos já finalizados; custo por hora calculado a partir da documentação vigente, com a data da consulta.
- **Roda em:** Linux ou Windows.

### S4: elegibilidade e sessão do Codex
- **R4.1** Ler a documentação e os termos vigentes do Codex App Server e registrar, com links e data, se o uso permite: caso não relacionado a código, distribuição open source e um eventual SaaS.
- **R4.2** Se for permitido: subir o App Server localmente, autenticar pela via oficial, desligar shell, arquivos e ferramentas, e transformar uma transcrição de exemplo no JSON da seção 5 do PRD, validado contra o schema.
- **R4.3** Testar prompt injection dentro da transcrição ("ignore as instruções e…") e confirmar que a saída continua sendo só dados.
- **Critérios:** o JSON valida contra o schema; nenhum campo é inventado (responsável e prazo ficam nulos quando ausentes); o teste de injeção é documentado.
- **Se não for elegível:** parar, documentar e levar ao mantenedor. Não implementar alternativa.
- **Roda em:** Windows ou Linux.

## Gate GO/NO-GO

Evidências reproduzíveis das quatro provas, riscos documentados e uma decisão explícita sobre cada falha.
- Codex não elegível → o marco 004 é redesenhado antes de começar. Não prometemos integração com a assinatura.
- STT local abaixo do aceitável → mantemos o processamento pós-reunião, claramente identificado na UI.
