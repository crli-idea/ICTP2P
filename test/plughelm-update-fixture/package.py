"""Build in a scratch directory. No NetDesk client files or services required."""
import hashlib, json, re, shutil, subprocess, sys, tempfile, zipfile
from pathlib import Path
import yaml

source = Path(__file__).resolve().parent
raw = (source / 'plugin.yml').read_bytes()
spec = yaml.safe_load(raw)
version = spec['version']
if not re.fullmatch(r'\d+\.\d+\.\d+', version) or sys.argv[1:] != ['plughelm-v'+version]:
    raise SystemExit('Tag does not match plugin version')
with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    shutil.copyfile(source/'fixture.c', work/'fixture.c')
    (work/'version.h').write_text(f'#define VERSION "{version}"\n', encoding='ascii')
    entry = spec['entry']
    cmd = ['cl','/nologo','/LD','/O2','/MT','fixture.c','/Fe:'+entry] if shutil.which('cl') else ['gcc','-shared','-O2','fixture.c','-o',entry]
    subprocess.run(cmd, cwd=work, check=True)
    files = {'plugin.yml':raw, entry:(work/entry).read_bytes()}
info = {k:spec[k] for k in ('id','version','platform','abi')}
info['files'] = {k:hashlib.sha256(v).hexdigest() for k,v in files.items()}
index = json.dumps(info, sort_keys=True, separators=(',',':'))
with zipfile.ZipFile(spec['id']+'.zip','x',zipfile.ZIP_DEFLATED) as z:
    for name, data in files.items():
        z.writestr('app/'+name, data)
    z.writestr('release.json',index)
Path('index.json').write_text(json.dumps({spec['id']:{'manifest':index}}), encoding='utf8')
