# Teste de troca da saída padrão durante a gravação (R1.3).
#
# Toca TTS em loop, grava por $Duracao segundos e troca a saída padrão
# A -> B em $Duracao/3 e B -> A em 2*$Duracao/3, usando o próprio binário
# (subcomando trocar-saida, interface COM IPolicyConfig). No fim, garante que a
# saída padrão volte para A.
#
# Saídas em $Saida: os arquivos da gravação e trocas.jsonl (QPC de cada troca).
param(
    [string]$A = 'fifine',
    [string]$B = 'MN101',
    [int]$Duracao = 90,
    [string]$Saida = "$PSScriptRoot\..\out\troca",
    [string]$Mic = 'USB Camera',
    [switch]$Autoroteado,
    [switch]$SemReabrir
)
$ErrorActionPreference = 'Stop'
$bin = Resolve-Path "$PSScriptRoot\..\target\release\captura-wasapi.exe"
New-Item -ItemType Directory -Force -Path $Saida | Out-Null
$trocas = Join-Path $Saida 'trocas.jsonl'
if (Test-Path $trocas) { Remove-Item $trocas }

& $bin trocar-saida $A | Out-Null

$tts = Start-Process powershell -PassThru -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$PSScriptRoot\tocar-tts.ps1",
    '-Segundos', ($Duracao + 10))
Start-Sleep -Seconds 3

# Start-Process separa argumentos por espaço: nomes com espaço precisam de aspas.
$argsGravar = @('gravar', '--duracao', $Duracao, '--saida', "`"$Saida`"", '--mic', "`"$Mic`"")
if ($Autoroteado) { $argsGravar += '--loopback-autoroteado' }
if ($SemReabrir) { $argsGravar += '--sem-reabrir' }
$grav = Start-Process $bin -PassThru -NoNewWindow -ArgumentList $argsGravar `
    -RedirectStandardOutput (Join-Path $Saida 'stdout.json') `
    -RedirectStandardError (Join-Path $Saida 'stderr.log')

try {
    Start-Sleep -Seconds ([int]($Duracao / 3))
    & $bin trocar-saida $B | Add-Content $trocas
    Start-Sleep -Seconds ([int]($Duracao / 3))
    & $bin trocar-saida $A | Add-Content $trocas
    $grav.WaitForExit()
}
finally {
    & $bin trocar-saida $A | Out-Null
    if (-not $tts.HasExited) { Stop-Process -Id $tts.Id -Force }
}
Get-Content $trocas
