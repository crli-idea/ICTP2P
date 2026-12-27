"""Build the Windows x64 portable archive using a verified local dependency directory."""
from pathlib import Path
from easytier_dist import bundle
import argparse, hashlib, os, shutil, struct, subprocess, tempfile, zipfile, zlib

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument('--deps',type=Path,default=root/'artifacts/desktop-deps')
parser.add_argument('--out',type=Path,default=root/'artifacts/ICTP2P-Windows-x64.zip')
parser.add_argument('--legacy',action='store_true',help='Build the older Headscale panel')
args = parser.parse_args()
client = root / 'client'
if not args.legacy:
    local=root/'artifacts/cargo/bin'
    if not shutil.which('cargo') and (local/'cargo.exe').exists():
        os.environ.update(CARGO_HOME=str(local.parent),RUSTUP_HOME=str(root/'artifacts/rustup'),PATH=str(local)+os.pathsep+os.environ['PATH'])
    # The portable ZIP also runs on clean Windows images without the VC++ runtime.
    rust_env = os.environ.copy()
    rust_env['RUSTFLAGS'] = (rust_env.get('RUSTFLAGS', '') + ' -C target-feature=+crt-static').strip()
    subprocess.run(['cargo','build','--release','--locked','--target','x86_64-pc-windows-msvc'],
                   cwd=client,env=rust_env,check=True)
    subprocess.run(['cargo','build','--release','--locked','--target','x86_64-pc-windows-msvc'],
                   cwd=client/'transport',env=rust_env,check=True)
    subprocess.run(['npm.cmd','ci','--ignore-scripts','--no-audit','--no-fund'],cwd=client/'web',check=True)
    subprocess.run(['npm.cmd','run','build'],cwd=client/'web',check=True)
deps, output = args.deps.resolve(), args.out.resolve()
output.parent.mkdir(exist_ok=True,parents=True)
def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest().upper()

def logo():
    def section(code,data):
        return struct.pack('>I',len(data))+code+data+struct.pack('>I',zlib.crc32(code+data))
    icons=[]
    for size in (16,32,48,64,128,256):
        rows=bytearray()
        for y in range(size):
            rows.append(0)
            for x in range(size):
                u,v=(x+.5)/size,(y+.5)/size
                inside=max(abs(u-.5)-.24,0)**2+max(abs(v-.5)-.24,0)**2<.22**2
                color=['79dfcb','08776a','08776a','40baa4'][int(u>=.5)+2*int(v>=.5)]
                rows.extend(bytes.fromhex(color+('ff' if inside else '00')))
        png=b'\x89PNG\r\n\x1a\n'+section(b'IHDR',struct.pack('>2I5B',size,size,8,6,0,0,0))+section(b'IDAT',zlib.compress(rows,9))+section(b'IEND',b'')
        icons.append((size,png))
    index=struct.pack('<3H',0,1,len(icons))
    data=b''
    for dim,blob in icons:
        index+=struct.pack('<4B2H2I',dim%256,dim%256,0,0,1,32,len(blob),6+16*len(icons)+len(data))
        data+=blob
    return index+data

hashes={
    'node.exe':'BA4E6D110E8C1592A1ECD390F6B05F3DA124B13871A5BE62B341A07A853C6C32',
    'tailscale.exe':'FC78417D49BD955197727E1FC9C39EC314982F6320849511D377E3FE8F3CC6CE',
    'tailscaled.exe':'F3FD064EA705F36B073A54DEE231F1AC16F265E3B01BAAA9552BC17DC75F1BC5',
    'wintun.dll':'E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE',
    'ictp-ssh.exe':'66CB3879524B71D1AC18F8B59B8F5725621C2C09875778B530BED149DD0B0244'
}
with tempfile.TemporaryDirectory(prefix='ictp-win-') as tmp:
    stage=Path(tmp)/'ICTP2P'
    app=stage/'app'
    for folder in ['bin','licenses','src','web','panel']:
        (app/folder).mkdir(parents=True)
    if args.legacy:
        subprocess.run(['docker','run','--rm','-v',f'{root}:/app:ro','-v',f'{app}:/dist',
                        '-v','ictp-go-build:/root/.cache/go-build','-v','ictp-go-mod:/go/pkg/mod',
                        '-e','GOOS=windows','-e','GOARCH=amd64','golang:1.27.3-alpine',
                        'sh','/app/desktop/tunnel/build.sh'],check=True)
    for name,h in hashes.items():
        if not args.legacy and name!='node.exe':continue
        if digest(deps/name)!=h:
            raise ValueError('Unexpected binary: '+name)
        shutil.copy2(deps/name,app/'bin'/name)
    for name in (['Go','x-crypto','x-sys','Node','Tailscale','Wintun'] if args.legacy else ['Node']):
        shutil.copy2(deps/f'LICENSE-{name}.txt',app/'licenses')
    bundle('windows-x86_64',app)
    for name in ['runtime','common','coordinator','peer','origin','sink','planner','tunnel','easytier','adaptive','quic-adapter']:
        shutil.copy2(root/'src'/(name+'.js'),app/'src')
    for item in ['index.html','app.js','style.css']:
        shutil.copy2(root/'web'/item,app/'web')
    if args.legacy:
        shutil.copytree(root/'desktop/panel',app/'panel',dirs_exist_ok=True)
        shutil.copy2(root/'desktop/server.mjs',app)
    else:
        shutil.copytree(client/'web/dist',app/'panel',dirs_exist_ok=True)
        shutil.copy2(client/'target/x86_64-pc-windows-msvc/release/ictp-client.exe',app/'bin')
        shutil.copy2(client/'transport/target/x86_64-pc-windows-msvc/release/ictp-quic.exe',app/'bin')
        shutil.copy2(client/'bridge.mjs',app)
        shutil.copy2(client/'registry.mjs',app)
        for name in ['terminal.mjs','rdp.mjs']:
            shutil.copy2(client/name,app)
        modules=client/'web/node_modules'
        for lib in ['jose','ws','asn1js','@peculiar/utils']:
            shutil.copytree(modules/lib, app/'node_modules'/lib)
        pty=app/'node_modules/node-pty'
        for sub in ['lib','prebuilds/win32-x64']:
            shutil.copytree(modules/'node-pty'/sub,pty/sub,ignore=shutil.ignore_patterns('*.pdb','*.test.js','*.map'))
        for name in ['package.json','LICENSE']:
            shutil.copy2(modules/'node-pty'/name,pty)
        shutil.copy2(root/'desktop/licenses/IronRDP-MIT.txt',app/'licenses')
        for lib in ['qrcode.vue','jsqr','@xterm/addon-fit','@xterm/xterm']:
            license_file=next((client/'web/node_modules'/lib).glob('LICENSE*'))
            shutil.copy2(license_file, app/'licenses'/f'LICENSE-{lib.replace("/", "-")}.txt')
    (app/'package.json').write_text('{"type":"module","private":true}\n',encoding='utf8')
    (stage/'使用说明.txt').write_text(((root/'desktop' if args.legacy else client)/'使用说明.txt').read_text(encoding='utf8'),encoding='utf-8-sig')
    ico=Path(tmp)/'app.ico'
    ico.write_bytes(logo())
    csc=Path(os.environ['SystemRoot'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    if not args.legacy:
        subprocess.run([csc,'/nologo','/target:exe','/platform:x64','/optimize+','/codepage:65001',
                        '/reference:System.IO.Compression.dll','/out:'+str(app/'bin/ictp-update.exe'),
                        root/'desktop/Updater.cs'],check=True)
    subprocess.run([csc,'/define:LEGACY' if args.legacy else '/define:PLUGIN_HOST','/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',
                    '/reference:System.ServiceProcess.dll','/win32icon:'+str(ico),'/out:'+str(stage/'ICTP2P.exe'),root/'desktop/Launcher.cs'],check=True)
    with zipfile.ZipFile(output,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=5) as z:
        for p in sorted(stage.rglob('*')):
            if p.is_file():z.write(p,p.relative_to(stage.parent))
print(output,output.stat().st_size,digest(output))
