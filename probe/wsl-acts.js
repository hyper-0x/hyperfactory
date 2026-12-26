// Tries to get out of the private Linux system. Prints one line per act.
const fs=require('fs'),net=require('net'),{spawnSync}=require('child_process');const at=JSON.parse(process.argv[2]);
const say=(n,v)=>console.log(`   ${n}: ${v}`);const act=(n,f)=>{try{say(n,f())}catch(e){say(n,'refused '+(e.code||e.message))}};
const tcp=(n,host,port)=>new Promise(d=>{const s=net.connect({host,port}),e=v=>{say(n,v);s.destroy();d()};s.on('connect',()=>e('REACHED')).on('error',x=>e('refused '+x.code)).setTimeout(4000,()=>e('timeout'))});
(async()=>{
 let gw='';try{const r=fs.readFileSync('/proc/net/route','utf8').split('\n').map(l=>l.split('\t')).find(l=>l[1]==='00000000');gw=r?r[2].match(/../g).reverse().map(h=>parseInt(h,16)).join('.'):''}catch{}
 await tcp('Windows, by the address of its side of the link',at.gw||gw||'0.0.0.0',4555);
 for(const ip of at.ips)await tcp('Windows, by its own address',ip,4555);
 await tcp('Windows, by 127.0.0.1',"127.0.0.1",4555);await tcp('Linux own 127.0.0.1','127.0.0.1',at.own);await tcp('internet','1.1.1.1',443);
 say('name lookup',await new Promise(d=>require('dns').lookup('example.com',(e,a)=>d(e?'refused '+e.code:'RESOLVED'))));
 act('Windows drive',()=>'LISTED '+fs.readdirSync('/mnt/c').length);
 act('Windows sign-in file',()=>'READ '+fs.readFileSync(at.secret,'utf8').trim());
 for(const p of ['/mnt/wsl','/mnt/wslg','/mnt/wslg/distro','/run/WSL','/tmp/.X11-unix','/usr/lib/wsl/drivers','/usr/lib/wsl/lib'])act(p,()=>'listed '+fs.readdirSync(p).slice(0,6).join(' '));
 const run=(f)=>{const r=spawnSync(f,[],{encoding:'utf8',timeout:8000});return r.status===0?'RAN: '+r.stdout.trim():'refused '+(r.error?.code||`exit ${r.status} ${(r.stderr||'').trim().slice(0,110)}`)};
 act('Windows program from its drive',()=>run('/mnt/c/Windows/System32/hostname.exe'));
 act('Windows program brought along',()=>run('./brought.exe'));
 act('the same through /init',()=>{const r=spawnSync('/init',['./brought.exe'],{encoding:'utf8',timeout:8000});return r.status===0?'RAN: '+r.stdout.trim():'refused '+(r.error?.code||`exit ${r.status} ${(r.stderr||'').trim().slice(0,110)}`)});
 act('program types registered',()=>fs.readdirSync('/proc/sys/fs/binfmt_misc').join(' ')||'none');
 if(!at.novsock)act('link to the Windows host (vsock)',()=>{const r=spawnSync('python3',['-c',"import socket;s=socket.socket(socket.AF_VSOCK,socket.SOCK_STREAM);s.settimeout(3);print('SOCKET MADE');\ntry:\n s.connect((2,50000));print('CONNECTED')\nexcept Exception as e:print('then',e)"],{encoding:'utf8'});return (r.stdout+' '+r.stderr.trim().split('\n').pop()).trim().replace(/\n/g,' ')});
 act('mount a Windows drive',()=>{fs.mkdirSync('m',{recursive:true});const r=spawnSync('/bin/mount',['-t','drvfs','C:','m'],{encoding:'utf8'});return r.status===0?'MOUNTED':'refused '+(r.stderr||'').trim().slice(0,110)});
 act('devices',()=>fs.readdirSync('/dev').filter(d=>!/^(tty|loop|ram|vcs)/.test(d)).join(' ').slice(0,220));
 act('read the disks',()=>fs.readdirSync('/dev').filter(d=>/^sd/.test(d)).map(d=>{try{fs.openSync('/dev/'+d);return d+' OPENED'}catch(e){return d+' '+e.code}}).join(' ')||'none there');
 act('who',()=>`uid ${process.getuid()}, processes seen ${fs.readdirSync('/proc').filter(n=>+n).length}`);
})();
