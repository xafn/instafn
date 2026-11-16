// Run with PLAYWRIGHT_MODULE pointing to an installed Playwright package.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=resolve('.');
const server=createServer(async(req,res)=>{
 const path=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname));
 if(!path.startsWith(root+'/')){res.writeHead(403).end();return;}
 try{res.setHeader('Content-Type',({'.js':'text/javascript','.html':'text/html','.css':'text/css'})[extname(path)]||'application/octet-stream');res.end(await readFile(path));}
 catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try {
 browser=await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
 const page=await browser.newPage({viewport:{width:900,height:760}});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 let mutations=[]; let queryDelay=0; let sendMode='success'; let avatarGate=null; let failAvatar=false;
 await page.route('**/api/graphql', async route => {
  const params=new URLSearchParams(route.request().postData());
  if(params.get('fb_api_req_friendly_name')==='IGDirectMediaShareMutation') {
   mutations.push(JSON.parse(params.get('variables')));
   assert.equal(params.get('doc_id'),'29164221929874709');
   await route.fulfill({json:sendMode==='success'
    ? {data:{direct_media_share_with_slide_response:{message_id:'mid.fixture',timestamp_ms:'1794740520654'}}}
    : {errors:[{message:'Not allowed'}]}});
  } else {
   if(queryDelay) await new Promise(resolve=>setTimeout(resolve,queryDelay));
   await route.fulfill({json:{data:{get_paginated_share_sheet_ranked_items:{ranked_items:await page.evaluate(()=>window.items)}}}});
  }
 });
 await page.route('https://scontent.cdninstagram.com/**',async route=>{
  if(avatarGate) await avatarGate;
  const name=route.request().url().split('/').pop().split('.')[0];
  if(failAvatar && name==='alex') {await route.fulfill({status:404,body:''});return;}
  const color=({alex:'#a8bca1',crew:'#ae93ba',sam:'#d0a16f',morgan:'#8bafc8'})[name]||'#888';
  await route.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${color}"/><circle cx="40" cy="30" r="14" fill="#f5e4d6"/><ellipse cx="40" cy="77" rx="29" ry="30" fill="#38424b"/></svg>`});
 });
 const url=`http://127.0.0.1:${server.address().port}/tests/fixtures/quick-send.html`;
 const reset=async()=>{mutations=[];queryDelay=0;sendMode='success';avatarGate=null;failAvatar=false;await page.goto(url);await page.waitForFunction(()=>window.ready);};
 const hold=async(target='#share')=>{await page.locator(target).hover();await page.mouse.down();await page.waitForTimeout(410);await page.waitForSelector('.iqs-person');};
 const releaseOn=async(index)=>{await page.locator('.iqs-person').nth(index).hover();await page.mouse.up();};
 const sent=async()=>{await page.waitForFunction(()=>document.querySelector('#instafn-quick-send-status')?.textContent.includes('Sent to'));assert.equal(await page.evaluate(()=>shareCount),0);};
 const pill='#instafn-quick-send';
 await reset();await hold();
 const settling=await page.locator(pill).evaluate(node=>{
  const motion=node.getAnimations().find(animation=>animation.animationName==='instafn-quick-send-in');
  motion.pause();motion.currentTime=0;
  const beginning=node.getBoundingClientRect().toJSON();
  const origin=getComputedStyle(node).transformOrigin.split(' ').map(parseFloat);
  const icon=document.querySelector('#share svg').getBoundingClientRect();
  const originDelta={x:parseFloat(node.style.left)+origin[0]-(icon.left+icon.width/2),y:parseFloat(node.style.top)+origin[1]-(icon.top+icon.height/2)};
  motion.currentTime=Number(motion.effect.getTiming().duration)-10;
  const before=node.getBoundingClientRect().toJSON();
  motion.finish();
  const finished=node.getBoundingClientRect().toJSON();
  motion.cancel();
  const resting=node.getBoundingClientRect().toJSON();
  return {beginning,originDelta,before,finished,resting};
 });
 assert.ok(settling.beginning.width<settling.finished.width);
 assert.ok(Math.abs(settling.originDelta.x)<.1 && Math.abs(settling.originDelta.y)<.1);
 for(const key of ['x','y','width','height']) {
  assert.ok(Math.abs(settling.before[key]-settling.finished[key])<.2,`pill jumps at animation end: ${key}`);
  assert.ok(Math.abs(settling.finished[key]-settling.resting[key])<.01,`resting geometry differs: ${key}`);
 }
 await page.mouse.up();console.log('PASS entrance settles continuously into the exact resting geometry');
 await reset();await page.locator('#share').hover();await page.mouse.down();await page.waitForSelector(pill);await page.mouse.up();
 const exitGeometry=await page.locator('.instafn-quick-send.iqs-leaving').evaluate(node=>{
  const motion=node.getAnimations().find(animation=>animation.animationName==='instafn-quick-send-out');
  motion.pause();motion.currentTime=0;const start=node.getBoundingClientRect().toJSON();
  motion.currentTime=Number(motion.effect.getTiming().duration)-1;const end=node.getBoundingClientRect().toJSON();
  return {start,end};
 });
 for(const key of ['x','y','width','height']) assert.ok(Math.abs(exitGeometry.start[key]-exitGeometry.end[key])<.1,`pill moves during exit: ${key}`);
 console.log('PASS releasing during entrance fades out without changing position');
 await reset();await page.locator('#share').click();assert.equal(await page.evaluate(()=>shareCount),1);assert.equal(await page.locator(pill).count(),0);console.log('PASS short click retains native sharing');
 const countedShare=async()=>{
  await reset();await page.evaluate(()=>{
   const source=document.querySelector('#share');
   const wrapper=document.createElement('div');wrapper.id='share-group';wrapper.style.cssText='display:inline-flex;gap:12px;padding:4px;align-items:center';
   source.before(wrapper);wrapper.append(source);
   const count=document.createElement('div');count.id='share-count';count.setAttribute('role','button');count.tabIndex=0;count.innerHTML='<span>87.8K</span>';
   window.countClicks=0;count.onclick=()=>window.countClicks++;wrapper.append(count);
   const other=document.createElement('div');other.style.display='inline-flex';other.innerHTML='<button aria-label="Like"><svg aria-label="Like"></svg></button><button id="like-count">123</button>';
   wrapper.before(other);
  });
 };
 await countedShare();await page.locator('#share-count').click();assert.equal(await page.evaluate(()=>countClicks),1);await hold('#share-count');await releaseOn(0);await sent();assert.equal(mutations.length,1);assert.equal(await page.evaluate(()=>countClicks),1);console.log('PASS long-pressing a sibling share count sends without changing its normal click');
 await countedShare();const hit=await page.evaluate(()=>{const icon=document.querySelector('#share').getBoundingClientRect();return {x:icon.right+6,y:icon.top+icon.height/2};});await page.mouse.move(hit.x,hit.y);await page.mouse.down();await page.waitForSelector('.iqs-person');await page.mouse.up();assert.equal(await page.locator(pill).count(),0);assert.equal(mutations.length,0);console.log('PASS the gap inside the full share control also accepts a hold');
 await countedShare();await page.locator('#like-count').hover();await page.mouse.down();await page.waitForTimeout(410);await page.mouse.up();assert.equal(await page.locator(pill).count(),0);assert.equal(mutations.length,0);console.log('PASS neighboring action counts do not trigger quick send');
 await reset();let releaseAvatars;avatarGate=new Promise(resolve=>{releaseAvatars=resolve;});await hold();assert.equal(await page.locator('.iqs-person img').first().evaluate(n=>getComputedStyle(n).opacity),'0');releaseAvatars();await page.waitForFunction(()=>document.querySelector('.iqs-person img')?.classList.contains('iqs-loaded'));
 const faded=await page.locator('.iqs-person img').first().evaluate(img=>{const transition=img.getAnimations().find(a=>a.transitionProperty==='opacity');transition.pause();transition.currentTime=90;const halfway=Number(getComputedStyle(img).opacity);transition.finish();return {halfway,finished:getComputedStyle(img).opacity,decoded:img.naturalWidth>0};});assert.ok(faded.halfway>0 && faded.halfway<1);assert.equal(faded.finished,'1');assert.equal(faded.decoded,true);await page.mouse.up();console.log('PASS decoded avatars fade from their loading placeholders');
 await reset();failAvatar=true;await hold();await page.waitForFunction(()=>document.querySelector('.iqs-person .iqs-avatar')?.textContent==='A');assert.equal(await page.locator('.iqs-person').first().locator('img').count(),0);await page.mouse.up();console.log('PASS failed avatar images use initials instead of a broken-image flash');
 await reset();await hold();assert.equal(await page.locator('.iqs-person').count(),4);await page.mouse.up();assert.equal(await page.locator(pill).count(),0);await page.waitForTimeout(200);assert.equal(await page.locator('.instafn-quick-send').count(),0);assert.equal(mutations.length,0);assert.equal(await page.evaluate(()=>shareCount),0);console.log('PASS release dismisses the pill without sending or opening a share sheet');
 await reset();await hold();await page.locator('.iqs-person').nth(1).hover();await page.waitForTimeout(250);
 assert.equal(await page.locator('.iqs-person').nth(1).locator('.iqs-name').evaluate(n=>getComputedStyle(n).opacity),'1');
 await page.screenshot({path:'/private/tmp/instafn-quick-send.png'});
 await page.mouse.up();await sent();assert.equal(mutations.length,1);assert.equal(mutations[0].send_data.thread_id,'340282366841710301281159903481315507181');assert.equal(mutations[0].send_data.recipient_users,null);assert.equal(mutations[0].data.media_id,'4018604680703858168');console.log('PASS group drag-release uses exact IDs and never opens native share');
 await reset();await hold();await releaseOn(0);await sent();assert.equal(mutations.length,1);assert.equal(mutations[0].send_data.recipient_users,'["11"]');console.log('PASS user drag-release sends exactly once');
 await reset();queryDelay=900;await page.locator('#share').hover();await page.mouse.down();await page.waitForTimeout(410);assert.equal(await page.locator(pill).count(),1);await page.mouse.up();await page.waitForTimeout(1100);assert.equal(await page.locator('.instafn-quick-send').count(),0);assert.equal(mutations.length,0);console.log('PASS release while loading cannot reopen the pill');
 await reset();await page.locator('#share').hover();await page.mouse.down();await page.mouse.move(700,650);await page.waitForTimeout(400);await page.mouse.up();assert.equal(await page.locator(pill).count(),0);console.log('PASS movement cancels hold');
 await reset();await page.locator('#share').hover();await page.mouse.down();await page.mouse.move((await page.locator('#share').boundingBox()).x+2,(await page.locator('#share').boundingBox()).y+2);await page.waitForSelector('.iqs-person');await page.mouse.up();console.log('PASS movement within share button keeps hold active');
 await reset();await page.locator('#share').hover();await page.mouse.down();await page.evaluate(()=>{const unrelated=document.createElement('div');document.body.append(unrelated);unrelated.dispatchEvent(new Event('scroll'));document.dispatchEvent(new PointerEvent('pointercancel',{pointerId:999,bubbles:true}));});await page.waitForSelector('.iqs-person');await page.mouse.up();console.log('PASS unrelated scroll and pointer cancellation do not cancel hold');
 await reset();await page.locator('#share').hover();await page.mouse.down();await page.evaluate(()=>document.dispatchEvent(new Event('scroll')));await page.waitForTimeout(420);await page.mouse.up();assert.equal(await page.locator(pill).count(),0);console.log('PASS page scroll cancels hold');
 await reset();await hold();await page.keyboard.press('Escape');await page.waitForTimeout(750);await page.mouse.up();assert.equal(await page.locator(pill).count(),0);assert.equal(await page.evaluate(()=>shareCount),0);console.log('PASS Escape suppresses release click');
 await reset();await hold();await page.evaluate(()=>initQuickSend(false));await page.mouse.up();assert.equal(await page.locator(pill).count(),0);await page.locator('#share').click();assert.equal(await page.evaluate(()=>shareCount),1);console.log('PASS live disable restores normal sharing');
 await reset();await page.locator('#share').focus();await page.keyboard.press('Alt+ArrowUp');assert.equal(await page.locator(pill).count(),0);console.log('PASS Alt+Up does not open quick send');
 await reset();await hold();await page.evaluate(()=>document.cookie='ds_user_id=789; path=/');await page.waitForTimeout(50);await page.mouse.up();assert.equal(await page.locator(pill).count(),0);assert.equal(mutations.length,0);console.log('PASS account switch dismisses stale recipients');
 await reset();sendMode='error';await hold();await releaseOn(0);await page.waitForFunction(()=>document.querySelector('#instafn-quick-send-status')?.textContent.includes('couldn’t send'));assert.equal(mutations.length,1);assert.equal(await page.evaluate(()=>shareCount),0);console.log('PASS GraphQL failure is shown without retrying or opening native share');
 await reset();await hold();await page.locator('.permalink').evaluate(n=>n.href='/p/DfE86pmE1X5/');await releaseOn(0);await page.waitForTimeout(100);assert.equal(mutations.length,0);console.log('PASS recycled post cannot send a different item');
 await reset();await page.locator('article').evaluate(n=>{const other=n.cloneNode(true);other.querySelector('#share').id='other-share';other.querySelector('.permalink').href='/p/DfE86pmE1X5/';n.before(other);});await hold();await releaseOn(0);await sent();assert.equal(mutations[0].data.media_id,'4018604680703858168');console.log('PASS shares the clicked post, not its neighbor');
 const reels=async()=>{
  await reset();
  await page.evaluate(()=>{
   history.replaceState({},'', '/reels/');
   document.querySelector('.permalink').href='/reels/audio/12345/';
   const current=document.querySelector('#share');
   current.__reactFiber$fixture={memoizedProps:{},return:{memoizedProps:{media:{pk:'4018604680703858168',media_type:2}}}};
   const neighbor=document.querySelector('article').cloneNode(true);
   neighbor.style.display='none';neighbor.querySelector('#share').id='neighbor-share';
   neighbor.querySelector('#neighbor-share').__reactProps$fixture={mediaId:'9999999999999999999'};
   document.querySelector('main').prepend(neighbor);
  });
 };
 await reels();await hold();await releaseOn(0);await sent();assert.equal(mutations[0].data.media_id,'4018604680703858168');assert.equal(await page.locator('[data-instafn-quick-send-anchor]').count(),0);console.log('PASS Reels tab without a permalink sends the active reel directly');
 await reels();await hold();await page.evaluate(()=>document.querySelector('#share').__reactFiber$fixture.return.memoizedProps.media.pk='4018604680703858169');await releaseOn(0);await page.waitForTimeout(100);assert.equal(mutations.length,0);console.log('PASS advancing a reel during a hold cancels the send');
 await reset();await page.emulateMedia({reducedMotion:'reduce'});await hold();assert.equal(await page.locator(pill).evaluate(n=>getComputedStyle(n).animationName),'none');await page.mouse.up();assert.equal(await page.locator('.instafn-quick-send').count(),0);console.log('PASS reduced motion skips entrance and exit animations');
 assert.deepEqual(errors,[]);console.log('PASS no browser errors');
} finally {await browser?.close();server.close();}
