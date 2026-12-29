# Windows installer (Windows PowerShell 5.1 or newer). The work is in setup\install.py.
# Run: powershell -ExecutionPolicy Bypass -File .\install.ps1 --dry-run
# Options: --dry-run  --no-service  --no-path
$ErrorActionPreference = 'Stop'
$installer = Join-Path (Join-Path $PSScriptRoot 'setup') 'install.py'

# The Microsoft Store puts a fake python.exe on PATH, so ask each candidate for its version.
function Find-Python {
    $check = 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'
    foreach ($candidate in @(@('py', '-3'), @('python'), @('python3'))) {
        $command = Get-Command $candidate[0] -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $command) { continue }
        $first = @($candidate | Select-Object -Skip 1)
        $works = $false
        $arguments = $first + @('-c', $check)
        try {
            # Windows PowerShell 5.1 turns stderr of a program into an error while this is 'Stop'
            $ErrorActionPreference = 'Continue'
            & $command.Source $arguments 2>$null | Out-Null
            $works = ($LASTEXITCODE -eq 0)
        } catch {
            $works = $false
        } finally {
            $ErrorActionPreference = 'Stop'
        }
        if ($works) { return @{ Path = $command.Source; First = $first } }
    }
    return $null
}

$python = Find-Python
if (-not $python) {
    Write-Host 'Python 3.9 or newer was not found. Install it, open a new terminal and run this again:'
    Write-Host '  winget install Python.Python.3.13'
    Write-Host '  or https://www.python.org/downloads/windows/'
    exit 1
}
Write-Host "Python: $($python.Path) $($python.First)"
$ErrorActionPreference = 'Continue'
$arguments = @($python.First) + @('-X', 'utf8', $installer) + @($args)
& $python.Path $arguments
exit $LASTEXITCODE
