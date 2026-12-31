$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repos = [ordered]@{
    'grocy'      = 'https://github.com/grocy/grocy.git'
    'webtrees'   = 'https://github.com/fisharebest/webtrees.git'
    'Speed-Test' = 'https://github.com/openspeedtest/Speed-Test'
}

$reposPath = Join-Path $PSScriptRoot 'portal_app_repos'
New-Item -ItemType Directory -Path $reposPath -Force | Out-Null

foreach ($repo in $repos.GetEnumerator()) {
    $repoPath = Join-Path $reposPath $repo.Key
    if (Test-Path -LiteralPath $repoPath) {
        # Verify Git did not find the enclosing portal repository instead.
        $prefix = git -C $repoPath rev-parse --show-prefix
        if ($LASTEXITCODE -ne 0 -or $prefix) {
            throw "Expected a Git checkout at '$repoPath'."
        }

        git -C $repoPath pull --ff-only
        if ($LASTEXITCODE -ne 0) { throw "git pull failed for '$repoPath'." }
    } else {
        git clone $repo.Value $repoPath
        if ($LASTEXITCODE -ne 0) { throw "git clone failed for '$repoPath'." }
    }
}
