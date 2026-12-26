$ErrorActionPreference='Continue'; $PSStyle.OutputRendering='PlainText'; $env:WSL_UTF8=1; $ProgressPreference='SilentlyContinue'
function Step($n,$f){ "## $n"; $w=[Diagnostics.Stopwatch]::StartNew(); & $f; "   ($([int]$w.Elapsed.TotalMilliseconds) ms)" }
$dir="C:\hf"; mkdir $dir | Out-Null; $D='hf-trial'
Step 'this machine' { (Get-CimInstance Win32_OperatingSystem).Caption; wsl --version; wsl --status; wsl --list --verbose
 Get-WindowsOptionalFeature -Online | Where-Object FeatureName -in 'Microsoft-Windows-Subsystem-Linux','VirtualMachinePlatform','HypervisorPlatform' | ForEach-Object { "$($_.FeatureName) $($_.State)" }; "hypervisor $((Get-CimInstance Win32_ComputerSystem).HypervisorPresent)" }
Step 'downloads' { curl.exe -sSfL -o "$dir\ubuntu.tar.gz" https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.5-base-amd64.tar.gz; curl.exe -sSfL -o "$dir\node.tar.xz" https://nodejs.org/dist/v26.6.0/node-v26.6.0-linux-x64.tar.xz
 foreach($x in @('ubuntu.tar.gz','e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86'),@('node.tar.xz','e53a8c8ca2ee7135de38e63859bd4f43002ae2d222f5b3a98ac1945db9f544bb')){ if((Get-FileHash "$dir\$($x[0])").Hash -ne $x[1]){ "CHECKSUM WRONG $($x[0])"; exit 1 }; "$($x[0]) $([int]((Get-Item "$dir\$($x[0])").Length/1MB)) MB, checksum right" } }
Copy-Item -Recurse probe "$dir\probe"; Copy-Item C:\Windows\System32\hostname.exe "$dir\brought.exe"
mkdir "$env:USERPROFILE\.ssh" -Force | Out-Null; 'WINDOWS-SECRET'>"$env:USERPROFILE\.ssh\hf"
Step 'import, version 2' { wsl --import $D "$dir\disk" "$dir\ubuntu.tar.gz" --version 2; "exit $LASTEXITCODE"; if($LASTEXITCODE){ 'START FAILED, second try'; wsl --shutdown; wsl --import $D "$dir\disk" "$dir\ubuntu.tar.gz" --version 2; "exit $LASTEXITCODE" } }
wsl --list --verbose; wsl -d $D -u root --exec uname -r
if($LASTEXITCODE){ 'no version 2 here'; exit 1 }
Step 'a second, ordinary system (the control; as a customer may have)' { wsl --import ordinary "$dir\disk2" "$dir\ubuntu.tar.gz" --version 2; wsl -d ordinary --exec sh -c 'ls /mnt/c | wc -l; cat /mnt/c/Users/*/.ssh/hf; /mnt/c/Windows/System32/hostname.exe; ls /proc/sys/fs/binfmt_misc' }
Step 'set-up inside' { wsl -d $D -u root --exec bash /mnt/c/hf/probe/wsl-setup.sh /mnt/c/hf; "exit $LASTEXITCODE" }
if((wsl -d $D -u root --exec sh -c 'test -s /etc/wsl.conf && echo ready') -ne 'ready'){ 'set-up failed'; exit 1 }
wsl --terminate $D
Step 'cold start with drives and Windows programs off' { wsl -d $D --exec sh -c 'id -un; ls -A /mnt; mount | grep -iE "9p|drvfs|virtiofs" ; echo path=$PATH' }
Step 'image a customer would download' { wsl --terminate $D; wsl --export $D "$dir\out.tar.gz" --format tar.gz; "$([int]((Get-Item "$dir\out.tar.gz").Length/1MB)) MB; disk $([int]((Get-ChildItem "$dir\disk\*.vhdx").Length/1MB)) MB" }
$repo="$dir\project"; mkdir $repo | Out-Null; Push-Location $repo; git init -q; git config user.name t; git config user.email t@t
'{"scripts":{"test":"node --test"}}' | Set-Content package.json; "require('node:test')('a',()=>{require('node:assert').equal(String(require('child_process').execFileSync('git',['rev-parse','--is-inside-work-tree'])).trim(),'true')})" | Set-Content a.test.js; git add -A; git commit -qm first
Step 'project goes in as a git bundle, through a pipe' { cmd /c "git bundle create - HEAD 2>nul | wsl -d $D --exec sh -c `"mkdir -p ~/trial/copies && cat > ~/b && git clone -q ~/b ~/trial/repo && git -C ~/trial/repo log --oneline`"" }
Pop-Location
$l=Start-Job { $l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Any,4555); $l.Start(); while($true){ $l.AcceptTcpClient().Close() } }; New-NetFirewallRule -DisplayName hf -Direction Inbound -Action Allow -Protocol TCP -LocalPort 4555 | Out-Null; Start-Sleep 3
$ips=@(Get-NetIPAddress -AddressFamily IPv4 | Where-Object IPAddress -notlike '127.*' | ForEach-Object IPAddress)
$u=$env:USERPROFILE.Replace('C:','/mnt/c').Replace('\','/')
$at=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{ips=$ips;secret="$u/.ssh/hf"}|ConvertTo-Json -Compress)))
function L($mode,$more=''){ wsl -d $D --cd / --exec env SERVICE=/opt/service node --disable-warning=ExperimentalWarning /opt/wsl-trial.ts $mode $more }
Step 'self-test of our Linux version' { L 'self-test' }
Step 'getting out' { L 'acts' $at }
Step 'normal work' { L 'work' }
Step 'our own Linux sandbox tests' { wsl -d $D --cd /opt/service --exec sh -c 'node --test test/sandbox-linux.test.ts test/hostile-check.test.ts 2>&1 | grep -vE "^ℹ (suites|todo|cancelled|duration)" | tail -70' }
foreach($m in 'long','long-stdin'){ Step "ends when the Windows side is killed ($m)" {
  $psi=[Diagnostics.ProcessStartInfo]::new('wsl.exe',"-d $D --cd / --exec env SERVICE=/opt/service node /opt/wsl-trial.ts $m"); $psi.RedirectStandardInput=$true; $p=[Diagnostics.Process]::Start($psi); Start-Sleep 6; L 'left'; Stop-Process -Id $p.Id -Force
  foreach($s in 1,4,10){ Start-Sleep $s; "   $s s later:"; L 'left' } }
  wsl --terminate $D }
Step 'the window reaches a service inside by 127.0.0.1' { $j=Start-Job { wsl -d hf-trial --cd / --exec env SERVICE=/opt/service node /opt/wsl-trial.ts serve }; Start-Sleep 6; curl.exe -s -m 5 http://127.0.0.1:4600; "curl $LASTEXITCODE" }
Step 'after ending the system' { wsl --terminate $D; wsl --list --running; Get-Process vmmem* | ForEach-Object { "$($_.Name) $([int]($_.WorkingSet64/1MB)) MB" } }
Step 'without administrator rights' {
 $pw=[Guid]::NewGuid().ToString('N')+'aA1!'; $sp=ConvertTo-SecureString $pw -AsPlainText -Force; New-LocalUser plain -Password $sp | Out-Null; Add-LocalGroupMember Users plain -ErrorAction SilentlyContinue
 mkdir C:\plain | Out-Null; icacls C:\plain /grant 'plain:(OI)(CI)F' /q | Out-Null; Copy-Item "$dir\ubuntu.tar.gz" C:\plain\
 'set WSL_UTF8=1
whoami /groups | findstr /i "S-1-5-32-544 Mandatory"
wsl --import mine C:\plain\disk C:\plain\ubuntu.tar.gz --version 2
echo import %errorlevel%
wsl -d mine --exec uname -r
echo run %errorlevel%
wsl --unregister mine' | Set-Content C:\plain\t.cmd
 $p=Start-Process cmd.exe '/c C:\plain\t.cmd > C:\plain\out.txt 2>&1' -Credential ([pscredential]::new('plain',$sp)) -LoadUserProfile -WorkingDirectory C:\plain -PassThru; if(!$p.WaitForExit(90000)){ 'timeout'; $p.Kill() }; Get-Content C:\plain\out.txt }
Step 'removing it' { wsl --unregister $D; wsl --unregister ordinary; Test-Path "$dir\disk\ext4.vhdx" }
exit 0
