[CmdletBinding()]
param([string]$Output, [switch]$SkipWebBuild)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).ProviderPath
if (!$Output) { $Output = Join-Path $repo 'bin/mnea-windows-x64' }
$Output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
if (Test-Path -LiteralPath $Output) { throw "Choose an unused build directory. $Output exists." }
if (!(Test-Path -LiteralPath "$env:windir/System32/winsqlite3.dll")) { throw 'Windows is required for packaging' }
function Confirm-BuildResult {
    if ($LASTEXITCODE -ne 0) { throw "Build tool returned $LASTEXITCODE" }
}
$previousEncoding = $OutputEncoding
$previousConsole = [Console]::OutputEncoding
Push-Location -LiteralPath $repo
try {
    $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    if ((go env GOOS) -ne 'windows' -or (go env GOARCH) -ne 'amd64') { throw 'Expected windows/amd64' }
    if (!$SkipWebBuild) {
        Push-Location web
        try {
            npm.cmd ci --no-audit --no-fund
            Confirm-BuildResult
            npm.cmd run build
            Confirm-BuildResult
        } finally { Pop-Location }
    }
    go test -count=1 ./...
    Confirm-BuildResult
    go vet ./...
    Confirm-BuildResult
    $null = New-Item -ItemType Directory -Path $Output
    $exe = Join-Path $Output 'mnea.exe'
    go build -trimpath -ldflags '-s -w' -o $exe .
    Confirm-BuildResult
    Copy-Item -LiteralPath scripts/Install-Mnea.ps1,scripts/Backup-Mnea.ps1,README.md -Destination $Output
    $licenses = Join-Path $Output 'licenses'
    $null = New-Item -ItemType Directory -Path $licenses
    Copy-Item -LiteralPath web/dist/THIRD_PARTY.md,web/public/fonts/onest-LICENSE.txt,web/public/fonts/unbounded-LICENSE.txt -Destination $licenses
    Copy-Item -LiteralPath (Join-Path (go env GOROOT) 'LICENSE') -Destination (Join-Path $licenses 'go.txt')
    $deps = go list -deps -f '{{if .Module}}{{.Module.Path}}|{{.Module.Version}}|{{.Module.Dir}}{{end}}' .
    Confirm-BuildResult
    foreach ($dep in ($deps | Sort-Object -Unique)) {
        if (!$dep -or $dep.StartsWith('local/mnea|')) { continue }
        $name,$v,$dir = $dep.Split('|')
        $name = $name.Replace('/','-')
        Get-ChildItem -LiteralPath $dir -File | Where-Object { $_.Name -match '^(LICENSE|NOTICE|COPYING)' } | ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $licenses "$name-$v-$($_.Name).txt")
        }
    }
    $demo = Join-Path $Output 'example'
    $null = New-Item -ItemType Directory -Path $demo
    $project = & $exe init --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    $fixture = Get-Content -LiteralPath spec/review/initial-project.json -Encoding UTF8 -Raw
    $fixture = $fixture.Replace('r_from_status',$project.revision).Replace('../examples/','spec/examples/')
    $plan = $fixture | & $exe plan - --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    $saved = & $exe apply $plan.data.plan --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    # Keep the original acceptance fixture unchanged. Add a real mockup in the next revision.
    $aliases = @{}
    foreach ($pair in $plan.data.assigned) { $aliases[$pair.as] = $pair.id }
    $mockup = Get-Content -LiteralPath spec/cli/examples/mockup.yaml -Encoding UTF8 -Raw
    $mockup = $mockup.Replace('r_notes_17',$saved.revision).Replace('../../examples/','spec/examples/')
    $mockup = $mockup.Replace('ARCH-003',$aliases['arch_003']).Replace('REQ-014',$aliases['req_014'])
    $proposal = $mockup | & $exe plan - --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    $sample = & $exe apply $proposal.data.plan --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    # The review is visible only in the demo queue until the owner accepts it.
    $pending = Get-Content -LiteralPath spec/review/demo-review.json -Encoding UTF8 -Raw
    $pending = $pending.Replace('r_from_status',$sample.revision).Replace('ART_MOCKUP',$proposal.data.assigned[0].id)
    $pending = $pending.Replace('ARCH_WEB',$aliases['arch_003']).Replace('REQ_MOVE',$aliases['req_014'])
    $package = $pending | & $exe plan - --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    $review = & $exe review submit $package.data.plan --title 'Закрепление карточек на холсте' --key demo-review --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    if ($review.data.state -ne 'open') { throw 'Incomplete review example' }
    $check = & $exe check --root $demo --json | ConvertFrom-Json
    Confirm-BuildResult
    if ($check.data.records -ne 15 -or $check.data.links -ne 16) { throw 'Incomplete sample project' }
    & $exe --version
    Write-Output "Ready: $Output"
} finally {
    Pop-Location
    $OutputEncoding = $previousEncoding
    [Console]::OutputEncoding = $previousConsole
}
