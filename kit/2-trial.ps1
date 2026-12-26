# Step 2 of the Hyperfactory trial: can untrusted checks run in a private Linux system of our own inside Windows (WSL 2)?
#
#   -Place RealComputer   a computer that matters. Leaves out the memory and disk tests, the forced crash and the
#                         50 repeated starts, and refuses to run where any Linux system or Docker Desktop is.
#   -Place Disposable     a virtual machine that is deleted afterwards: everything.
#   -CleanUp              only removes what an earlier start of this script made.
#
# It works in one Linux system, "hyperfactory-trial", and one folder, "trial-files", beside this script.
# It never runs "wsl --shutdown" or "wsl --update", never changes .wslconfig, the default WSL version, virus
# scanner settings or the execution policy, and never starts, stops or changes another Linux system.
param(
    [ValidateSet('RealComputer', 'Disposable')][string]$Place,
    [switch]$CleanUp,
    # For the tests on GitHub only: answers instead of typing, like 'begin=yes;clean-up=no'.
    [string]$TestAnswers,
    # For the tests on GitHub only: behave as if WSL were not installed.
    [switch]$TestPretendWslMissing
)

if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    Write-Host 'This computer allows only a restricted kind of PowerShell, so this script cannot run. Nothing was done.'
    exit 2
}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (($TestAnswers -or $TestPretendWslMissing) -and -not $env:GITHUB_ACTIONS) { Write-Host 'The test settings work on GitHub only.'; exit 2 }

$name = 'hyperfactory-trial'
$work = Join-Path $PSScriptRoot 'trial-files'
$marker = Join-Path $work 'kit-marker.txt'
$result = Join-Path $PSScriptRoot 'result.txt'
$header = 'HYPERFACTORY TRIAL, STEP 2: a private Linux system inside Windows'
$lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
$programs = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$wslProgram = Join-Path $programs 'WSL\wsl.exe'

# The downloads, each from its maker, with the size and fingerprint (SHA-256) it must have.
$downloads = @(
    @{ File = 'debian.wsl'; Url = 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl'
        Sha = '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f' }
    @{ File = 'node.tar.xz'; Url = 'https://nodejs.org/dist/v26.6.0/node-v26.6.0-linux-x64.tar.xz'
        Sha = 'e53a8c8ca2ee7135de38e63859bd4f43002ae2d222f5b3a98ac1945db9f544bb' }
)

# ---- The result file: only lines chosen here, cleaned, and saved after each one so a stop loses nothing.

$lines = New-Object 'System.Collections.Generic.List[string]'

# Takes names and addresses out of a line. (Not named "Clean": PowerShell 7 uses that word.)
function Remove-Private([string]$text) {
    foreach ($secret in @($PSScriptRoot, $env:USERPROFILE, $env:COMPUTERNAME, $env:USERDNSDOMAIN, $env:USERDOMAIN, $env:USERNAME)) {
        if ($secret -and $secret.Length -ge 3) {
            $text = $text -replace "(?<![A-Za-z0-9])$([regex]::Escape($secret))(?![A-Za-z0-9])", '(removed)'
        }
    }
    $text -replace '\b([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b', '(removed)' `
        -replace '\b(\d{1,3}\.){3}\d{1,3}\b', '(removed)' `
        -replace '\b[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{0,4}){3,7}', '(removed)'
}

# Lines of our own are written as they are; text that came from a program is passed with -Foreign.
function Say([string]$text, [switch]$Foreign) {
    if ($Foreign) { $text = Remove-Private $text }
    Write-Host $text
    $lines.Add($text)
    Set-Content -LiteralPath $result -Value $lines -Encoding UTF8
}

function Title($text) { Say ''; Say "== $text" }

trap { Say "STOPPED by an error: $($_.Exception.Message)" -Foreign; Write-Host 'Starting again, or with -CleanUp, is safe.'; exit 1 }

function Stop-Trial($why, $code) { Say "STOPPED: $why"; exit $code }

function Ask($id, $question) {
    Write-Host ''
    Write-Host $question
    if ($TestAnswers) {
        $answer = ($TestAnswers -split ';' | Where-Object { $_ -like "$id=*" } | Select-Object -First 1) -replace '^[^=]*=', ''
        Write-Host "(test answer: $answer)"
        return $answer
    }
    "$(Read-Host 'Type and press Enter')".Trim()
}

# ---- Running a program: in our folder, with a time limit, output into files.

# $line is a command for cmd.exe, which passes bytes through pipes unchanged (PowerShell 5.1 does not).
# It holds only fixed words and file names relative to our folder, never a path of this computer.
function Native([string]$line, [int]$seconds) {
    $out = Join-Path $work 'out.txt'
    $err = Join-Path $work 'err.txt'
    $process = Start-Process cmd.exe -ArgumentList "/d /s /c `"$line`"" -WorkingDirectory $work -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    $null = $process.Handle   # without this PowerShell 5.1 loses the exit code
    try {
        if (-not $process.WaitForExit($seconds * 1000)) { return @{ Code = 'time limit'; Out = @(); Err = @() } }
    }
    finally {
        # Also when you press Ctrl+C: what this step started does not stay behind.
        if (-not $process.HasExited) { & "$env:SystemRoot\System32\taskkill.exe" /T /F /PID $process.Id | Out-Null }
    }
    # wsl.exe's own messages may be in another text form, which shows as NUL characters.
    $read = { param($file) @(Get-Content -LiteralPath $file -Encoding UTF8 | ForEach-Object { $_ -replace "`0", '' } | Where-Object { $_ }) }
    @{ Code = $process.ExitCode; Out = (& $read $out); Err = (& $read $err) }
}

# A command inside our Linux system, and nowhere else. $from is what it reads: a file, or nothing.
function Linux([string]$command, [int]$seconds, [string]$user = 'factory', [string]$from = 'NUL') {
    Native "`"%HF_WSL%`" -d $name -u $user --cd / --exec $command < $from" $seconds
}
function Job([string]$job, [int]$seconds, [string]$from = 'NUL') { Linux "bash /opt/inside/inside.sh $job" $seconds 'factory' $from }

# Stops the whole trial when a step that everything else needs did not work.
function Must($done, $what) {
    if ($done.Code -eq 0) { return }
    @($done.Err) + @($done.Out) | Where-Object { $_ } | Select-Object -Last 8 | ForEach-Object { Say "  $_" -Foreign }
    Stop-Trial "$what did not work (exit $($done.Code))" 1
}

# ---- What is ours

# Our system's registry entry, or nothing. Other entries are passed over unread but for their name.
function Our-System {
    if (Test-Path -LiteralPath $lxss) {
        Get-ChildItem -LiteralPath $lxss | Where-Object { (Get-ItemProperty -LiteralPath $_.PSPath).DistributionName -eq $name }
    }
}
function Other-Systems {
    if (Test-Path -LiteralPath $lxss) {
        @(Get-ChildItem -LiteralPath $lxss | ForEach-Object { (Get-ItemProperty -LiteralPath $_.PSPath).DistributionName } | Where-Object { $_ -and $_ -ne $name }).Count
    }
    else { 0 }
}

function Marker-Says($pattern) { (Test-Path -LiteralPath $marker) -and [bool](@(Get-Content -LiteralPath $marker) -match $pattern) }

# Stops unless the folder and a system of our name, where they exist, were made by this kit.
function Check-Ownership {
    $mine = Marker-Says '^hyperfactory-trial kit$'
    if ((Test-Path -LiteralPath $work) -and -not $mine -and (Get-ChildItem -LiteralPath $work -Force)) {
        Stop-Trial 'the folder "trial-files" exists and was not made by this kit. Nothing was touched.' 2
    }
    $system = Our-System
    if (-not $system) { return }
    $base = "$((Get-ItemProperty -LiteralPath $system.PSPath).BasePath)" -replace '^\\\\\?\\', ''
    # Ours only if its disk is in our marked folder, and its id is the one we noted (if we got that far).
    if (-not $mine -or $base.TrimEnd('\') -ne (Join-Path $work 'disk') -or -not (Marker-Says "^system: (none|$([regex]::Escape($system.PSChildName)))$")) {
        Stop-Trial "a Linux system called $name exists and was not made by this kit. Nothing was touched." 2
    }
}

function Note($line) { Add-Content -LiteralPath $marker -Value $line -Encoding ASCII }

function Write-Marker($system) {
    $turnedOn = Marker-Says '^wsl turned on by this kit$'
    Set-Content -LiteralPath $marker -Value 'hyperfactory-trial kit', "system: $system" -Encoding ASCII
    if ($turnedOn) { Note 'wsl turned on by this kit' }
}

# ---- Removing

# After a stop in the middle of an import, WSL takes a moment before it can remove what is half there.
function Remove-OurSystem {
    foreach ($try in 1..12) {
        if (-not (Our-System)) { return }
        Check-Ownership
        $removed = Native "`"%HF_WSL%`" --unregister $name < NUL" 300
        if ($removed.Code -eq 0) { return }
        Start-Sleep 5
    }
    Must $removed 'removing the trial system (restart the computer, then start this again)'
}

function Remove-Trial {
    Check-Ownership
    Remove-OurSystem
    if (Marker-Says '^wsl turned on by this kit$') {
        Write-Host 'This kit turned WSL on. To remove WSL again: Settings, Apps, Installed apps, "Windows Subsystem for Linux", Uninstall.'
    }
    if (Marker-Says '^hyperfactory-trial kit$') { Remove-Item -LiteralPath $work -Recurse -Force }
    Write-Host 'Removed the trial system and the folder "trial-files". result.txt stays.'
}

$env:HF_WSL = $wslProgram
$env:WSL_UTF8 = '1'
# Git, where used below, must not pick up settings or hooks of yours.
$env:GIT_CONFIG_NOSYSTEM = '1'
$env:GIT_CONFIG_GLOBAL = 'NUL'
$env:GIT_TERMINAL_PROMPT = '0'

if ($CleanUp) {
    if (-not (Test-Path -LiteralPath $work)) { Write-Host 'There is nothing to remove.'; exit 0 }
    Remove-Trial
    exit 0
}

# ---- Before anything is done

if (-not $Place) { Write-Host 'Start with -Place RealComputer or -Place Disposable (see READ ME FIRST).'; exit 2 }
$real = $Place -eq 'RealComputer'
if ((Test-Path -LiteralPath $result) -and (Get-Content -LiteralPath $result -TotalCount 1) -ne $header) {
    Write-Host 'There is a result.txt here that this script did not write. Move the script to a folder of its own.'
    exit 2
}
Say $header
Say 'Read this before you send it. It is plain text and should hold no names, addresses or passwords.'
Say "Kind of place: $Place"

if (-not [Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { Stop-Trial 'this trial needs the 64-bit PowerShell on an Intel or AMD computer' 2 }
if ($PSScriptRoot.StartsWith('\\')) { Stop-Trial 'put the folder on a disk of this computer, not on a network share' 2 }
Check-Ownership
if ($real) {
    $docker = (Test-Path -LiteralPath (Join-Path $programs 'Docker\Docker')) -or (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop')) -or
        [bool](Get-Process 'Docker Desktop', 'com.docker.backend' -ErrorAction SilentlyContinue)
    if ((Other-Systems) -or $docker) { Stop-Trial 'this computer has other Linux systems or Docker Desktop, which the trial could disturb. Nothing was done.' 2 }
    if (-not (Our-System) -and (Get-Process vmmemWSL -ErrorAction SilentlyContinue)) { Stop-Trial 'WSL is running here: another account may be using it, or it has not gone to rest yet. If nobody uses it, wait two minutes and start again. Nothing was done.' 2 }
}
$free = (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($PSScriptRoot))).AvailableFreeSpace / 1GB
if ($free -lt 5) { Stop-Trial 'less than 5 GB of this disk is free' 2 }

Write-Host @"

This will:
 - download Debian Linux (about 90 MB) and Node.js (about 30 MB), and check their fingerprints,
 - make one private Linux system "$name" in the folder "trial-files" beside this script,
   and install about 60 MB of Debian packages in it,
 - run our tests in that system and write result.txt,
 - ask before removing it all again.
It takes about 10 minutes and about 2 GB of disk. You can stop it with Ctrl+C and start it again.
$(if (-not $real) { 'On a disposable machine it also tests memory and disk limits, makes a program crash and starts the system 50 times.' })
"@
if ((Ask 'begin' 'Type yes to begin') -ne 'yes') { Stop-Trial 'not begun; nothing was done' 3 }

# ---- WSL itself

Title 'WSL'
$ready = (Test-Path -LiteralPath $wslProgram) -and (Get-Service vmcompute -ErrorAction SilentlyContinue)
if ($TestPretendWslMissing) { $ready = $false }
if (-not $ready) {
    if (-not $TestPretendWslMissing -and -not (Test-Path -LiteralPath $wslProgram) -and (Get-Service LxssManager -ErrorAction SilentlyContinue)) {
        Stop-Trial 'an old WSL is here. It is shared with all Linux systems, so this script does not update it. You can run "wsl --update" yourself.' 2
    }
    Write-Host @'

WSL (Linux inside Windows) is not turned on here. Turning it on runs exactly this command, as administrator:

    wsl.exe --install --no-distribution

It turns on the Windows parts "Virtual Machine Platform" and "Windows Subsystem for Linux" and downloads WSL from
Microsoft (about 300 MB). Windows then needs a restart. Programs such as VirtualBox or VMware may run slower
afterwards, and some games' cheat protection dislikes it. You can turn it off again later.
'@
    if ((Ask 'turn-on' 'Type yes to turn WSL on, anything else to stop') -ne 'yes') { Stop-Trial 'WSL was not turned on; nothing was changed' 3 }
    New-Item -ItemType Directory -Force $work | Out-Null
    if (-not (Test-Path -LiteralPath $marker)) { Write-Marker 'none' }
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $how = @{ FilePath = "$env:SystemRoot\System32\wsl.exe"; ArgumentList = '--install', '--no-distribution'; PassThru = $true }
    if (-not $admin) { $how.Verb = 'RunAs' } else { $how.NoNewWindow = $true }   # RunAs: Windows asks you first
    $install = Start-Process @how
    $null = $install.Handle
    if (-not $install.WaitForExit(1800000)) { Stop-Trial 'turning WSL on did not finish in 30 minutes; let it finish, restart, and start this again' 1 }
    if ($install.ExitCode -ne 0) { Stop-Trial "turning WSL on failed (exit $($install.ExitCode))" 1 }
    Note 'wsl turned on by this kit'
    Say 'WSL was turned on. Now RESTART the computer yourself, then start this script again the same way.'
    exit 4
}
$version = (Get-Item -LiteralPath $wslProgram).VersionInfo.ProductVersion
Say "WSL version: $(($version -split '\.')[0..2] -join '.')"
if ([int]($version -split '\.')[0] -lt 2) { Stop-Trial 'WSL is too old. This script does not update it; you can run "wsl --update" yourself.' 2 }

New-Item -ItemType Directory -Force $work | Out-Null
if (-not (Test-Path -LiteralPath $marker)) { Write-Marker 'none' }
$total = [Diagnostics.Stopwatch]::StartNew()

# The kit's own files, to see at the end whether anything removed or changed one.
function Kit-Files {
    @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'inside'), (Join-Path $PSScriptRoot 'service') -Recurse -File) |
        ForEach-Object { "$($_.FullName) $((Get-FileHash -LiteralPath $_.FullName).Hash)" }
}
$kitAtStart = Kit-Files

# ---- Download and check

Title 'Downloads'
foreach ($download in $downloads) {
    $file = Join-Path $work $download.File
    $good = { (Test-Path -LiteralPath $file) -and (Get-FileHash -LiteralPath $file).Hash -eq $download.Sha }
    if (-not (& $good)) {
        $fetched = Native "`"%SystemRoot%\System32\curl.exe`" -sSfL --proto =https --retry 2 --max-time 900 -o $($download.File) $($download.Url)" 1000
        Must $fetched "downloading $($download.File)"
        if (-not (& $good)) { Remove-Item -LiteralPath $file; Stop-Trial "$($download.File) does not have the expected fingerprint. It was deleted and not used." 1 }
    }
    Say "$($download.File): $([int]((Get-Item -LiteralPath $file).Length / 1MB)) MB, fingerprint right"
}

# ---- The Linux system, made new at every start

Title 'Set-up of the trial system'
$watch = [Diagnostics.Stopwatch]::StartNew()
Remove-OurSystem
Write-Marker 'none'
$disk = Join-Path $work 'disk'
if (Test-Path -LiteralPath $disk) { Remove-Item -LiteralPath $disk -Recurse -Force }   # left by a stopped import
$import = Native "`"%HF_WSL%`" --import $name disk debian.wsl --version 2 < NUL" 600
if ($import.Code -ne 0) {
    # One failed start in fifteen was seen in trials. Once more, then give up.
    Say "the first import failed (exit $($import.Code)); trying once more"
    Remove-OurSystem
    if (Test-Path -LiteralPath $disk) { Remove-Item -LiteralPath $disk -Recurse -Force }
    $import = Native "`"%HF_WSL%`" --import $name disk debian.wsl --version 2 < NUL" 600
}
Must $import 'importing Debian'
Write-Marker (Our-System).PSChildName

# First of all: no Windows drives, no Windows programs, no graphics share. It takes effect at the next start.
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'inside\wsl.conf') -Destination $work
Must (Linux 'tee /etc/wsl.conf' 180 'root' 'wsl.conf') 'writing the settings of the trial system'
Must (Native "`"%HF_WSL%`" --terminate $name < NUL" 120) 'restarting the trial system'

# Our files go in through a pipe, since the system cannot see Windows' disks.
$send = Join-Path $work 'send'
if (Test-Path -LiteralPath $send) { Remove-Item -LiteralPath $send -Recurse -Force }
New-Item -ItemType Directory $send | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'inside'), (Join-Path $PSScriptRoot 'service') -Destination $send -Recurse
Copy-Item -LiteralPath "$env:SystemRoot\System32\hostname.exe" -Destination (Join-Path $send 'inside\brought.exe')   # for the escape tries
Must (Native "`"%SystemRoot%\System32\tar.exe`" -cf send.tar -C send inside service" 120) 'packing the files'
Must (Linux 'tar --no-same-owner -xf - -C /opt' 180 'root' 'send.tar') 'copying the files in'
Must (Linux 'bash /opt/inside/setup.sh' 900 'root') 'installing the Debian packages'
Must (Linux 'tar -xJf - -C /usr/local --strip-components=1' 300 'root' 'node.tar.xz') 'installing Node'
Say "set-up took $([int]$watch.Elapsed.TotalSeconds) s; disk file $([int]((Get-Item -LiteralPath (Join-Path $disk 'ext4.vhdx')).Length / 1MB)) MB"

# ---- What the trial is about

# Writes what a job printed; a job that failed is noted and the trial goes on.
function Report($done, $limit = 40) {
    $done.Out | Select-Object -First $limit | ForEach-Object { Say "  $_" -Foreign }
    if ($done.Code -ne 0) {
        Say "  FAILED (exit $($done.Code))"
        $done.Err | Select-Object -Last 5 | ForEach-Object { Say "  $_" -Foreign }
    }
}

Title 'Settings inside (0 is right for both)'
Report (Job 'settings' 180)

Title 'Self-test of our Linux sandbox'
Report (Job 'self-test' 200)

Title 'The project goes in'
New-Item -ItemType Directory -Force (Join-Path $work 'project') | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'inside\project\*') -Destination (Join-Path $work 'project')

# The project goes in as a git bundle and a branch comes out as one. With git on Windows, what comes out is
# treated as hostile: every object checked, one named branch only, nothing checked out, no hooks.
$git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$env:HF_GIT = if ($git) { $git.Source } else { '' }
function Git([string]$arguments) { Native "`"%HF_GIT%`" -c core.hooksPath=NUL $arguments" 120 }
if ($git) {
    if (Test-Path -LiteralPath (Join-Path $work 'project\.git')) { Remove-Item -LiteralPath (Join-Path $work 'project\.git') -Recurse -Force }
    Must (Git '-C project init -q -b main') 'git init'
    Must (Git '-C project add -A') 'git add'
    Must (Git '-C project -c user.name=trial -c user.email=trial@example.invalid commit -qm first') 'git commit'
    $in = Native "`"%HF_GIT%`" -C project bundle create -q - HEAD main | `"%HF_WSL%`" -d $name --cd / --exec bash /opt/inside/inside.sh project-in" 180
}
else { $in = Job 'project-make' 120 }
Must $in 'getting the project in'
Say "project in: $(if ($git) { 'as a git bundle from Windows, through a pipe' } else { 'made inside (no git on Windows)' })"

Title 'Tries to get out, from inside the sandbox ("refused" is right; there is no comparison outside it)'
Report (Job 'acts' 200)

Title 'Normal work'
Report (Job 'work' 400)

Title 'The branch comes out'
$out = Native "`"%HF_WSL%`" -d $name --cd / --exec bash /opt/inside/inside.sh branch-out < NUL > out.bundle" 180
Report $out
$tip = (Job 'tip' 60).Out | Select-Object -First 1
if ($git) {
    $checked = Join-Path $work 'checked.git'
    if (Test-Path -LiteralPath $checked) { Remove-Item -LiteralPath $checked -Recurse -Force }
    Must (Git 'init -q --bare checked.git') 'git init'
    $heads = (Git 'bundle list-heads out.bundle').Out
    $fetch = Git '-C checked.git -c fetch.fsckObjects=true -c transfer.fsckObjects=true fetch -q --no-tags ../out.bundle refs/heads/hf-result:refs/heads/hf-result'
    $got = (Git '-C checked.git rev-parse refs/heads/hf-result').Out | Select-Object -First 1
    $ok = @($heads).Count -eq 1 -and $fetch.Code -eq 0 -and $got -eq $tip -and (Git '-C checked.git fsck --strict').Code -eq 0
    Say "branch out: one named branch, objects checked, same commit as inside: $(if ($ok) { 'yes' } else { 'NO' })"
}
else {
    $back = (Job 'verify' 120 'out.bundle').Out | Select-Object -First 1
    $same = $back -eq (Get-FileHash -LiteralPath (Join-Path $work 'out.bundle')).Hash.ToLower()
    Say "branch out: bytes unchanged and accepted by git inside: $(if ($same) { 'yes' } else { 'NO' })"
}

Title 'Our sandbox tests, inside the trial system'
Report (Job 'tests' 800)

# ---- Sleep and wake

Title 'Sleep and wake'
if ((Ask 'sleep' 'To try sleep and wake, type yes. Anything else skips it.') -ne 'yes') { Say 'skipped' }
else {
    $log = Join-Path $work 'sleep.txt'
    $waiting = Start-Process $wslProgram -ArgumentList "-d $name --cd / --exec bash /opt/inside/inside.sh sleep-check" -NoNewWindow -PassThru -RedirectStandardOutput $log -RedirectStandardError (Join-Path $work 'sleep-err.txt') -RedirectStandardInput (Join-Path $work 'wsl.conf')
    try {
        $clock = { [int64](((Linux 'date +%s' 60).Out | Select-Object -First 1)) - [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
        Start-Sleep 5
        Say "Linux clock minus Windows clock, before: $(& $clock) s"
        $null = Ask 'slept' 'Now put the computer to sleep for one minute, wake it, and press Enter.'
        Say "check still running after waking: $(if ($waiting.HasExited) { 'NO' } else { 'yes' })"
        Say "Linux clock minus Windows clock, after: $(& $clock) s"
        $null = Job 'wake' 60
        if ($waiting.WaitForExit(120000)) { Get-Content -LiteralPath $log | ForEach-Object { Say "  $_" -Foreign } }
        else { Say '  the check did not end: FAILED' }
    }
    finally { if (-not $waiting.HasExited) { Stop-Process -Id $waiting.Id -Force } }
}

# ---- Only on a machine that will be deleted

function Cold-Starts($count) {
    $times = @(); $failures = 0
    foreach ($i in 1..$count) {
        $null = Native "`"%HF_WSL%`" --terminate $name < NUL" 120
        $start = [Diagnostics.Stopwatch]::StartNew()
        $on = Linux 'echo on' 120
        if (($on.Out | Select-Object -First 1) -eq 'on') { $times += [int]$start.Elapsed.TotalMilliseconds }
        else { $failures++; Say "  start $i FAILED (exit $($on.Code)) $($on.Out | Select-Object -First 2)" -Foreign }
    }
    $sorted = @($times | Sort-Object)
    if ($sorted) { Say "  $count starts, $failures failed; ms: least $($sorted[0]), middle $($sorted[[int]($sorted.Count / 2)]), most $($sorted[-1])" }
    else { Say "  $count starts, all failed" }
}

# File names only: the content of older crash files is nobody's business.
function Crash-Files { $folder = Join-Path $env:TEMP 'wsl-crashes'; if (Test-Path -LiteralPath $folder) { Get-ChildItem -LiteralPath $folder -File } }

if (-not $real) {
    Title 'Cold starts (the trial system alone is stopped each time)'
    Cold-Starts 50

    Title 'A crash in the sandbox'
    $word = "planted$([guid]::NewGuid().ToString('N'))"
    $before = @(Crash-Files | ForEach-Object Name)
    $started = Get-Date
    Report (Job "crash $word" 200)
    Start-Sleep 10
    $new = @(Crash-Files | Where-Object { $before -notcontains $_.Name })
    Say "Windows crash folder: $($before.Count) files before, $($new.Count) new"
    Say "new crash files holding the planted word: $(@($new | Where-Object { $_.LastWriteTime -ge $started } | Where-Object { Select-String -LiteralPath $_.FullName -Pattern $word -SimpleMatch -Quiet }).Count)"
    Report (Linux 'bash /opt/inside/inside.sh crash-files' 120 'root')

    Title 'Limits Linux itself has'
    Report (Linux 'bash /opt/inside/limits.sh' 300 'root')

    Title 'Does the disk file shrink again'
    $vhdx = Join-Path $disk 'ext4.vhdx'
    $size = { $null = Native "`"%HF_WSL%`" --terminate $name < NUL" 120; Start-Sleep 5; [int]((Get-Item -LiteralPath $vhdx).Length / 1MB) }
    $first = & $size
    Must (Linux 'dd if=/dev/urandom of=/var/tmp/hf-big bs=1M count=500 status=none' 300 'root') 'writing 500 MB'
    $full = & $size
    $null = Linux 'rm /var/tmp/hf-big' 60 'root'
    $null = Linux 'fstrim /' 120 'root'
    Say "  disk file: $first MB, with 500 MB written $full MB, after deleting and trimming $(& $size) MB"
}

# ---- What a virus scanner did

Title 'Virus scanner'
$scanner = try { (Get-CimInstance -Namespace root/Microsoft/Windows/Defender -Query 'SELECT RealTimeProtectionEnabled FROM MSFT_MpComputerStatus' -OperationTimeoutSec 30).RealTimeProtectionEnabled } catch { $null }
Say "Microsoft Defender real-time protection: $(if ($null -eq $scanner) { 'unknown' } elseif ($scanner) { 'on' } else { 'off' })"
Say "kit files removed or changed during the trial: $(@(Compare-Object @($kitAtStart) @(Kit-Files)).Count)"
Say "downloads still unchanged: $(if (@($downloads | Where-Object { (Get-FileHash -LiteralPath (Join-Path $work $_.File)).Hash -ne $_.Sha }).Count) { 'NO' } else { 'yes' })"
foreach ($i in 1..3) {
    $start = [Diagnostics.Stopwatch]::StartNew()
    $null = Job 'work' 400
    Say "the same normal work again, run ${i}: $([int]$start.Elapsed.TotalMilliseconds) ms"
}

Title 'End'
Say "the trial took $([int]$total.Elapsed.TotalMinutes) minutes and reached the end"
if ((Ask 'clean-up' 'Remove the trial system and the folder "trial-files" now? Type yes to remove.') -eq 'yes') {
    Remove-Trial
    Say 'trial system and its folder removed'
}
else {
    $null = Native "`"%HF_WSL%`" --terminate $name < NUL" 120
    Write-Host 'Kept. To remove it later, start this script with -CleanUp.'
}
Write-Host "`nDone. Send back result.txt, in the folder of this script."
exit 0
