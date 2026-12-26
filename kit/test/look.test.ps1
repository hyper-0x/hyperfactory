# For GitHub's throwaway machines only: runs 1-look.ps1 and checks that it changed nothing and told no names.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $env:GITHUB_ACTIONS) { throw 'this test makes users and Linux systems: it runs only on GitHub' }
$env:WSL_UTF8 = '1'
$kit = Split-Path $PSScriptRoot
$shell = (Get-Process -Id $PID).Path
$failed = 0
function Check($what, $ok) { if ($ok) { "ok      $what" } else { "FAILED  $what"; $script:failed++ } }

function Snapshot {
    $lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    @{
        services  = @(Get-Service | ForEach-Object { "$($_.Name) $($_.Status)" })
        linux     = @(if (Test-Path $lxss) { @(Get-Item $lxss) + @(Get-ChildItem $lxss) | ForEach-Object { $k = $_; $k.GetValueNames() | ForEach-Object { "$($k.PSChildName) $_ $($k.GetValue($_))" } } })
        machine   = @(Get-Process vmmemWSL, vmmem -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) $($_.Id)" })
        files     = @(@($env:USERPROFILE, "$env:SystemDrive\", $programs, $kit) | ForEach-Object { Get-ChildItem -LiteralPath $_ -Force | Where-Object { $_.Name -notin 'result.txt', 'pagefile.sys', 'swapfile.sys', 'DumpStack.log.tmp' -and $_.Name -notlike 'ntuser*' } | ForEach-Object { "$($_.FullName) $($_.Length)" } }
            Get-ChildItem -LiteralPath $kit -Recurse -Force -File | Where-Object Name -ne 'result.txt' | ForEach-Object { "$($_.FullName) $((Get-FileHash $_.FullName).Hash)" }
            if (Test-Path "$env:USERPROFILE\.wslconfig") { (Get-FileHash "$env:USERPROFILE\.wslconfig").Hash } )
    }
}
$programs = $env:ProgramFiles
# Taken once before and once after all: asking for this list itself starts a service.
function Features { @(Get-CimInstance Win32_OptionalFeature | ForEach-Object { "$($_.Name) $($_.InstallState)" }) }
$featuresAtStart = Features

function Look($when) {
    "---- $when"
    Remove-Item "$kit\result.txt" -ErrorAction SilentlyContinue
    # Stopped first, so that a read that starts it shows.
    Stop-Service TrustedInstaller -Force; Start-Sleep 5
    $before = Snapshot
    $watch = [Diagnostics.Stopwatch]::StartNew()
    & $shell -NoProfile -ExecutionPolicy Bypass -File "$kit\1-look.ps1" | Out-Null
    $code = $LASTEXITCODE
    "took $([int]$watch.Elapsed.TotalSeconds) s"
    $after = Snapshot
    Check 'ran to the end' ($code -eq 0)
    foreach ($part in 'services', 'linux', 'machine', 'files') {
        $diff = @(Compare-Object @($before[$part]) @($after[$part]) | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" })
        # Windows starts and stops services of its own at any time: shown. Counted are those a look could wake.
        if ($part -eq 'services') {
            $other = @($diff | Where-Object { $_ -notmatch ' (TrustedInstaller|msiserver|WSLService|LxssManager|vmcompute|vmms|hns|WinDefend|wscsvc) ' })
            if ($other) { "        background: $($other -join '; ')" }
            $diff = @($diff | Where-Object { $other -notcontains $_ })
        }
        Check "unchanged: $part $($diff -join '; ')" (-not $diff)
    }
    $script:text = Get-Content "$kit\result.txt" -Raw
    $script:text
    $secrets = @($env:USERNAME, $env:COMPUTERNAME, $env:USERPROFILE, 'PLANTED') +
        @(Get-NetIPAddress | ForEach-Object IPAddress | Where-Object { $_.Length -gt 6 }) +
        @(Get-NetAdapter | ForEach-Object MacAddress | Where-Object { $_ })
    $told = @($secrets | Where-Object { $script:text.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    Check "no names or addresses in the file ($($secrets.Count) looked for)" (-not $told)
}
function Has($line) { Check "says: $line" ($text -match "(?m)^$line\r?$") }

$bytes = [IO.File]::ReadAllText("$kit\1-look.ps1")
Check 'script has Windows line ends' ($bytes -match "`r`n" -and $bytes -notmatch "(?<!`r)`n")
Check 'script is plain ASCII' ($bytes -notmatch '[^\x00-\x7f]')
# The promise that no program is started: every command the script runs is one of these, none of them a program.
$allowed = 'Cim', 'Feature', 'ForEach-Object', 'Get-ChildItem', 'Get-CimInstance', 'Get-Content', 'Get-Item', 'Get-ItemProperty', 'Get-Process', 'Get-Service', 'Has-Service', 'Join-Path', 'Look', 'New-Object', 'Processes', 'Reg', 'Remove-Names', 'Select-Object', 'Set-Content', 'Short', 'Sort-Object', 'Test-Path', 'Title', 'Where-Object', 'Write-Host', 'YesNo'
$tree = [Management.Automation.Language.Parser]::ParseFile("$kit\1-look.ps1", [ref]$null, [ref]$null)
$used = @($tree.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $name = $_.GetCommandName(); if ($name) { $name } else { "computed: $($_.Extent.Text)" } } | Sort-Object -Unique)
$extra = @($used | Where-Object { $allowed -notcontains $_ -and $_ -ne 'computed: & $read' })
Check "script starts no program $($extra -join ', ')" (-not $extra)

# 1. A fresh machine: WSL there, nothing imported.
Look 'before anything is imported'
Has 'Linux systems of this Windows account: 0'
Has 'WSL running now: none seen now \(WSL that is in use can be off while idle\)'
Has 'settings file \.wslconfig: none'

# 2. WSL in use, with names planted wherever the script reads.
$image = "$env:RUNNER_TEMP\debian.wsl"
curl.exe -sSfL -o $image 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl'
if ((Get-FileHash $image).Hash -ne '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f') { throw 'wrong checksum' }
$planted = "PLANTED-$env:USERNAME-$env:COMPUTERNAME"
foreach ($name in $planted, 'docker-desktop') {
    wsl.exe --import $name "$env:RUNNER_TEMP\$name" $image --version 2
    if ($LASTEXITCODE) { throw "import failed: $LASTEXITCODE" }
}
Set-Content "$env:USERPROFILE\.wslconfig" "[wsl2]", "memory=2GB", "PLANTED$env:USERNAME=1", "$env:COMPUTERNAME = $env:USERPROFILE", "# processors=1"
New-Item 'HKLM:\SOFTWARE\Policies\WSL' -Force | Out-Null
Set-ItemProperty 'HKLM:\SOFTWARE\Policies\WSL' AllowWSL 1 -Type DWord
Set-ItemProperty 'HKLM:\SOFTWARE\Policies\WSL' "PLANTED$env:COMPUTERNAME" 1 -Type DWord
$busy = Start-Process wsl.exe -ArgumentList '-d', $planted, '--exec', 'sleep', '600' -PassThru -WindowStyle Hidden
Start-Sleep 20
Look 'WSL in use'
Has 'Linux systems of this Windows account: 2'
Has '  of these, WSL 2: 2'
Has '  of these, made by Docker Desktop: 1'
Has 'WSL running now: yes'
Has 'settings file \.wslconfig: there; sets: memory \(and 2 other\)'
Has 'company rules for WSL: AllowWSL=1 \(and 1 other\)'
Check 'the busy Linux system still runs' (-not $busy.HasExited -and (wsl.exe --list --running --quiet) -contains $planted)

# 3. An ordinary user without administrator rights.
'---- as an ordinary user'
$password = "Aa1!$([guid]::NewGuid().ToString('N').Substring(0, 10))"
net.exe user kitlook $password /add | Out-Null
$folder = 'C:\kitlook'
New-Item -ItemType Directory $folder | Out-Null
Copy-Item "$kit\1-look.ps1" $folder
icacls.exe $folder /grant 'kitlook:(OI)(CI)M' | Out-Null
$credential = New-Object Management.Automation.PSCredential 'kitlook', (ConvertTo-SecureString $password -AsPlainText -Force)
$run = Start-Process $shell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', "`$env:USERPROFILE='C:\Users\kitlook'; `$env:USERNAME='kitlook'; & '$folder\1-look.ps1'" -Credential $credential -LoadUserProfile -WorkingDirectory $folder -Wait -PassThru -RedirectStandardOutput "$folder\out.txt" -RedirectStandardError "$folder\err.txt"
Get-Content "$folder\err.txt"
$text = Get-Content "$folder\result.txt" -Raw
$text
Has 'run as administrator: no'
Has 'Linux systems of this Windows account: 0'
Has 'WSL running now: yes'
Check 'nothing was closed to an ordinary user but the lists Windows Server lacks' (@($text -split "`n" | Where-Object { $_ -match 'could not be read' -and $_ -notmatch 'virus scanners|Defender' }).Count -eq 0)

Check 'Windows parts are the same as at the start' (-not (Compare-Object $featuresAtStart (Features)))

# 4. States the runner is not in, brought about inside one PowerShell of their own.
function LookWith($setup) {
    Remove-Item "$kit\result.txt" -ErrorAction SilentlyContinue
    $script:shown = (& $shell -NoProfile -ExecutionPolicy Bypass -Command "$setup; & '$kit\1-look.ps1'; exit `$LASTEXITCODE" | Out-String)
    $script:code = $LASTEXITCODE
    $script:text = if (Test-Path "$kit\result.txt") { Get-Content "$kit\result.txt" -Raw } else { '' }
    $script:shown
}

'---- Docker Desktop installed for one user'
$docker = "$env:LOCALAPPDATA\Programs\DockerDesktop"
Check 'no Docker Desktop there before' (-not (Test-Path $docker))
New-Item -ItemType Directory $docker | Out-Null
LookWith '$null = 1'
Has 'Docker Desktop: installed, not running'
Remove-Item $docker

'---- every CIM query fails'
LookWith 'function Get-CimInstance { throw ''broken'' }'
Has 'hypervisor running: unknown'
Has 'virtualization on in firmware: unknown'
Has 'second-level address translation: unknown'
Has 'this computer is itself a virtual machine: unknown'
Has 'memory, GB \(total, free now\): could not be read'
Check 'a failed query is never "no" or 0 in that part' (($text -split '== WSL')[0] -replace 'run as administrator: \S+' -notmatch '(?m): (no|0|0, 0)\r?$')

'---- accounts named like our own words'
LookWith '$env:USERNAME = ''no''; $env:COMPUTERNAME = ''yes'''
Has 'run as administrator: yes'
Has 'Microsoft Defender real-time protection: no'
Check 'nothing of our own words is removed' ($text -notmatch 'removed')

'---- restricted PowerShell'
LookWith '$ExecutionContext.SessionState.LanguageMode = ''ConstrainedLanguage'''
Check 'stops with a plain sentence' ($code -eq 1 -and $shown -match 'restricted kind of PowerShell' -and -not $text)

'---- result.txt cannot be written'
LookWith 'function Set-Content { throw ''blocked'' }'
Check 'shows the text and says so' ($code -eq 1 -and $shown -match 'HYPERFACTORY TRIAL' -and $shown -match 'could not be written')

Check 'the guide is under 20 lines' (@(Get-Content "$kit\READ ME FIRST.txt").Count -lt 20)

# A file of the same name that is not ours stays.
Set-Content "$kit\result.txt" 'mine'
& $shell -NoProfile -ExecutionPolicy Bypass -File "$kit\1-look.ps1" | Out-Null
Check 'a foreign result.txt is left alone' ($LASTEXITCODE -eq 1 -and (Get-Content "$kit\result.txt") -eq 'mine')

"$failed failed"
exit $failed
