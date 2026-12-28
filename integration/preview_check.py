"""Exercise first-use choices and disabled plugins with the packaged manager."""
from contextlib import redirect_stdout
from io import StringIO
import json
import subprocess as sp
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch
from preview import preview

repo = Path(__file__).resolve().parents[1]
lab = repo/'target/test'
lab.mkdir(parents=True,exist_ok=True)


def test(root):
    exe=root/Path(sys.argv[1]).name
    def request(op, plugin, **args):
        data=json.dumps(dict(plugin=plugin,op=op,**args))
        return json.loads(sp.check_output([exe,'request',data],timeout=8))

    def run(*answers):
        output=StringIO()
        with patch('builtins.input',side_effect=answers),redirect_stdout(output):
            preview(root,open_pages=False)
        return output.getvalue()

    request('stage','network',revision=0,patch={
        'registry':'http://127.0.0.1:1/ictp','seed':'udp://127.0.0.1:1','stun':False})
    cfg=root/'config.yml'
    before=cfg.read_bytes()
    assert 'ready' not in run('n')
    assert before==cfg.read_bytes()
    assert not (root/'data').exists()
    output=run('y')
    assert 'network ready' in output and 'ssh ready' in output,output
    assert request('config','ssh')['node']['grants']['network.connect']['version']==2
    for name,remaining in [('ssh','network'),('network','ssh')]:
        rev=request('status',name)['revision']
        request('disable',name,revision=rev)
        before=cfg.read_bytes()
        output=run()
        assert name+' ready' not in output and remaining+' ready' in output,output
        assert cfg.read_bytes()==before
        assert not request('status',name)['enabled']
        request('enable',name,revision=rev+1)
    print('PASS A13: cancel, approve, repeat after disabling each plugin, unchanged user settings')


with tempfile.TemporaryDirectory(dir=lab) as directory:
    sp.run([sys.executable,repo/'bundle.py',sys.argv[1],directory,'--plugins','network','ssh',
            '--network-engine',sys.argv[2],'--accept-defaults'],check=True,stdout=sp.DEVNULL)
    test(Path(directory))
