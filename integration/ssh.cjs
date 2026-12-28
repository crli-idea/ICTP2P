const {chromium}=require('../target/test/browser/node_modules/playwright-core');
const readline=require('node:readline');
async function test(browser){
  const lines=readline.createInterface({input:process.stdin})[Symbol.asyncIterator]();
  const next=async()=>(await lines.next()).value;
  const page=await browser.newPage({viewport:{width:1150,height:800}});
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>console.error('browser',e.message));
  await page.goto(await next());
  await page.getByLabel('网络名称').fill('SSH 测试');
  await page.getByRole('button',{name:'创建网络'}).click();
  await page.getByRole('button',{name:'邀请设备'}).click();
  await page.locator('#ticket').waitFor();
  console.log(await page.getByLabel('生成的链接').inputValue());
  await next();
  await page.click('#close');
  await page.getByRole('button',{name:'允许加入'}).click();
  await page.locator('article').getByText('Linux').waitFor();
  console.log('browser create, single-use invite and approval');
  const url=await next();
  await page.getByText(/^UDP 直连/).first().waitFor();
  await page.screenshot({path:'target/test/network-browser.png'});
  await page.goto(url);
  const status=text=>page.waitForFunction(t=>document.getElementById('state').textContent===t,text);
  await page.getByRole('button',{name:/Linux/}).waitFor();
  const replay=await page.evaluate(async ticket=>(await fetch('/api/login',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})})).status,url.split('#')[1]);
  if(replay!==403)throw Error('ticket replay');
  await page.click('#connect');
  await status('已断开');
  if(!(await page.textContent('#note')).includes('无法连接'))throw Error('authorization');
  console.log('local login, replay denied, device list, unshared connection denied');
  for(let i=0;i<3;i++){
    await next();
    await page.click('#connect');
    await status('已连接');
    await page.setViewportSize({width:1230+i*80,height:850});
    await page.waitForFunction(()=>term.cols!==100);
    await page.keyboard.type("printf 'hello-%s:%s\\n' \"$(id -un)\" \"$(stty size)\"");
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>{
      const buf=term.buffer.active;
      return Array.from({length:buf.length},(_,i)=>buf.getLine(i).translateToString(true)).join('\n')
        .includes('hello-ubuntu:'+term.rows+' '+term.cols);
    });
    await page.screenshot({path:'target/test/ssh-browser.png'});
    console.log(i?'new authorized connection':'SSH PTY, non-root identity, resize, interactive output');
    await next();
    await status('已断开');
    console.log(['revoke disconnects active terminal','manager revoke disconnects active terminal','network stop disconnects active terminal'][i]);
  }
}
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{await test(browser)}finally{await browser.close()}
})().then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1)});