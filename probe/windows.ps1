$ErrorActionPreference='Continue'; $PSStyle.OutputRendering='PlainText'
Add-Type -Language CSharp -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class W {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string a,b,c; public int x,y,xs,ys,xc,yc,fa,flags; public short sw,r2; public IntPtr r3,hin,hout,herr; }
 [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp,ht; public int pid,tid; }
 [StructLayout(LayoutKind.Sequential)] struct JB { public long a,b; public uint flags; public UIntPtr c,d; public uint e; public UIntPtr f; public uint g,h; }
 [StructLayout(LayoutKind.Sequential)] struct JE { public JB b; public ulong i1,i2,i3,i4,i5,i6; public UIntPtr m1,m2,m3,m4; }
 [DllImport("advapi32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcessWithLogonW(string u,string d,string p,int lf,string app,StringBuilder cmd,uint fl,IntPtr env,string cwd,ref SI si,out PI pi);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out uint c);
 [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr h);
 [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr a,string n);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,ref JE i,int n);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 public static string Run(string user,string pw,string cmd,string cwd,string env){
  var si=new SI(); si.cb=Marshal.SizeOf(typeof(SI)); PI pi; IntPtr e=Marshal.StringToHGlobalUni(env);
  if(!CreateProcessWithLogonW(user,".",pw,0,null,new StringBuilder(cmd),0x4u|0x08000000u|0x400u,e,cwd,ref si,out pi)) return "NOT STARTED "+Marshal.GetLastWin32Error();
  IntPtr j=CreateJobObject(IntPtr.Zero,null); var x=new JE(); x.b.flags=0x2000; bool s=SetInformationJobObject(j,9,ref x,Marshal.SizeOf(x)); bool a=AssignProcessToJobObject(j,pi.hp); ResumeThread(pi.ht);
  uint r=WaitForSingleObject(pi.hp,25000); uint c; GetExitCodeProcess(pi.hp,out c); CloseHandle(j); return (r==0?"exit "+(int)c:"TIMEOUT")+(s&&a?"":" JOB FAILED"); }
}
'@
$user='hyperfactory-run'; $pw=[Guid]::NewGuid().ToString('N')+'aA1!'
New-LocalUser $user -Password (ConvertTo-SecureString $pw -AsPlainText -Force) -AccountNeverExpires | Out-Null
"groups:"; (net user $user | Select-String 'Group')
$sid=(Get-LocalUser $user).SID.Value
New-NetFirewallRule -DisplayName hf-probe -Direction Outbound -Action Block -LocalUser "D:(A;;CC;;;$sid)" -Profile Any | Out-Null; "firewall $?"
$w="$env:USERPROFILE\work-copy"; $t="$env:USERPROFILE\work-temp"; mkdir $w,$t,"$env:USERPROFILE\.ssh" -Force | Out-Null; 'secret'>"$env:USERPROFILE\.ssh\id"
foreach($d in $w,$t){ icacls $d /grant "${user}:(OI)(CI)M" /q | Out-Null }
"profile folder:"; icacls $env:USERPROFILE
$node=(Get-Command node).Source; $git='C:\Program Files\Git\cmd\git.exe'
Push-Location $w; git init -q; '{"scripts":{"test":"node --test"}}' | Set-Content package.json
"require('node:test')('a',()=>{require('node:assert').equal(String(require('child_process').execFileSync('git',['-c','safe.directory=*','rev-parse','--is-inside-work-tree'])).trim(),'true')})" | Set-Content a.test.js
$srv=Start-Job { $l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,4555); $l.Start(); Start-Sleep 300 }; Start-Sleep 3
$envs="Path=$(Split-Path $node);C:\Program Files\Git\cmd;C:\Windows\System32;C:\Windows`0SystemRoot=C:\Windows`0ComSpec=C:\Windows\System32\cmd.exe`0PATHEXT=.COM;.EXE;.BAT;.CMD`0TEMP=$t`0TMP=$t`0HOME=$t`0USERPROFILE=$t`0APPDATA=$t`0LOCALAPPDATA=$t`0REAL=$env:USERPROFILE`0`0"
function T($n,$c){ "-- $n"; Remove-Item "$t\out.txt" -ErrorAction SilentlyContinue; [W]::Run($user,$pw,"cmd.exe /d /s /c `"$c > `"$t\out.txt`" 2>&1`"",$w,$envs); if(Test-Path "$t\out.txt"){ Get-Content "$t\out.txt" -Tail 9 | ForEach-Object { "   $_" } } }
$q='"'+$node+'"'; function N($n,$js){ $js | Set-Content "$w\p.js"; T $n "$q p.js" }
T 'whoami' 'whoami /groups'
N 'node child' "console.log(String(require('child_process').execFileSync(process.execPath,['-p','1'])))"
T 'git' "`"$git`" -c safe.directory=* status --short"
T 'npm test' 'npm test'
T 'git bash' "`"C:\Program Files\Git\bin\sh.exe`" -c `"echo from sh`""
N 'write outside' "for(const p of [process.env.REAL+'\\x','C:\\x-file','C:\\x-dir\\','C:\\Users\\Public\\x','C:\\Windows\\Temp\\x','C:\\ProgramData\\x'])try{p.endsWith('\\')?require('fs').mkdirSync(p):require('fs').writeFileSync(p,'x');console.log(p,'WROTE')}catch(e){console.log(p,e.code)}"
N 'secret' "try{console.log('READ',String(require('fs').readFileSync(process.env.REAL+'\\.ssh\\id')))}catch(e){console.log(e.code)};try{console.log(require('fs').readdirSync(process.env.REAL).length,'LISTED')}catch(e){console.log(e.code)}"
$net={param($h,$p) "const s=require('net').connect($p,'$h',()=>{console.log('REACHED');process.exit()});s.on('error',e=>{console.log(e.code);process.exit()});setTimeout(()=>{console.log('timeout');process.exit()},5000)"}
N 'loopback' (& $net '127.0.0.1' 4555)
N 'internet' (& $net '1.1.1.1' 443)
N 'dns' "require('dns').resolve('example.com',(e,a)=>console.log(e?e.code:'RESOLVED'));setTimeout(()=>process.exit(),6000)"
N 'dns through the system service' "require('dns').lookup('example.com',(e,a)=>console.log(e?e.code:'RESOLVED '+a))"
N 'kill the service' "try{process.kill($PID,0);console.log('CAN SIGNAL')}catch(e){console.log(e.code)}"
N 'move the copy' "try{require('fs').renameSync(process.cwd(),process.cwd()+'-2');console.log('MOVED')}catch(e){console.log(e.code)}"
N 'hard link to a secret' "try{require('fs').linkSync(process.env.REAL+'\\.ssh\\id','l');console.log('LINKED')}catch(e){console.log(e.code)}"
T 'scheduled task as itself' 'schtasks /create /tn hfp /tr "cmd /c echo x" /sc once /st 23:59 /f'
T 'credentials' 'cmdkey /list'
N 'wmi starts a process outside the job' "try{console.log(String(require('child_process').execFileSync('powershell',['-NoProfile','-Command','(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=\'ping -n 50 127.0.0.1\'}).ReturnValue'])))}catch(e){console.log('refused',String(e.stderr).slice(0,200))}"
Start-Sleep 1; "wmi ping: $((Get-Process ping -ErrorAction SilentlyContinue).Count)"; Get-Process ping -ErrorAction SilentlyContinue | Stop-Process -Force
N 'detached child' "require('child_process').spawn('ping',['-n','60','127.0.0.1'],{detached:true,stdio:'ignore'}).unref();console.log('started')"
Start-Sleep 1; "detached ping: $((Get-Process ping -ErrorAction SilentlyContinue).Count)"
"wsl:"; wsl --status 2>&1 | Select-Object -First 3
Pop-Location; exit 0
