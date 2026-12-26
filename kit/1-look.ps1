# Step 1 of the Hyperfactory trial. It only looks.
#
# It changes nothing, downloads nothing, needs no administrator rights, starts no other program itself
# and no Linux system.
# The only file it writes is result.txt beside this script.
#
# Everything comes from four places, none of which can start or install WSL:
#   the registry and files (reading them runs nothing),
#   the list of running processes and services (a list, nothing is touched),
#   CIM, Windows' own catalogue of facts (queries only, no method is called).
# wsl.exe is never run: where WSL is not installed, running it can offer or start an install,
# and where it is installed it can start WSL's service.

# Some company computers allow only a cut-down PowerShell, in which much of this would fail half-way.
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    Write-Host 'This computer allows only a restricted kind of PowerShell, so this script cannot look. Nothing was done.'
    exit 1
}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$header = 'HYPERFACTORY TRIAL, STEP 1: what this computer has'
$result = Join-Path $PSScriptRoot 'result.txt'

# A file of the same name that is not ours must not be overwritten.
if ((Test-Path -LiteralPath $result) -and (Get-Content -LiteralPath $result -TotalCount 1) -ne $header) {
    Write-Host 'There is already a result.txt here that this script did not write. Move the script to a folder of its own.'
    exit 1
}

$lines = New-Object 'System.Collections.Generic.List[string]'
$lines.Add($header)
$lines.Add('Read this before you send it. It is plain text and should hold no names, addresses or passwords.')
$lines.Add('Delete anything you would rather not send.')

function Title($text) { $lines.Add(''); $lines.Add("== $text") }

# One line of the result. A read that fails says so instead of guessing.
function Look($name, [scriptblock]$read) {
    try { $value = & $read } catch { $value = 'could not be read' }
    $lines.Add("${name}: $value")
}

# Null when the key is not there; an error (shown as "could not be read") when it is closed to us.
function Reg($path) { if (Test-Path -LiteralPath $path) { Get-ItemProperty -LiteralPath $path } }

# The time limit keeps a sick CIM service from hanging the script.
function Cim($query, $space = 'root/cimv2') { Get-CimInstance -Namespace $space -Query $query -OperationTimeoutSec 30 }

function YesNo($value) { if ($null -eq $value) { 'unknown' } elseif ($value) { 'yes' } else { 'no' } }

# Three parts only: four would look like a network address and be removed.
function Short($version) { (("$version" -split '[^0-9]+') | Select-Object -First 3) -join '.' }

# Whether Windows has a service of this name. A part of Windows that is off has none.
# (Asking CIM for the list of Windows parts was tried: it starts the service "Windows Modules Installer".)
function Has-Service($name) { [bool](Get-Service -Name $name -ErrorAction SilentlyContinue) }

function Processes($names) { @(Get-Process -Name $names -ErrorAction SilentlyContinue) }

$programs = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }

# Takes the names of this user and computer out of text that came from the system.
# (Not named "Clean": that word means something else to PowerShell 7.)
function Remove-Names([string]$text) {
    foreach ($secret in @($env:USERPROFILE, $env:COMPUTERNAME, $env:USERDNSDOMAIN, $env:USERDOMAIN, $env:USERNAME)) {
        if ($secret -and $secret.Length -ge 2) {
            $text = $text -replace "(?<![A-Za-z0-9])$([regex]::Escape($secret))(?![A-Za-z0-9])", '(removed)'
        }
    }
    $text
}

# ---- Windows and the computer

Title 'Windows'
$windows = Reg 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$build = [int]$windows.CurrentBuildNumber
Look 'system' {
    $kind = if ($windows.InstallationType -ne 'Client') { 'Windows Server' } elseif ($build -ge 22000) { 'Windows 11' } else { 'Windows 10' }
    "$kind $($windows.DisplayVersion), build $build.$($windows.UBR)"
}
Look 'edition' {
    $edition = $windows.EditionID
    if ($edition -like 'Core*') { "Home ($edition)" } elseif ($edition -like 'Professional*') { "Pro ($edition)" } else { $edition }
}
Look 'processor type' { if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE } }
Look 'run as administrator' {
    $me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    YesNo $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

Title 'Can it run a virtual machine'
$computer = $null; $processor = $null
try { $computer = Cim 'SELECT HypervisorPresent,Manufacturer,Model,TotalPhysicalMemory FROM Win32_ComputerSystem' } catch { }
try { $processor = @(Cim 'SELECT Name,Manufacturer,VirtualizationFirmwareEnabled,SecondLevelAddressTranslationExtensions FROM Win32_Processor')[0] } catch { }
$isVirtual = if ($computer) { "$($computer.Manufacturer) $($computer.Model)" -match 'Virtual Machine|VMware|VirtualBox|innotek|QEMU|KVM|Xen|HVM' }
# The one line with text we did not write ourselves, so names are removed from it.
Look 'processor' { if ($processor) { Remove-Names "$($processor.Name)".Trim() } else { 'unknown' } }
Look 'hypervisor running' { YesNo $computer.HypervisorPresent }
# While a hypervisor runs, Windows no longer shows what the processor itself can do.
Look 'virtualization on in firmware' {
    if (-not $computer) { 'unknown' }
    elseif (-not $computer.HypervisorPresent) { YesNo $processor.VirtualizationFirmwareEnabled }
    elseif ($isVirtual) { 'probably (a hypervisor is seen, but this is a virtual machine)' }
    else { 'yes (a hypervisor is running, so it must be)' }
}
Look 'second-level address translation' {
    if (-not $computer) { 'unknown' }
    elseif ($computer.HypervisorPresent) { 'cannot be read while a hypervisor runs' }
    else { YesNo $processor.SecondLevelAddressTranslationExtensions }
}
Look 'this computer is itself a virtual machine' { YesNo $isVirtual }
Look 'WSL inside a virtual machine here (nested)' {
    switch ($processor.Manufacturer) {
        'GenuineIntel' { 'possible with this maker of processor, if it has VT-x with EPT' }
        'AuthenticAMD' { if ($build -ge 20348) { 'possible with this maker of processor and this Windows' } else { 'no: AMD processors need Windows 11' } }
        default { 'unknown for this processor' }
    }
}
$homeEdition = $windows.EditionID -like 'Core*'
Look 'Hyper-V' { if (Has-Service 'vmms') { 'on' } elseif ($homeEdition) { 'not offered by the Home edition' } else { 'off (this edition offers it)' } }
Look 'Windows Sandbox' {
    if (Test-Path -LiteralPath "$env:SystemRoot\System32\WindowsSandbox.exe") { 'on' } elseif ($homeEdition) { 'not offered by the Home edition' } else { 'off or not offered' }
}
Look 'memory, GB (total, free now)' {
    $free = (Cim 'SELECT FreePhysicalMemory FROM Win32_OperatingSystem').FreePhysicalMemory
    $total = if ($computer) { '{0:N0}' -f ($computer.TotalPhysicalMemory / 1GB) } else { 'unknown' }
    $now = if ($free) { '{0:N0}' -f ($free / 1MB) } else { 'unknown' }
    "$total, $now"
}
Look 'free disk, GB (system drive)' { '{0:N0}' -f ((New-Object IO.DriveInfo $env:SystemDrive).AvailableFreeSpace / 1GB) }
Look 'free disk, GB (drive of this folder)' { '{0:N0}' -f ((New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($PSScriptRoot))).AvailableFreeSpace / 1GB) }

# ---- WSL

Title 'WSL (Linux inside Windows)'
Look 'Virtual Machine Platform or Hyper-V (WSL 2 needs one)' { if (Has-Service 'vmcompute') { 'on' } else { 'off' } }
Look 'WSL service' { if ((Has-Service 'WSLService') -or (Has-Service 'LxssManager')) { 'there' } else { 'not there' } }
Look 'WSL program' {
    $program = Join-Path $programs 'WSL\wsl.exe'
    if (Test-Path -LiteralPath $program) { "installed, version $(Short (Get-Item -LiteralPath $program).VersionInfo.ProductVersion)" } else { 'the current one is not installed' }
}
$lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
Look 'default WSL version' {
    $value = (Reg $lxss).DefaultVersion
    if ($value) { $value } else { 'not set' }
}
# One registry key per Linux system of this Windows account. Names are only looked at to count Docker's.
$systems = $null
try {
    $systems = @(if (Test-Path -LiteralPath $lxss) {
            Get-ChildItem -LiteralPath $lxss | ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } | Where-Object { $_.DistributionName }
        })
} catch { }
Look 'Linux systems of this Windows account' { if ($null -eq $systems) { throw 'closed' }; $systems.Count }
if ($systems) {
    # Bit 8 of Flags marks a system that runs in WSL's virtual machine, that is WSL 2.
    Look '  of these, WSL 2' { @($systems | Where-Object { $_.Flags -band 8 }).Count }
    Look '  of these, WSL 1' { @($systems | Where-Object { -not ($_.Flags -band 8) }).Count }
    Look '  of these, made by Docker Desktop' { @($systems | Where-Object { $_.DistributionName -like 'docker-desktop*' }).Count }
}
$lines.Add('Systems of other Windows accounts on this computer are not seen.')
# Seen from the processes alone: "vmmemWSL" is the memory of WSL's virtual machine. Other "vmmem" processes are
# other virtual machines (older WSL used one too); their names are never written, they can hold a machine's name.
Look 'WSL running now' {
    if ((Processes 'vmmemWSL').Count) { 'yes' }
    elseif ((Processes 'vmmem*').Count) { 'perhaps: a virtual machine is running, WSL''s or another' }
    elseif ((Processes @('wsl', 'wslhost')).Count) { 'perhaps: WSL programs are running, no virtual machine of it is seen' }
    else { 'none seen now (WSL that is in use can be off while idle)' }
}
Look 'settings file .wslconfig' {
    $file = Join-Path $env:USERPROFILE '.wslconfig'
    if (-not (Test-Path -LiteralPath $file)) { return 'none' }
    # Only names from this list are ever written, never anything else from the file.
    $known = 'memory processors swap swapFile kernel kernelCommandLine kernelModules safeMode localhostForwarding nestedVirtualization vmIdleTimeout instanceIdleTimeout networkingMode firewall dnsTunneling dnsProxy autoProxy guiApplications debugConsole pageReporting autoMemoryReclaim sparseVhd defaultVhdSize hostAddressLoopback ignoredPorts bestEffortDnsParsing maxCrashDumpCount' -split ' '
    $set = @(Get-Content -LiteralPath $file | ForEach-Object { if ($_ -match '^\s*([^#;\[=\s]+)\s*=') { $Matches[1] } })
    $named = @($known | Where-Object { $set -contains $_ })
    $other = @($set | Where-Object { $known -notcontains $_ }).Count
    "there; sets: $($named -join ', ') (and $other other)"
}
Look 'company rules for WSL' {
    $path = 'HKLM:\SOFTWARE\Policies\WSL'
    if (-not (Test-Path -LiteralPath $path)) { return 'none' }
    $key = Get-Item -LiteralPath $path
    $known = 'AllowWSL AllowInboxWSL AllowWSL1 AllowDiskMount AllowDebugShell AllowNestedVirtualizationUserSetting AllowKernelUserSetting AllowKernelCommandLineUserSetting AllowSystemDistroUserSetting AllowNetworkingModeUserSetting AllowFirewallUserSetting AllowKernelDebuggingUserSetting DefaultNetworkingMode' -split ' '
    $set = @($known | Where-Object { $key.GetValueNames() -contains $_ } | ForEach-Object { "$_=$([int]$key.GetValue($_))" })
    $other = @($key.GetValueNames() | Where-Object { $known -notcontains $_ }).Count
    "$($set -join ', ') (and $other other)"
}

# ---- What else could get in the way

Title 'Other programs that matter'
# Docker Desktop installs for one user (the usual way now) or for all.
Look 'Docker Desktop' {
    if ((Processes @('Docker Desktop', 'com.docker.backend')).Count) { return 'running' }
    $folders = (Join-Path $programs 'Docker\Docker'), (Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop')
    if (@($folders | Where-Object { Test-Path -LiteralPath $_ }).Count) { 'installed, not running' } else { 'not found' }
}
Look 'other virtual machine programs' {
    $found = @(
        if (Test-Path -LiteralPath (Join-Path $programs 'Oracle\VirtualBox')) { 'VirtualBox' }
        if ((Test-Path -LiteralPath (Join-Path $programs 'VMware')) -or (Test-Path -LiteralPath "${env:ProgramFiles(x86)}\VMware")) { 'VMware' }
    )
    if ($found) { $found -join ', ' } else { 'none of VirtualBox or VMware found' }
}
# Only the maker is written, from this list.
$makers = 'Defender', 'Norton', 'McAfee', 'Avast', 'AVG', 'Avira', 'Bitdefender', 'Kaspersky', 'ESET', 'Sophos', 'Malwarebytes', 'Trend Micro', 'F-Secure', 'Webroot', 'CrowdStrike', 'SentinelOne', 'Panda', 'G DATA', '360', 'Comodo'
Look 'virus scanners Windows knows of' {
    $names = @(Cim 'SELECT displayName FROM AntiVirusProduct' 'root/SecurityCenter2' | ForEach-Object { $_.displayName })
    $found = @($names | ForEach-Object { $name = $_; $maker = $makers | Where-Object { $name -like "*$_*" } | Select-Object -First 1; if ($maker) { $maker } else { 'another maker' } } | Sort-Object -Unique)
    if ($found) { $found -join ', ' } else { 'none listed' }
}
Look 'Microsoft Defender real-time protection' {
    $status = Cim 'SELECT RealTimeProtectionEnabled FROM MSFT_MpComputerStatus' 'root/Microsoft/Windows/Defender'
    YesNo $status.RealTimeProtectionEnabled
}
# Only the kind of VPN is written, never the name of an adapter or connection.
$kinds = [ordered]@{ 'WireGuard' = 'WireGuard|Wintun'; 'OpenVPN or TAP' = 'TAP-Windows|OpenVPN'; 'Tailscale' = 'Tailscale'; 'ZeroTier' = 'ZeroTier'; 'Cisco' = 'Cisco AnyConnect|Cisco Secure'; 'Fortinet' = 'Fortinet'; 'GlobalProtect' = 'PANGP'; 'NordVPN' = 'NordLynx'; 'Cloudflare WARP' = 'Cloudflare'; 'other VPN' = 'VPN' }
Look 'VPN network adapters' {
    $adapters = @(Cim 'SELECT Description FROM Win32_NetworkAdapter' | ForEach-Object { $_.Description } | Where-Object { $_ -notmatch 'WAN Miniport' })
    $found = @($kinds.Keys | Where-Object { $pattern = $kinds[$_]; @($adapters -match $pattern).Count })
    if ($found) { $found -join ', ' } else { 'none seen' }
}

# ---- Clean and write

# A second safety net: only chosen lines are written above, and anything like an address is removed from them.
$clean = @($lines | ForEach-Object {
        $_ -replace '\b([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b', '(removed)' `
            -replace '\b(\d{1,3}\.){3}\d{1,3}\b', '(removed)' `
            -replace '\b[0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{0,4}){3,7}', '(removed)'
    })
# Shown first: where writing is blocked, the text can still be copied from the window.
$clean | ForEach-Object { Write-Host $_ }
Write-Host ''
try { Set-Content -LiteralPath $result -Value $clean -Encoding UTF8 }
catch {
    Write-Host 'result.txt could not be written: something on this computer blocks writing in this folder.'
    Write-Host 'Copy the text above and send that, or move the folder elsewhere and start again.'
    exit 1
}
Write-Host 'Done. The same text is in result.txt, in the folder of this script.'
exit 0
