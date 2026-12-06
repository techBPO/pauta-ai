# Mostra o comportamento do loopback quando nada toca na saída.
#
# Grava 40 s só do loopback, SEM o stream de silêncio que mantém a saída ativa
# (--sem-manter-saida). O TTS toca do segundo ~10 ao ~25. Esperado: o loopback
# não entrega pacotes antes e depois do TTS; as lacunas entre trechos de som
# aparecem como "sem_pacotes", e as bordas em inicio/fim_sem_pacotes_ms do resumo.
param([string]$Saida = "$PSScriptRoot\..\out\silencio")
$ErrorActionPreference = 'Stop'
$bin = Resolve-Path "$PSScriptRoot\..\target\release\captura-wasapi.exe"
New-Item -ItemType Directory -Force -Path $Saida | Out-Null
$grav = Start-Process $bin -PassThru -NoNewWindow -ArgumentList @(
    'gravar', '--duracao', 40, '--saida', "`"$Saida`"", '--sem-mic', '--sem-manter-saida') `
    -RedirectStandardOutput (Join-Path $Saida 'stdout.json') `
    -RedirectStandardError (Join-Path $Saida 'stderr.log')
Start-Sleep -Seconds 10
& "$PSScriptRoot\tocar-tts.ps1" -Segundos 15
$grav.WaitForExit()
Get-Content (Join-Path $Saida 'resumo.json')
