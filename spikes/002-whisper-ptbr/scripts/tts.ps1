# Gera áudio sintético a partir de um texto com a voz pt-BR do Windows
# ("Microsoft Maria Desktop", System.Speech), já em WAV PCM 16 kHz, 16 bits, mono.
#
# Uso (a partir da pasta do spike):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tts.ps1 `
#       -Texto texto/reuniao_sintetica.txt -Saida data/tts/reuniao_sintetica.wav
#
# A saída é determinística para a mesma voz e a mesma versão do Windows.
param(
    [Parameter(Mandatory = $true)][string]$Texto,
    [Parameter(Mandatory = $true)][string]$Saida,
    [string]$Voz = "Microsoft Maria Desktop",
    [int]$Velocidade = 0
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

$textoCompleto = [System.IO.File]::ReadAllText((Resolve-Path $Texto), [System.Text.Encoding]::UTF8)
$dirSaida = Split-Path -Parent $Saida
if ($dirSaida -and -not (Test-Path $dirSaida)) { New-Item -ItemType Directory -Path $dirSaida | Out-Null }
$caminhoSaida = Join-Path (Resolve-Path $dirSaida) (Split-Path -Leaf $Saida)

$sintetizador = New-Object System.Speech.Synthesis.SpeechSynthesizer
$sintetizador.SelectVoice($Voz)
$sintetizador.Rate = $Velocidade
$formato = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
    16000,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono)
$sintetizador.SetOutputToWaveFile($caminhoSaida, $formato)
$sintetizador.Speak($textoCompleto)
$sintetizador.Dispose()
Write-Output "gerado: $caminhoSaida"
