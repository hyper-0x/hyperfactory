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
        features  = @(Get-CimInstance Win32_OptionalFeature | ForEach-Object { "$($_.Name) $($_.InstallState)" })
        linux     = @(if (Test-Path $lxss) { @(Get-Item $lxss) + @(Get-ChildItem $lxss) | ForEach-Object { $k = $_; $k.GetValueNames() | ForEach-Object { "$($k.PSChildName) $_ $($k.GetValue($_))" } } })
        machine   = @(Get-Process vmmemWSL, vmmem -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) $($_.Id)" })
        files     = @(@($env:USERPROFILE, "$env:SystemDrive\", $programs, $kit) | ForEach-Object { Get-ChildItem -LiteralPath $_ -Force | Where-Object Name -notin 'result.txt', 'pagefile.sys', 'swapfile.sys', 'DumpStack.log.tmp' | ForEach-Object { "$($_.FullName) $($_.Length)" } }
            Get-ChildItem -LiteralPath $kit -Recurse -Force -File | Where-Object Name -ne 'result.txt' | ForEach-Object { "$($_.FullName) $((Get-FileHash $_.FullName).Hash)" }
            if (Test-Path "$env:USERPROFILE\.wslconfig") { (Get-FileHash "$env:USERPROFILE\.wslconfig").Hash } )
    }
}
$programs = $env:ProgramFiles

function Look($when) {
    "---- $when"
    Remove-Item "$kit\result.txt" -ErrorAction SilentlyContinue
    $before = Snapshot
    $watch = [Diagnostics.Stopwatch]::StartNew()
    & $shell -NoProfile -ExecutionPolicy Bypass -File "$kit\1-look.ps1" | Out-Null
    $code = $LASTEXITCODE
    "took $([int]$watch.Elapsed.TotalSeconds) s"
    $after = Snapshot
    Check 'ran to the end' ($code -eq 0)
    foreach ($part in 'services', 'features', 'linux', 'machine', 'files') {
        $diff = @(Compare-Object @($before[$part]) @($after[$part]) | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" })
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
# The promise that no program is started, held against the source without its comments.
$code = (Get-Content "$kit\1-look.ps1" | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
Check 'script starts no program' ($code -notmatch '(?i)Start-Process|Invoke-Expression|Invoke-CimMethod|Diagnostics\.Process|(^|[;|({&]\s*)(wsl|wsl\.exe|dism|bcdedit|cmd)(\s|$)|&\s*[''"$][^{]*\.exe')

# What do reads of this kind start by themselves? Shown with the on-demand service stopped.
foreach ($what in 'nothing', 'features', 'files and services') {
    Stop-Service TrustedInstaller -Force; Start-Sleep 5
    switch ($what) {
        'features' { Get-CimInstance -Query "SELECT InstallState FROM Win32_OptionalFeature WHERE Name='VirtualMachinePlatform'" | Out-Null }
        'files and services' { Get-Service vmms, vmcompute, LxssManager, WSLService -ErrorAction SilentlyContinue | ForEach-Object { "  service there: $($_.Name) $($_.Status)" }; "  sandbox file: $(Test-Path "$env:SystemRoot\System32\WindowsSandbox.exe")" }
    }
    Start-Sleep 5
    "after reading $what, TrustedInstaller is $((Get-Service TrustedInstaller).Status)"
}

# 1. A fresh machine: WSL there, nothing imported.
Look 'before anything is imported'
Has 'Linux systems of this Windows account: 0'
Has 'WSL running now: no'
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
$run = Start-Process $shell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$folder\1-look.ps1" -Credential $credential -LoadUserProfile -UseNewEnvironment -WorkingDirectory $folder -Wait -PassThru -RedirectStandardOutput "$folder\out.txt" -RedirectStandardError "$folder\err.txt"
Get-Content "$folder\err.txt"
$text = Get-Content "$folder\result.txt" -Raw
$text
Has 'run as administrator: no'
Has 'Linux systems of this Windows account: 0'
Has 'WSL running now: yes'
Check 'nothing was closed to an ordinary user but the lists Windows Server lacks' (@($text -split "`n" | Where-Object { $_ -match 'could not be read' -and $_ -notmatch 'virus scanners|Defender' }).Count -eq 0)

# A file of the same name that is not ours stays.
Set-Content "$kit\result.txt" 'mine'
& $shell -NoProfile -ExecutionPolicy Bypass -File "$kit\1-look.ps1" | Out-Null
Check 'a foreign result.txt is left alone' ($LASTEXITCODE -eq 1 -and (Get-Content "$kit\result.txt") -eq 'mine')

"$failed failed"
exit $failed
