import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const data = Buffer.alloc(32 * 1024 * 1024);
for (let index = 0; index < data.length; index++) data[index] = index % 251;
const sha256 = createHash('sha256').update(data).digest('hex');

createServer((request, response) => {
  if (request.url === '/manifest') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({size:data.length,sha256}));
    return;
  }
  if (request.url !== '/sample.bin') {
    response.writeHead(404);
    response.end();
    return;
  }
  const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || '');
  if (!match) {
    response.writeHead(200, {'content-length':data.length});
    response.end(data);
    return;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > end || end >= data.length) {
    response.writeHead(416);
    response.end();
    return;
  }
  response.writeHead(206, {
    'content-range':`bytes ${start}-${end}/${data.length}`,
    'content-length':end-start+1,
    'accept-ranges':'bytes',
    etag:'"container-lab-v1"',
  });
  response.end(data.subarray(start,end+1));
}).listen(8790,'0.0.0.0');
