[CmdletBinding()]
param([string]$Directory = (Join-Path $HOME '.local/bin'))
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot 'docs.exe'
if (!(Test-Path -LiteralPath $src -PathType Leaf)) { throw 'Missing docs.exe' }
$dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Directory)
$exe = Join-Path $dest 'docs.exe'
if (Test-Path -LiteralPath $exe) {
    if ((Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash -LiteralPath $src).Hash) {
        throw "Existing file at $exe. Keep the existing build and select another -Directory."
    }
} else {
    $null = [IO.Directory]::CreateDirectory($dest)
    [IO.File]::Copy($src,$exe,$false)
}
$userPath = [Environment]::GetEnvironmentVariable('Path','User')
if (($userPath -split ';') -notcontains $dest) {
    [Environment]::SetEnvironmentVariable('Path', ($dest+';'+$userPath).TrimEnd(';'), 'User')
}
if (($env:Path -split ';') -notcontains $dest) { $env:Path=$dest+';'+$env:Path }
& $exe --version
Write-Output "Installed in $dest. Restart Codex before starting a new chat."
