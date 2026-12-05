# Gera uma fala WAV (PCM 16 kHz, 16 bits, mono) por linha de texto/dialogo.txt, com a voz pt-BR do
# Windows ("Microsoft Maria Desktop", System.Speech). As falas de B saem com outro tom e ritmo
# (SSML <prosody>) para dar à diarização alguma chance; continua sendo a mesma voz sintética.
#
# Uso (a partir da pasta do spike):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tts_dialogo.ps1 `
#       -Texto texto/dialogo.txt -Saida data/tts/linhas
#
# Saída: data/tts/linhas/NNN_A.wav e NNN_B.wav. Depois: cargo run --release --bin preparar -- dialogo ...
param(
    [Parameter(Mandatory = $true)][string]$Texto,
    [Parameter(Mandatory = $true)][string]$Saida,
    [string]$Voz = "Microsoft Maria Desktop"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

if (-not (Test-Path $Saida)) { New-Item -ItemType Directory -Path $Saida | Out-Null }
$dirSaida = (Resolve-Path $Saida).Path
Get-ChildItem -Path $dirSaida -Filter "*.wav" | Remove-Item

$linhas = [System.IO.File]::ReadAllLines((Resolve-Path $Texto), [System.Text.Encoding]::UTF8)
$formato = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
    16000,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono)

$n = 0
foreach ($linha in $linhas) {
    $l = $linha.Trim()
    if ($l -eq "" -or $l.StartsWith("#")) { continue }
    if ($l -notmatch '^(A|B):\s*(.+)$') { throw "linha sem A: ou B: -> $l" }
    $falante = $Matches[1]
    $fala = [System.Security.SecurityElement]::Escape($Matches[2])
    $prosodia = if ($falante -eq "B") { '<prosody pitch="x-low" rate="-10%">' } else { '<prosody pitch="medium">' }
    $ssml = "<speak version=""1.0"" xmlns=""http://www.w3.org/2001/10/synthesis"" xml:lang=""pt-BR"">$prosodia$fala</prosody></speak>"
    $arquivo = Join-Path $dirSaida ("{0:D3}_{1}.wav" -f $n, $falante)
    $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $s.SelectVoice($Voz)
    $s.SetOutputToWaveFile($arquivo, $formato)
    $s.SpeakSsml($ssml)
    $s.Dispose()
    $n++
}
Write-Output "geradas $n falas em $dirSaida"
