$ErrorActionPreference = 'Stop'
$repository = 'Dyrlo/my-bot'

$gh = Get-Command gh -ErrorAction SilentlyContinue
if (-not $gh) {
    throw 'GitHub CLI (gh) is not installed. Install it, then run this script again.'
}

gh auth status --hostname github.com 2>$null
if ($LASTEXITCODE -ne 0) {
    gh auth login --hostname github.com --web
    if ($LASTEXITCODE -ne 0) {
        throw 'GitHub CLI authentication failed.'
    }
}

$oracleHost = Read-Host 'Oracle public IP or DNS name'
if ([string]::IsNullOrWhiteSpace($oracleHost)) {
    throw 'Oracle host is required.'
}

$keyPath = Read-Host 'Path to the unencrypted SSH private key (never paste its contents)'
if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
    throw 'SSH private key file was not found.'
}

$sshKeygen = Get-Command ssh-keygen -ErrorAction SilentlyContinue
if (-not $sshKeygen) {
    throw 'OpenSSH ssh-keygen is not installed.'
}

& $sshKeygen.Source -y -P '' -f (Resolve-Path -LiteralPath $keyPath).Path *> $null
if ($LASTEXITCODE -ne 0) {
    throw 'The SSH key is invalid or encrypted. The deployment workflow requires a valid unencrypted key.'
}

gh secret set ORACLE_HOST --repo $repository --body $oracleHost
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_HOST.' }

gh secret set ORACLE_USER --repo $repository --body 'ubuntu'
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_USER.' }

gh secret set ORACLE_APP_DIR --repo $repository --body '/home/ubuntu/my-bot'
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_APP_DIR.' }

$command = 'gh secret set ORACLE_SSH_KEY --repo {0} < "{1}"' -f $repository, (Resolve-Path -LiteralPath $keyPath).Path
& $env:ComSpec /d /c $command
if ($LASTEXITCODE -ne 0) { throw 'Could not set ORACLE_SSH_KEY.' }

$ssh = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $ssh) {
    throw 'OpenSSH ssh is not installed.'
}

$prepareScript = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'prepare-oracle.sh')).Path
$remoteCommand = 'ssh -i "{0}" -o IdentitiesOnly=yes ubuntu@{1} "bash -s" < "{2}"' -f `
    (Resolve-Path -LiteralPath $keyPath).Path, $oracleHost, $prepareScript
& $env:ComSpec /d /c $remoteCommand
if ($LASTEXITCODE -ne 0) {
    throw 'Could not prepare the Oracle server. Verify its public IP, SSH access, and authorized public key.'
}

Write-Output 'All four deployment secrets were configured and the Oracle app directory/.env were prepared.'
