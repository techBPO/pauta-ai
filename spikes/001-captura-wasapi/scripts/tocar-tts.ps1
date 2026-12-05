# Gera uma fala sintética em pt-BR (System.Speech, voz do Windows) e toca em loop
# na saída padrão por N segundos. Serve para manter som no loopback durante as medições.
# Nenhum áudio real de pessoas: só TTS. O WAV fica em out/ (fora do Git).
param(
    [int]$Segundos = 660,
    [string]$Arquivo = "$PSScriptRoot\..\out\tts-ptbr.wav"
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech

$dir = Split-Path -Parent $Arquivo
New-Item -ItemType Directory -Force -Path $dir | Out-Null

if (-not (Test-Path $Arquivo)) {
    $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $voz = $s.GetInstalledVoices() |
        Where-Object { $_.VoiceInfo.Culture.Name -eq 'pt-BR' } |
        Select-Object -First 1
    if (-not $voz) { throw 'Nenhuma voz pt-BR instalada (ex.: Microsoft Maria).' }
    $s.SelectVoice($voz.VoiceInfo.Name)
    $s.SetOutputToWaveFile($Arquivo)
    $s.Speak(@'
Esta é uma gravação de teste do Pauta, um assistente de reuniões de código aberto.
Estamos medindo a captura do áudio do sistema e do microfone em fluxos separados,
procurando lacunas e medindo a deriva entre os relógios. Um, dois, três, quatro, cinco.
A reunião de planejamento começa às nove horas. Fulano fica com a revisão do contrato,
e o prazo é sexta-feira. Seis, sete, oito, nove, dez.
'@)
    $s.Dispose()
    Write-Host "TTS gerado com a voz $($voz.VoiceInfo.Name): $Arquivo"
}

$p = New-Object System.Media.SoundPlayer (Resolve-Path $Arquivo)
$p.PlayLooping()
Write-Host "Tocando em loop por $Segundos s..."
Start-Sleep -Seconds $Segundos
$p.Stop()
