import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const shell=(...args)=>execFileSync('docker',[
  'compose','-f','compose.android-lab.yaml','exec','-T','android',
  'adb','-s','emulator-5554','shell',...args
],{cwd:root,windowsHide:true,encoding:'utf8',timeout:30000}).trim();

assert.equal(shell('getprop','sys.boot_completed'),'1','Wait for Android to finish booting');
const release=shell('getprop','ro.build.version.release');
const sdk=shell('getprop','ro.build.version.sdk');
const cpu=shell('getprop','ro.product.cpu.abi');
assert.equal(sdk,'30');
assert.equal(cpu,'x86_64');
assert.match(shell('pm','path','com.android.settings'),/^package:.*\.apk/m);
assert.match(shell('ip','-4','route','show','table','all'),/^default (?:via \S+ )?dev (?!dummy|lo)\S+/m);
// The emulator maps 10.0.2.2 to the Linux container's loopback interface.
// Exercise the actual guest network without requiring the public internet.
const reply=shell("printf 'GET / HTTP/1.0\\r\\nHost: 127.0.0.1:18007\\r\\n\\r\\n' | toybox nc -w 8 -W 8 10.0.2.2 18007");
assert.match(reply,/^HTTP\/1\.[01] 200 /);
assert.match(reply,/ICTP2P/);
assert.equal(shell('test','-c','/dev/tun','&&','echo','present'),'present');
const screen=await fetch('http://127.0.0.1:18007/screen',{signal:AbortSignal.timeout(25000)});
assert.equal(screen.status,200);
const image=Buffer.from(await screen.arrayBuffer());
assert.equal(image.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
const width=image.readUInt32BE(16),height=image.readUInt32BE(20);
assert.ok(width>0&&height>0);
const dir=new URL('../../artifacts/vm/',import.meta.url);
mkdirSync(dir,{recursive:true});
writeFileSync(new URL('android-screen.png',dir),image);
console.log(`Android ${release} / API ${sdk} / ${cpu} passed: boot, ADB, package manager, default route, HTTP to Linux, TUN device and ${width}x${height} screen`);
console.log('ICTP2P VPN and download integration require an Android app and are not tested here.');
