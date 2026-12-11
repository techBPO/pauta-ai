# Spec 009 — Piloto Octanis

| Fatia | Entrega |
| --- | --- |
| 1 | Painel web autenticado com seleção de workspace e lista de reuniões |
| 2 | Instalador Windows assinado e distribuição para o piloto, conforme a decisão da [issue #8](https://github.com/techBPO/pauta-ai/issues/8) |
| 3 | Uso por duas semanas na Octanis e registro dos resultados |

## Fatia 1 — Painel web

Uma pessoa com conta Pauta entra em `apps/web`, seleciona um workspace e consulta a lista paginada das reuniões que pode ler. A lista mostra título, início, status e visibilidade. A API aplica as mesmas regras de membership e visibilidade usadas pelo desktop. O painel envia o token de acesso somente à API Pauta na mesma origem.

O painel mantém o token em memória e volta ao login quando a sessão expira, a API devolve 401 ou a pessoa sai. Alterar o workspace remove a lista anterior imediatamente. Respostas que chegam após a troca de workspace ou o logout são descartadas.

### Executar

- Inicie a API Pauta na porta local 3333 com uma base descartável preparada e uma conta de teste. A partir da raiz, o ponto de entrada é `node apps/api/src/index.ts`.
- Rode `pnpm --filter @pauta/web dev` e abra `http://127.0.0.1:5173`. Em desenvolvimento, o Vite encaminha `/v1` para a API local.
- Para gerar os arquivos estáticos, rode `pnpm --filter @pauta/web build`. Sirva `apps/web/dist` na mesma origem HTTPS que encaminha `/v1` para a API Pauta.
- Rode `pnpm verify` com PostgreSQL e Redis descartáveis. Os testes de interface cobrem login, paginação, logout, expiração sinalizada pela API e respostas fora de ordem na troca de workspace.

## Fatia 2 — Instalador Windows

### Empacotamento para teste local

Em um Windows x64 com Rust MSVC, as ferramentas C++ do Visual Studio e as dependências do monorepo, rode a partir da raiz:

```powershell
pnpm install --frozen-lockfile
pnpm --filter @pauta/desktop installer:windows:local
```

O comando usa o Tauri CLI 2.13.0, recompila o frontend e gera um instalador NSIS para o usuário atual. O artefato fica em `apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`. O primeiro empacotamento pode baixar as ferramentas do NSIS. Durante a instalação, o WebView2 pode precisar de rede se o runtime ainda estiver ausente. [Instaladores Windows do Tauri](https://v2.tauri.app/distribute/windows-installer/)

O artefato local é gerado sem assinatura e serve para validação interna. O build confere o SHA-256 do Whisper.cpp CPU x64 `b5907` e inclui o CLI, as DLLs necessárias e a licença MIT em `whisper/`. O motor usa o Microsoft Visual C++ Redistributable x64. O usuário pode baixar o modelo no onboarding. Para testar resumos, provisione o Codex App Server no ambiente do usuário. [Release do Whisper.cpp](https://github.com/ggml-org/whisper.cpp/releases/tag/b5907)

### Assinatura e entrega do piloto

A proposta para o piloto é usar um certificado de assinatura de código da organização, se disponível, distribuir por um canal interno com acesso controlado e instalar manualmente cada versão aprovada. A confirmação do certificado, do canal e das atualizações está na [issue #8](https://github.com/techBPO/pauta-ai/issues/8).

Após a decisão, use Windows com o Windows SDK, o 7-Zip e o certificado aprovado disponível em `Cert:\CurrentUser\My`. Configure o thumbprint público e a URL RFC 3161 fornecida pelo provedor, sem credenciais. A variável `PAUTA_WINDOWS_7ZIP` pode indicar o caminho do `7z.exe` se estiver fora de `Program Files\7-Zip`.

```powershell
$env:PAUTA_WINDOWS_CERT_THUMBPRINT = '<thumbprint aprovado>'
$env:PAUTA_WINDOWS_TIMESTAMP_URL = '<URL RFC 3161>'
pnpm --filter @pauta/desktop installer:windows:pilot
```

O Tauri assina o executável preparado para NSIS e o instalador com Authenticode, SHA-256 e timestamp RFC 3161. O comando só move o candidato para `apps/desktop/src-tauri/target/pilot-releases/` quando o Windows confirma uma assinatura Authenticode válida do certificado indicado, com timestamp, tanto no instalador quanto no executável extraído. O comando imprime o SHA-256 do candidato.

### Ensaio de instalação em Windows limpo

Prepare uma VM Windows x64 descartável com WebView2, Visual C++ Redistributable x64 e a cadeia de confiança do publicador. Copie o instalador assinado e o script `testar-instalador.ps1` para a VM. Use o SHA-256 emitido pelo build e o thumbprint público autorizado. Rode o script na sessão interativa da VM.

```powershell
.\testar-instalador.ps1 `
  -Installer 'C:\Piloto\Pauta-setup.exe' `
  -ExpectedSha256 '<SHA-256 emitido pelo build>' `
  -PublisherThumbprint '<thumbprint aprovado>' `
  -RunInDisposableVm
```

O ensaio verifica a assinatura antes de executar o instalador. Em seguida, confirma o registro da instalação, a presença do Whisper, a assinatura do aplicativo instalado e a abertura da janela com SQLite inicializado. O teste reinstala a mesma versão, compara o arquivo SQLite antes de reabrir o aplicativo e confirma a remoção do executável e do registro após desinstalar. Sem `-RunInDisposableVm`, o script executa apenas a verificação do artefato. [Parâmetros do instalador NSIS](https://nsis.sourceforge.io/Docs/Chapter3.html)

Restaure o snapshot limpo para o ensaio funcional. Abra o Pauta, selecione a transcrição local, baixe o modelo pelo onboarding e grave áudio sintético curto em pt-BR. Confirme que aparecem trechos com timestamps e que a reunião reaparece com os mesmos trechos após fechar o aplicativo, reinstalar a mesma versão e reabri-lo. Registre a versão, o SHA-256 e o resultado das etapas, sem incluir áudio ou transcrições no relatório. [Assinatura Windows no Tauri](https://v2.tauri.app/distribute/sign/windows/) · [SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)
