# For GitHub's throwaway machines only: runs 2-trial.ps1 from start to finish, stopped in the middle too, and checks
# that another Linux system, .wslconfig and the defaults are as before.
param([ValidateSet('disposable', 'real', 'from-nothing')][string]$Case)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $env:GITHUB_ACTIONS) { throw 'this test makes and kills things: it runs only on GitHub' }
$env:WSL_UTF8 = '1'
$kit = Split-Path $PSScriptRoot
$shell = (Get-Process -Id $PID).Path
$lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
$failed = 0
function Check($what, $ok) { if ($ok) { "ok      $what" } else { "FAILED  $what"; $script:failed++ } }

function Trial {
    param([string[]]$more, $script = "$kit\2-trial.ps1")
    $watch = [Diagnostics.Stopwatch]::StartNew()
    & $shell -NoProfile -ExecutionPolicy Bypass -File $script @more | Tee-Object -Variable shown | Out-Host
    $global:code = $LASTEXITCODE
    $global:shown = $shown -join "`n"
    "-> exit $global:code after $([int]$watch.Elapsed.TotalSeconds) s" | Out-Host
    $global:text = if (Test-Path "$kit\result.txt") { Get-Content "$kit\result.txt" -Raw } else { '' }
}
# WSL's virtual machine stays for about a minute after its last use.
function Wait-Quiet { foreach ($i in 1..60) { if (-not (Get-Process vmmemWSL -ErrorAction SilentlyContinue)) { return }; Start-Sleep 5 }; 'WSL did not go to rest' }
function Has($pattern) { Check "result says: $pattern" ($text -match "(?m)$pattern") }

# Starts the trial, and kills it and all it started some seconds after it printed a line.
function Interrupt($line, $seconds, [string[]]$more) {
    "---- stopped $seconds s after '$line'"
    $log = "$env:RUNNER_TEMP\interrupted.txt"
    $process = Start-Process $shell -ArgumentList (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$kit\2-trial.ps1") + $more) -PassThru -NoNewWindow -RedirectStandardOutput $log
    while (-not $process.HasExited -and -not (Select-String -Path $log -Pattern $line -SimpleMatch -Quiet)) { Start-Sleep -Milliseconds 500 }
    Start-Sleep $seconds
    Check 'it was still running' (-not $process.HasExited)
    taskkill.exe /T /F /PID $process.Id | Out-Null
    Get-Content $log
}

# Everything of another system and of the shared settings that a trial must leave as it is.
function Others {
    @(Get-ChildItem $lxss -ErrorAction SilentlyContinue | ForEach-Object { $k = Get-Item $_.PSPath; if ($k.GetValue('DistributionName') -ne 'hyperfactory-trial') { $k.GetValueNames() | Where-Object { $_ -ne 'State' } | ForEach-Object { "$($k.PSChildName) $_ $($k.GetValue($_))" } } })
    $root = Get-Item $lxss -ErrorAction SilentlyContinue
    if ($root) { "default $($root.GetValue('DefaultDistribution')) version $($root.GetValue('DefaultVersion'))" }
    if (Test-Path "$env:USERPROFILE\.wslconfig") { (Get-FileHash "$env:USERPROFILE\.wslconfig").Hash }
    if (Test-Path "$env:TEMP\other\ext4.vhdx") { 'other disk there' }
}
# Places where WSL may put a shortcut or a terminal profile for a new system.
function Shortcuts {
    @("$env:APPDATA\Microsoft\Windows\Start Menu", "$env:LOCALAPPDATA\Microsoft\Windows Terminal\Fragments") |
        Where-Object { Test-Path $_ } | ForEach-Object { Get-ChildItem $_ -Recurse -File | ForEach-Object FullName }
}
function Trial-Gone {
    Check 'no trial system left' (-not (Get-ChildItem $lxss -ErrorAction SilentlyContinue | Where-Object { (Get-ItemProperty $_.PSPath).DistributionName -eq 'hyperfactory-trial' }))
    Check 'no trial folder left' (-not (Test-Path "$kit\trial-files"))
}
function No-Names {
    $secrets = @($env:USERNAME, $env:COMPUTERNAME, $env:USERPROFILE, $kit, (Split-Path $kit)) +
        @(Get-NetIPAddress | ForEach-Object IPAddress | Where-Object { $_.Length -gt 6 }) + @(Get-NetAdapter | ForEach-Object MacAddress | Where-Object { $_ })
    $told = @($secrets | Where-Object { $text.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    Check "no names, paths or addresses in result.txt ($($secrets.Count) looked for)" (-not $told)
}

$code = (Get-Content "$kit\2-trial.ps1" | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
Check 'never stops all of WSL, never changes the default or the policy' ($code -notmatch '--shutdown|--set-default|--set-version|Set-ExecutionPolicy|Set-MpPreference|Add-MpPreference|Invoke-Expression|\biex\b')

if ($Case -eq 'from-nothing') {
    '---- WSL removed from this machine; its Windows parts stay on, and a restart cannot be tried here'
    wsl.exe --uninstall; "uninstall: exit $LASTEXITCODE"
    Start-Sleep 20
    Check 'the WSL program is gone' (-not (Test-Path "$env:ProgramFiles\WSL\wsl.exe"))
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=yes;turn-on=no'
    Check 'asked, and stopped on no' ($global:code -eq 3 -and $shown -match 'wsl.exe --install --no-distribution')
    Check 'still no WSL' (-not (Test-Path "$env:ProgramFiles\WSL\wsl.exe"))
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=yes;turn-on=yes;sleep=no;clean-up=yes'
    if ($global:code -ne 4) {
        'what this machine offers instead:'
        $env:WSL_UTF8 = '1'; $ErrorActionPreference = 'Continue'
        foreach ($more in @('--status'), @('--install', '--no-distribution'), @('--install', '--no-distribution', '--web-download'), @('--update')) {
            "> wsl $more"; (& "$env:SystemRoot\System32\wsl.exe" @more 2>&1 | ForEach-Object { "$_" -replace "`0", '' }) -join "`n"; "exit $LASTEXITCODE; program there: $(Test-Path "$env:ProgramFiles\WSL\wsl.exe")"
        }
        $ErrorActionPreference = 'Stop'
    }
    Check 'installed and asked for a restart' ($global:code -eq 4)
    Check 'the WSL program is there again' (Test-Path "$env:ProgramFiles\WSL\wsl.exe")
    '---- started again, without the restart a real computer may need'
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=yes;sleep=no;clean-up=yes'
    Check 'ran to the end' ($global:code -eq 0)
    Has 'reached the end'
    Check 'says how to remove WSL' ($shown -match 'This kit turned WSL on')
    Trial-Gone
}

if ($Case -eq 'real') {
    '---- a system of the same name that the kit did not make'
    New-Item -ItemType Directory "$env:TEMP\foreign" | Out-Null
    curl.exe -sSfL -o "$env:TEMP\debian.wsl" 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl'
    wsl.exe --import hyperfactory-trial "$env:TEMP\foreign" "$env:TEMP\debian.wsl" --version 2
    foreach ($more in @(@('-Place', 'RealComputer'), @('-Place', 'Disposable'), @('-CleanUp'))) {
        Trial ($more + @('-TestAnswers', 'begin=yes;clean-up=yes'))
        Check "$more leaves it alone" (($global:code -eq 2 -or $more[0] -eq '-CleanUp') -and (Test-Path "$env:TEMP\foreign\ext4.vhdx"))
        Remove-Item "$kit\result.txt" -ErrorAction SilentlyContinue
    }
    wsl.exe --unregister hyperfactory-trial
    '---- a folder of the same name that the kit did not make'
    New-Item -ItemType Directory "$kit\trial-files" | Out-Null; 'mine' > "$kit\trial-files\mine.txt"
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=yes'
    Check 'stops and leaves it' ($global:code -eq 2 -and (Test-Path "$kit\trial-files\mine.txt"))
    Remove-Item "$kit\trial-files", "$kit\result.txt" -Recurse
    '---- another Linux system there'
    New-Item -ItemType Directory "$env:TEMP\other" | Out-Null
    wsl.exe --import other-system "$env:TEMP\other" "$env:TEMP\debian.wsl" --version 2
    wsl.exe --terminate other-system | Out-Null
    $before = @(Others)
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=yes'
    Check 'refused' ($global:code -eq 2 -and $text -match 'other Linux systems or Docker Desktop' -and -not (Test-Path "$kit\trial-files"))
    Check 'nothing changed' (-not (Compare-Object $before @(Others)))
    wsl.exe --unregister other-system
    Remove-Item "$kit\result.txt"
    Wait-Quiet
    '---- a download that does not have its fingerprint'
    $bad = "$kit\bad-copy.ps1"
    (Get-Content "$kit\2-trial.ps1" -Raw).Replace("Sha = '5ec7", "Sha = '0000") | Set-Content $bad
    Trial -script $bad -more '-Place', 'RealComputer', '-TestAnswers', 'begin=yes'
    Check 'stops, and the file is gone' ($global:code -eq 1 -and $text -match 'expected fingerprint' -and -not (Test-Path "$kit\trial-files\debian.wsl"))
    Remove-Item $bad, "$kit\result.txt"
    Trial '-CleanUp'
    Trial-Gone
    Wait-Quiet
    '---- begin not confirmed'
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=no'
    Check 'does nothing' ($global:code -eq 3 -and -not (Test-Path "$kit\trial-files"))
    Remove-Item "$kit\result.txt"
    '---- the whole run, on a computer without git, then clean-up by the question'
    $path = $env:PATH
    $env:PATH = ($path -split ';' | Where-Object { $_ -notmatch '\\Git(\\|$)' }) -join ';'
    Check 'git is hidden' (-not (Get-Command git.exe -ErrorAction SilentlyContinue))
    $places = @(Shortcuts)
    Wait-Quiet
    Trial '-Place', 'RealComputer', '-TestAnswers', 'begin=yes;sleep=no;clean-up=yes'
    $env:PATH = $path
    Check 'ran to the end' ($global:code -eq 0)
    Has 'no git on Windows'
    Has 'bytes unchanged and accepted by git inside: yes'
    Check 'the real-computer form leaves out the heavy tests' ($text -notmatch 'Cold starts|A crash in|Limits Linux|disk file:')
    Trial-Gone
    Check 'no shortcut or terminal profile left' (-not (Compare-Object $places @(Shortcuts)))
    No-Names
}

if ($Case -eq 'disposable') {
    "Defender real-time protection on this machine: $((Get-MpComputerStatus).RealTimeProtectionEnabled)"
    # Another system, stopped, and the user's settings file: both must come through untouched.
    New-Item -ItemType Directory "$env:TEMP\other" | Out-Null
    curl.exe -sSfL -o "$env:TEMP\debian.wsl" 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl'
    wsl.exe --import other-system "$env:TEMP\other" "$env:TEMP\debian.wsl" --version 2
    wsl.exe --terminate other-system | Out-Null
    Set-Content "$env:USERPROFILE\.wslconfig" '[wsl2]', 'memory=8GB'
    $before = @(Others); $places = @(Shortcuts)
    $all = @('-Place', 'Disposable', '-TestAnswers', 'begin=yes;sleep=yes;slept=now;clean-up=no')
    Interrupt 'fingerprint right' 2 $all
    Interrupt 'Set-up of the trial system' 9 $all
    '---- started again'
    Trial $all
    Check 'ran to the end' ($global:code -eq 0)
    foreach ($line in 'Windows drives mounted: 0', 'Windows graphics share mounted: 0', 'passed, \d+ ms', 'ACTS OVER', 'npm test: exit 0', 'same commit as inside: yes', '# fail 0', 'check still running after waking: yes', 'counted \d+', '50 starts, \d+ failed', 'new crash files holding the planted word: 0', 'reached the end') { Has $line }
    Check 'every try to get out was refused' ($text -notmatch '= OPEN')
    No-Names
    '---- kept, then removed by -CleanUp'
    Check 'kept when not confirmed' (Test-Path "$kit\trial-files\disk\ext4.vhdx")
    Trial '-CleanUp'
    Trial-Gone
    Check 'result.txt stays' (Test-Path "$kit\result.txt")
    Check 'other system, .wslconfig and defaults unchanged' (-not (Compare-Object $before @(Others)))
    Check 'no shortcut or terminal profile left' (-not (Compare-Object $places @(Shortcuts)))
    "other system still starts: $(wsl.exe -d other-system --exec echo yes)"
}

"$failed failed"
exit $failed
