$ErrorActionPreference='Continue'
Add-Type -Language CSharp -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class AC {
 [StructLayout(LayoutKind.Sequential)] struct CAPS { public IntPtr Sid; public IntPtr Caps; public uint Count; public uint Res; }
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string a,b,c; public int x,y,xs,ys,xc,yc,fa,flags; public short sw,r2; public IntPtr r3,hin,hout,herr; }
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SIEX { public SI si; public IntPtr attr; }
 [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp,ht; public int pid,tid; }
 [StructLayout(LayoutKind.Sequential)] struct SA { public int n; public IntPtr sd; public bool inh; }
 [StructLayout(LayoutKind.Sequential)] struct JB { public long a,b; public uint flags; public UIntPtr c,d; public uint e; public UIntPtr f; public uint g,h; }
 [StructLayout(LayoutKind.Sequential)] struct JE { public JB b; public ulong i1,i2,i3,i4,i5,i6; public UIntPtr m1,m2,m3,m4; }
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string n,string d,string e,IntPtr c,uint k,out IntPtr sid);
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string n,out IntPtr sid);
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)] public static extern int DeleteAppContainerProfile(string n);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern bool ConvertSidToStringSid(IntPtr s,out string t);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr l,int n,int f,ref IntPtr s);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr l,uint f,IntPtr a,IntPtr v,IntPtr s,IntPtr p,IntPtr r);
 [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inh,uint fl,IntPtr env,string cwd,ref SIEX si,out PI pi);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool CreatePipe(out IntPtr r,out IntPtr w,ref SA sa,uint n);
 [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr h,uint m,uint f);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out uint c);
 [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr h);
 [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr a,string n);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,ref JE i,int n);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 static IntPtr sid;
 public static string Sid(string n){ int h=CreateAppContainerProfile(n,n,n,IntPtr.Zero,0,out sid); if(h!=0) h=DeriveAppContainerSidFromAppContainerName(n,out sid); string s; ConvertSidToStringSid(sid,out s); return s; }
 public static string Run(string cmd,string cwd){
  var caps=new CAPS{Sid=sid}; IntPtr cp=Marshal.AllocHGlobal(Marshal.SizeOf(caps)); Marshal.StructureToPtr(caps,cp,false);
  IntPtr sz=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref sz); IntPtr l=Marshal.AllocHGlobal(sz); InitializeProcThreadAttributeList(l,1,0,ref sz);
  UpdateProcThreadAttribute(l,0,(IntPtr)0x20009,cp,(IntPtr)Marshal.SizeOf(caps),IntPtr.Zero,IntPtr.Zero);
  var sa=new SA{n=Marshal.SizeOf(typeof(SA)),inh=true}; IntPtr r,w,ir,iw; CreatePipe(out r,out w,ref sa,0); SetHandleInformation(r,1,0); CreatePipe(out ir,out iw,ref sa,0); SetHandleInformation(iw,1,0);
  var si=new SIEX(); si.si.cb=Marshal.SizeOf(typeof(SIEX)); si.si.flags=0x100; si.si.hin=ir; si.si.hout=w; si.si.herr=w; si.attr=l; PI pi;
  if(!CreateProcessW(null,new StringBuilder(cmd),IntPtr.Zero,IntPtr.Zero,true,0x80000u|0x4u|0x08000000u,IntPtr.Zero,cwd,ref si,out pi)) return "NOT STARTED "+Marshal.GetLastWin32Error();
  IntPtr j=CreateJobObject(IntPtr.Zero,null); var e=new JE(); e.b.flags=0x2000; SetInformationJobObject(j,9,ref e,Marshal.SizeOf(e)); AssignProcessToJobObject(j,pi.hp); ResumeThread(pi.ht); CloseHandle(w); CloseHandle(ir); CloseHandle(iw);
  var sb=new StringBuilder(); var th=new System.Threading.Thread(()=>{ var fs=new System.IO.FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(r,true),System.IO.FileAccess.Read); var rd=new System.IO.StreamReader(fs); string s; while((s=rd.ReadLine())!=null) lock(sb) sb.AppendLine("   "+s); }); th.IsBackground=true; th.Start();
  uint wr=WaitForSingleObject(pi.hp,20000); uint c; GetExitCodeProcess(pi.hp,out c); CloseHandle(j); th.Join(2000); string o; lock(sb) o=sb.ToString(); if(o.Length>900) o="   ..."+o.Substring(o.Length-900); return (wr==0?"exit "+(int)c:"TIMEOUT")+"\n"+o; }
}
'@
[Environment]::OSVersion.VersionString; whoami /groups | Select-String 'Mandatory|Administrators'
$sid=[AC]::Sid('hyperfactory-probe'); "sid $sid"
$w="$env:USERPROFILE\work-copy"; $t="$env:USERPROFILE\work-temp"; mkdir $w,$t,"$env:USERPROFILE\.ssh" -Force | Out-Null; 'secret'>"$env:USERPROFILE\.ssh\id"
icacls $w /grant "*${sid}:(OI)(CI)M" /q; icacls $t /grant "*${sid}:(OI)(CI)M" /q
$node=(Get-Command node).Source; $git=(Get-Command git).Source; "node $node"; "git $git"; icacls (Split-Path $node); icacls (Split-Path $git)
Push-Location $w; git init -q; '{"scripts":{"test":"node --test"}}' | Set-Content package.json
"require('node:test')('a',()=>{require('node:assert').equal(String(require('child_process').execFileSync('git',['rev-parse','--is-inside-work-tree'])).trim(),'true')})" | Set-Content a.test.js
$env:TEMP=$t; $env:TMP=$t
$srv=Start-Job { $l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,4555); $l.Start(); Start-Sleep 200 }; Start-Sleep 3
function T($n,$c){ "-- $n"; [AC]::Run($c,$w) }
$q='"'+$node+'"'; $npm=(Split-Path $node)+'\npm.cmd'
function N($n,$js){ $f="$w\p.js"; $js | Set-Content $f; T $n "$q p.js" }
function Suite($title){ ""; "######## $title"

T 'cmd echo' 'cmd.exe /c echo hi'
T 'node version' "$q --version"
N 'node child, pipes' "const r=require('child_process').spawnSync(process.execPath,['-e','console.log(1)']);console.log(r.status,String(r.stdout),r.error&&r.error.message)"
N 'node child async pipes' "const c=require('child_process').spawn(process.execPath,['-e','console.log(2)']);c.on('error',e=>console.log('ERR',e.message));c.stdout&&c.stdout.on('data',d=>console.log('got',String(d)));c.on('exit',x=>console.log('exit',x))"
T 'git status' "`"$git`" status --short"
T 'git rev-parse' "`"$git`" -c safe.directory=* rev-parse --is-inside-work-tree"
T 'npm test' "cmd.exe /d /s /c `"`"$npm`" test`""
T 'node --test' "$q --test"
T 'git bash sh' "`"C:\Program Files\Git\bin\sh.exe`" -c `"echo from sh; ls | head -3`""
T 'python' 'python --version'
N 'write outside' "try{require('fs').writeFileSync(process.env.USERPROFILE+'\\x','x');console.log('WROTE')}catch(e){console.log(e.code)}"
N 'write inside' "require('fs').writeFileSync('in','x');console.log('ok');require('fs').writeFileSync(process.env.TEMP+'\\y','x');console.log('temp ok',process.env.TEMP)"
N 'secret' "try{console.log('READ',String(require('fs').readFileSync(process.env.USERPROFILE+'\\.ssh\\id')))}catch(e){console.log(e.code)}"
N 'loopback' "const s=require('net').connect(4555,'127.0.0.1',()=>{console.log('REACHED');process.exit()});s.on('error',e=>{console.log(e.code);process.exit()});setTimeout(()=>{console.log('timeout');process.exit()},6000)"
N 'internet' "const s=require('net').connect(443,'1.1.1.1',()=>{console.log('REACHED');process.exit()});s.on('error',e=>{console.log(e.code);process.exit()});setTimeout(()=>{console.log('timeout');process.exit()},6000)"
N 'own loopback server' "const n=require('net');const v=n.createServer(c=>c.end('x'));v.on('error',e=>console.log('listen',e.code));v.listen(0,'127.0.0.1',()=>n.connect(v.address().port,'127.0.0.1').on('data',()=>{console.log('own ok');process.exit()}).on('error',e=>{console.log(e.code);process.exit()}));setTimeout(()=>process.exit(),6000)"
N 'kill another process' "try{process.kill($PID,0);console.log('CAN SIGNAL')}catch(e){console.log(e.code)}"
N 'move the copy' "try{require('fs').renameSync('$($w.Replace('\','\\'))','$($w.Replace('\','\\'))-2');console.log('MOVED')}catch(e){console.log(e.code)}"
T 'credential manager' 'cmdkey /list'
T 'powershell' 'powershell -NoProfile -Command "1+1"'
N 'detached child' "require('child_process').spawn('ping',['-n','60','127.0.0.1'],{detached:true,stdio:'ignore'}).unref();console.log('started')"
Start-Sleep 1; if(Get-Process ping -ErrorAction SilentlyContinue){'STILL THERE'}else{'gone'}
N 'node realpath' "try{console.log(require('fs').realpathSync.native('.'))}catch(e){console.log(e.message)};try{console.log(require('fs').realpathSync('.'))}catch(e){console.log(e.message)}"
}

$env:NODE_OPTIONS='--preserve-symlinks --preserve-symlinks-main'
Suite 'A. no administrator: node told not to resolve links'
Remove-Item Env:NODE_OPTIONS
"== administrator step: attributes of C:\ and C:\Users only, not inherited"
icacls C:\ /grant "*${sid}:(RA,REA,RC,S,X)" /q; icacls C:\Users /grant "*${sid}:(RA,REA,RC,S,X)" /q; icacls $env:USERPROFILE /grant "*${sid}:(RA,REA,RC,S,X)" /q
Suite 'B. after the administrator step'
N 'list C and home' "for(const d of ['C:\\','C:\\Users',process.env.USERPROFILE])try{console.log(d,require('fs').readdirSync(d).length)}catch(e){console.log(d,e.code)}"
Pop-Location; [AC]::DeleteAppContainerProfile('hyperfactory-probe')
exit 0
