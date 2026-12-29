[CmdletBinding()]
param([string]$Directory = (Join-Path $HOME '.local/bin'), [switch]$AddToPath)
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot 'mnea.exe'
if (!(Test-Path -LiteralPath $src -PathType Leaf)) { throw 'Missing mnea.exe' }
$dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Directory)
$exe = Join-Path $dest 'mnea.exe'
$existing = Get-Command mnea -ErrorAction SilentlyContinue
if ($existing -and ($existing.CommandType -ne 'Application' -or $existing.Source -ne $exe)) {
    throw "Command mnea is already used by $($existing.Source). Resolve this conflict first."
}
& $src --version
if ($LASTEXITCODE -ne 0) { throw "The packaged program could not start" }
if (Test-Path -LiteralPath $exe) {
    if ((Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash -LiteralPath $src).Hash) {
        throw "Existing file at $exe. Keep the existing build and select another -Directory."
    }
} else {
    $null = [IO.Directory]::CreateDirectory($dest)
    [IO.File]::Copy($src,$exe,$false)
}
if ($AddToPath) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
        $old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }
        if (([Environment]::ExpandEnvironmentVariables($old) -split ';') -notcontains $dest) {
            $key.SetValue('Path', ($dest+';'+$old), $kind)
        }
    } finally { $key.Dispose() }
}
if (($env:Path -split ';') -notcontains $dest) {
    $env:Path=$dest+';'+$env:Path
    if (!$AddToPath) { Write-Warning "PATH updated for this session only. Use -AddToPath for future sessions." }
}
$actual = Get-Command mnea
if ($actual.Source -ne $exe) { throw "Wrong command: $($actual.Source)" }
& $exe --version
if ($LASTEXITCODE -ne 0) { throw 'Installed command could not start' }
Write-Output "Installed in $dest. If you changed PATH, sign out and back in before launching Codex."
