[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Destination,
    [string]$Root = (Get-Location).Path
)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Root).ProviderPath
$db = Join-Path $source '.docs/project.sqlite'
$agents = Join-Path $source 'AGENTS.md'
if (!(Test-Path -LiteralPath $db -PathType Leaf) -or !(Test-Path -LiteralPath $agents -PathType Leaf)) {
    throw 'Expected an initialized project with AGENTS.md'
}
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if (Test-Path -LiteralPath $target) { throw 'Use a new destination directory' }
if (!('MneaBackup' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MneaBackup {
    const string Library="winsqlite3.dll";
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl,CharSet=CharSet.Unicode,ExactSpelling=true)]
    static extern int sqlite3_open16(string name,out IntPtr db);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl)]
    static extern IntPtr sqlite3_backup_init(IntPtr dest,string a,IntPtr src,string b);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl)]
    static extern int sqlite3_backup_step(IntPtr backup,int pages);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl)]
    static extern int sqlite3_backup_finish(IntPtr backup);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl)]
    static extern int sqlite3_close(IntPtr db);
    public static void Copy(string from,string to) {
        IntPtr src=IntPtr.Zero,dst=IntPtr.Zero;
        try {
            if(sqlite3_open16(from,out src)!=0||sqlite3_open16(to,out dst)!=0)
                throw new Exception("Cannot open database");
            IntPtr b=sqlite3_backup_init(dst,"main",src,"main");
            if(b==IntPtr.Zero) throw new Exception("Cannot begin SQLite backup");
            int code=0;
            try {
                for(int i=0;i<60;i++) {
                    code=sqlite3_backup_step(b,-1);
                    if(code!=5 && code!=6) break;
                    System.Threading.Thread.Sleep(100);
                }
            } finally {
                int rc=sqlite3_backup_finish(b);
                if(rc!=0||code!=101) throw new Exception("Backup error "+code+" / "+rc);
            }
        } finally {
            if(dst!=IntPtr.Zero)sqlite3_close(dst);
            if(src!=IntPtr.Zero)sqlite3_close(src);
        }
    }
}
'@
}
$tool = Join-Path $PSScriptRoot 'mnea.exe'
if (!(Test-Path -LiteralPath $tool)) { $tool = (Get-Command mnea.exe -CommandType Application).Source }
& $tool status --root $source --json | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'The source project must be ready' }
$temp = $target + '.partial-' + [guid]::NewGuid().ToString('N')
$null = New-Item -ItemType Directory -Path (Join-Path $temp '.docs')
[MneaBackup]::Copy($db,(Join-Path $temp '.docs/project.sqlite'))
Copy-Item -LiteralPath $agents -Destination (Join-Path $temp 'AGENTS.md')
$check = & $tool check --root $temp --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$check.ok) { throw "Backup verification failed at $temp" }
[IO.Directory]::Move($temp,$target)
Write-Output "$target ($($check.revision))"
