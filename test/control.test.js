import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startControl, validateMembers } from '../src/control.js';

test('only control-assigned group members receive one another’s WireGuard keys and endpoints', async t => {
  const members = {
    home:{token:'lab-test-home-credential',ip:'10.203.0.1',group:'personal'},
    phone:{token:'lab-test-phone-credential',ip:'10.203.0.2',group:'personal'},
    guest:{token:'lab-test-guest-credential',ip:'10.203.0.3',group:'other'},
  };
  assert.throws(() => validateMembers({...members,guest:{...members.guest,group:undefined}}),/every device/);
  const dataDir = await mkdtemp(join(tmpdir(),'ictp-groups-'));
  const control = await startControl({members, dataDir, port:0});
  t.after(async () => { await control.close(); await rm(dataDir,{recursive:true,force:true}); });
  const keys = Object.fromEntries(Object.keys(members).map(id => [id,randomBytes(32).toString('base64')]));
  async function joinGroup(id) {
    const response = await fetch(`http://127.0.0.1:${control.port}/api/join`,{
      method:'POST',headers:{authorization:`Bearer ${members[id].token}`,'content-type':'application/json'},
      body:JSON.stringify({id,publicKey:keys[id],endpoint:`${id}:51820`,group:'personal'}),
    });
    assert.equal(response.status,200);
    return (await response.json()).peers.map(peer=>peer.id);
  }
  assert.deepEqual(await joinGroup('home'),[]);
  assert.deepEqual(await joinGroup('guest'),[]);
  assert.deepEqual(await joinGroup('phone'),['home']);
  assert.deepEqual(await joinGroup('home'),['phone']);
  assert.deepEqual(await joinGroup('guest'),[]);
});

test('control authenticates each device and pins its WireGuard key across restarts', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ictp2p-control-'));
  const members = {
    home:{token:'home-test-credential-001',ip:'10.203.0.1'},
    peer:{token:'peer-test-credential-001',ip:'10.203.0.2'},
  };
  const keyA = randomBytes(32).toString('base64');
  const keyB = randomBytes(32).toString('base64');
  let control;
  const joinDevice = async (id, token, publicKey, endpoint = 'peer.example:51820') => {
    const response = await fetch(`http://127.0.0.1:${control.port}/api/join`, {
      method:'POST',
      headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
      body:JSON.stringify({id,publicKey,endpoint}),
    });
    return {status:response.status,body:await response.json()};
  };
  try {
    control = await startControl({members,dataDir,port:0});
    assert.equal((await joinDevice('home', members.peer.token, keyA)).status, 401);
    const home = await joinDevice('home', members.home.token, keyA, 'home.example:51820');
    assert.equal(home.status, 200);
    assert.equal(home.body.ip, '10.203.0.1');
    assert.equal((await joinDevice('home', members.home.token, keyB)).status, 409);
    assert.equal((await joinDevice('peer', members.peer.token, keyA)).status, 409);
    const peer = await joinDevice('peer', members.peer.token, keyB);
    assert.deepEqual(peer.body.peers.map(item => [item.id,item.ip,item.publicKey,item.endpoint]),
      [['home','10.203.0.1',keyA,'home.example:51820']]);
    await control.close();
    control = await startControl({members,dataDir,port:0});
    assert.equal((await joinDevice('home', members.home.token, keyB)).status, 409);
    assert.equal((await joinDevice('home', members.home.token, keyA)).status, 200);
  } finally {
    await control?.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});

test('control shares observed WireGuard endpoints only after registration', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ictp2p-discovery-'));
  const members = {
    home:{token:'home-test-credential-001',ip:'10.203.0.1'},
    peer:{token:'peer-test-credential-001',ip:'10.203.0.2'},
  };
  const keys = Object.fromEntries(Object.keys(members).map(id => [id,randomBytes(32).toString('base64')]));
  const observed = new Map();
  const joined = [];
  const control = await startControl({members,dataDir,port:0,
    tunnel:{publicKey:randomBytes(32).toString('base64'),ip:'10.203.0.254',endpoint:'control.example:51820'},
    onJoin:device => joined.push(device),
    resolveEndpoint:device => observed.get(device.publicKey),
  });
  const register = async id => {
    const response = await fetch(`http://127.0.0.1:${control.port}/api/join`,{
      method:'POST',headers:{authorization:`Bearer ${members[id].token}`,'content-type':'application/json'},
      body:JSON.stringify({id,publicKey:keys[id]}),
    });
    assert.equal(response.status,200);
    return response.json();
  };
  try {
    assert.deepEqual((await register('home')).peers,[]);
    assert.deepEqual((await register('peer')).peers,[]);
    observed.set(keys.home,'198.18.0.101:51820');
    const result = await register('peer');
    assert.equal(result.tunnel.endpoint,'control.example:51820');
    assert.deepEqual(result.peers.map(peer => [peer.id,peer.endpoint]),[['home','198.18.0.101:51820']]);
    assert.deepEqual(joined.map(device => device.id),['home','peer','peer']);
  } finally {
    await control.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});
