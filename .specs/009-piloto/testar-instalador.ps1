[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Installer,
    [Parameter(Mandatory)] [ValidatePattern('^[A-Fa-f0-9]{64}$')] [string] $ExpectedSha256,
    [Parameter(Mandatory)] [ValidatePattern('^[A-Fa-f0-9]{40}$')] [string] $PublisherThumbprint,
    [switch] $RunInDisposableVm
)

$ErrorActionPreference = 'Stop'

function Confirm-PilotSignature([string] $Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if (
        $signature.Status -ne 'Valid' -or
        $signature.SignatureType -ne 'Authenticode' -or
        $signature.SignerCertificate.Thumbprint -ne $PublisherThumbprint -or
        $null -eq $signature.TimeStamperCertificate
    ) {
        throw 'O arquivo precisa de assinatura Authenticode válida do publicador aprovado com timestamp.'
    }
}

function Wait-ForCondition([scriptblock] $Condition, [string] $Failure) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 45) {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 250
    }
    throw $Failure
}

function Invoke-SilentSetup([string] $Path, [string] $Action) {
    $process = Start-Process -FilePath $Path -ArgumentList '/S' -WindowStyle Hidden -PassThru
    try {
        if (!$process.WaitForExit(300000)) {
            $process.Kill()
            throw "Tempo esgotado para $Action."
        }
        if ($process.ExitCode -ne 0) { throw "Falha ao $Action (código $($process.ExitCode))." }
    } finally {
        $process.Dispose()
    }
}

function Test-PautaStartup([string] $Executable, [string] $Database) {
    $process = Start-Process -FilePath $Executable -PassThru
    try {
        Wait-ForCondition {
            $process.Refresh()
            if ($process.HasExited) { throw 'O Pauta encerrou antes de abrir a janela.' }
            $process.MainWindowHandle -ne [IntPtr]::Zero -and
                $process.MainWindowTitle -eq 'Pauta' -and
                (Test-Path -LiteralPath $Database -PathType Leaf)
        } 'A janela do Pauta ou o banco SQLite não apareceu no prazo.'

        if (!$process.CloseMainWindow() -or !$process.WaitForExit(15000) -or $process.ExitCode -ne 0) {
            throw 'O Pauta não encerrou normalmente.'
        }
    } finally {
        if (!$process.HasExited) { $process.Kill() }
        $process.Dispose()
    }
}

$candidate = Get-Item -LiteralPath $Installer
if ($candidate.PSIsContainer -or $candidate.Extension -ne '.exe') {
    throw 'Informe o caminho de um instalador .exe.'
}
if ((Get-FileHash -LiteralPath $candidate.FullName -Algorithm SHA256).Hash -ne $ExpectedSha256) {
    throw 'SHA-256 divergente do valor fornecido pelo build do piloto.'
}
Confirm-PilotSignature $candidate.FullName
Write-Output 'SHA-256, publicador e timestamp do instalador conferidos.'
if (!$RunInDisposableVm) { return }

$installDir = Join-Path $env:LOCALAPPDATA 'Pauta'
$appData = Join-Path $env:APPDATA 'app.pauta.desktop'
$uninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\Pauta'
$userRegistration = "HKCU:\$uninstallKey"
if (
    (Test-Path -LiteralPath $installDir) -or
    (Test-Path -LiteralPath $appData) -or
    (Test-Path -LiteralPath $userRegistration) -or
    (Test-Path -LiteralPath "HKLM:\$uninstallKey") -or
    (Get-Process -Name 'pauta-desktop' -ErrorAction SilentlyContinue)
) {
    throw 'Use uma VM limpa. Esta sessão já tem uma instalação, dados ou processo do Pauta.'
}

$app = Join-Path $installDir 'pauta-desktop.exe'
$uninstaller = Join-Path $installDir 'uninstall.exe'
$whisper = Join-Path $installDir 'whisper\whisper-cli.exe'
$database = Join-Path $appData 'pauta.sqlite3'

function Confirm-Installation {
    foreach ($file in @($app, $uninstaller, $whisper)) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) {
            throw "Arquivo instalado ausente: $([IO.Path]::GetFileName($file))."
        }
    }
    if (!(Test-Path -LiteralPath $userRegistration)) { throw 'Registro de instalação ausente.' }
    Confirm-PilotSignature $app
}

Invoke-SilentSetup $candidate.FullName 'instalar o Pauta'
Confirm-Installation
Test-PautaStartup $app $database
$before = (Get-FileHash -LiteralPath $database -Algorithm SHA256).Hash
Write-Output 'Instalação, assinatura do aplicativo, janela e SQLite conferidos.'

Invoke-SilentSetup $candidate.FullName 'reinstalar o Pauta'
Confirm-Installation
if ((Get-FileHash -LiteralPath $database -Algorithm SHA256).Hash -ne $before) {
    throw 'O arquivo SQLite mudou durante a reinstalação.'
}
Test-PautaStartup $app $database
Write-Output 'Reinstalação e preservação do arquivo SQLite conferidas.'

Invoke-SilentSetup $uninstaller 'desinstalar o Pauta'
Wait-ForCondition {
    !(Test-Path -LiteralPath $app) -and !(Test-Path -LiteralPath $userRegistration)
} 'O executável ou o registro de instalação não foi removido.'
Write-Output 'Remoção do executável e do registro de instalação conferida.'
