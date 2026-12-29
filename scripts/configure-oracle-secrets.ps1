$ErrorActionPreference = 'Stop'
$repository = 'Dyrlo/my-bot'

$ghCommand = Get-Command gh -ErrorAction SilentlyContinue
$ghPath = if ($ghCommand) { $ghCommand.Source } else {
    Join-Path $env:LOCALAPPDATA 'Programs\GitHub CLI\bin\gh.exe'
}
if (-not (Test-Path -LiteralPath $ghPath -PathType Leaf)) {
    throw 'GitHub CLI (gh) is not installed. Install it, then run this script again.'
}

& $ghPath auth status --hostname github.com 2>$null
if ($LASTEXITCODE -ne 0) {
    & $ghPath auth login --hostname github.com --web
    if ($LASTEXITCODE -ne 0) {
        throw 'GitHub CLI authentication failed.'
    }
}

$oracleHost = Read-Host 'Oracle public IP or DNS name'
if ([string]::IsNullOrWhiteSpace($oracleHost)) {
    throw 'Oracle host is required.'
}

$oracleUser = 'opc'
$oracleAppDir = '/home/opc/my-bot'

$defaultKeyPath = Join-Path $env:USERPROFILE 'Downloads\ssh-key-2026-12-24.key'
if (Test-Path -LiteralPath $defaultKeyPath -PathType Leaf) {
    $keyPath = $defaultKeyPath
    Write-Output 'Using the existing local SSH key file.'
} else {
    $keyPath = Read-Host 'Path to the unencrypted SSH private key (never paste its contents)'
}
if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
    throw 'SSH private key file was not found.'
}

$sshKeygen = Get-Command ssh-keygen -ErrorAction SilentlyContinue
if (-not $sshKeygen) {
    throw 'OpenSSH ssh-keygen is not installed.'
}

$keyPathResolved = (Resolve-Path -LiteralPath $keyPath).Path
$keyValidation = '"{0}" -y -f "{1}" < nul > nul 2>&1' -f $sshKeygen.Source, $keyPathResolved
& $env:ComSpec /d /c $keyValidation
if ($LASTEXITCODE -ne 0) {
    throw 'The SSH key is invalid or encrypted. The deployment workflow requires a valid unencrypted key.'
}

& $ghPath secret set ORACLE_HOST --repo $repository --body $oracleHost
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_HOST.' }

& $ghPath secret set ORACLE_USER --repo $repository --body $oracleUser
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_USER.' }

& $ghPath secret set ORACLE_APP_DIR --repo $repository --body $oracleAppDir
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_APP_DIR.' }

$command = '"{0}" secret set ORACLE_SSH_KEY --repo {1} < "{2}"' -f $ghPath, $repository, $keyPathResolved
& $env:ComSpec /d /c $command
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_SSH_KEY.' }

$ssh = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $ssh) {
    throw 'OpenSSH ssh is not installed.'
}

$prepareScript = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'prepare-oracle.sh')).Path
$remoteCommand = '"{0}" -i "{1}" -o IdentitiesOnly=yes {2}@{3} "bash -s" < "{4}"' -f `
    $ssh.Source, $keyPathResolved, $oracleUser, $oracleHost, $prepareScript
& $env:ComSpec /d /c $remoteCommand
if ($LASTEXITCODE -ne 0) {
    throw 'Could not prepare the Oracle server. Verify its public IP, SSH access, and authorized public key.'
}

Write-Output 'Deployment secrets were configured and the Oracle Linux app directory/.env were prepared.'
