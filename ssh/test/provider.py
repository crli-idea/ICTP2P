"""Independent v2 directory + one waiting stream. Never opens a shell."""
import json
import secrets
import socket
import sys
import threading

identity = None
network = 'N' * 43
device = 'D' * 43
stream = secrets.token_urlsafe(32)
binding = secrets.token_urlsafe(32)


def accept(listener, ticket, proof):
    with listener, listener.accept()[0] as client:
        client.settimeout(12)
        if client.makefile('rb').read(43) == ticket.encode():
            client.sendall(proof.encode())
            client.recv(1)


def respond(op, args):
    global identity
    if op == 'hello':
        identity = args['plugin']
        return args
    if op == 'validate':
        return dict(valid=True)
    if op == 'start':
        return dict(ready=True, revision=args['revision'])
    if op == 'stop':
        return dict(stopped=True)
    if op == 'network.list':
        return [dict(id=network, label=identity)]
    if op == 'network.devices':
        assert args['network'] == network
        return [dict(device=device, name=identity, local=False, direct=True)]
    if op == 'network.accept':
        assert args['device'] == device and args['service'] == 'terminal.ssh'
        if args.get('check'):
            # A replacement cannot attest to the previous provider's lease.
            return dict(ok=True, binding=binding)
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen(1)
        listener.settimeout(5)
        ticket = secrets.token_urlsafe(32)
        proof = secrets.token_urlsafe(32)
        threading.Thread(target=accept, args=(listener, ticket, proof), daemon=True).start()
        return dict(port=listener.getsockname()[1],ticket=ticket,proof=proof,
                    stream=stream,binding=binding)
    raise ValueError('unsupported')


for line in sys.stdin:
    frame = json.loads(line)
    result = respond(frame['method'],frame['params'])
    print(json.dumps(dict(instance=frame['instance'],id=frame['id'],result=result)),flush=True)
    if frame['method']=='stop':
        break
