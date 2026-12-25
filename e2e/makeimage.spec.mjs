import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

for (const viewport of [{width:1280,height:900},{width:390,height:844},{width:320,height:568}]) {
  test('local PNG and receipt handoff at '+viewport.width+'px',async ({page},info)=>{
    await page.setViewportSize(viewport);
    const external=[];
    const errors=[];
    page.on('request',r=>{if(/^https?:/.test(r.url())&&!r.url().startsWith('http://127.0.0.1:4173/')) external.push(r.url());});
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto('http://127.0.0.1:4173/');
    const start = page.getByRole('link', { name: 'Start Creating' });
    await expect(start).toBeInViewport();
    await start.focus();
    await start.press('Enter');
    await expect(page).toHaveURL(/#studio$/);
    await expect(page.getByLabel('Headline')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save verified PNG' })).toBeEnabled();
    await expect(page.locator('#download-receipt')).toBeDisabled();
    await page.locator('#format').selectOption('9:16');
    const [png]=await Promise.all([page.waitForEvent('download'),page.locator('#download').click()]);
    const pngPath=info.outputPath('image.png');
    await png.saveAs(pngPath);
    await expect(page.locator('#download-receipt')).toBeEnabled();
    const [json]=await Promise.all([page.waitForEvent('download'),page.locator('#download-receipt').click()]);
    const receiptPath=info.outputPath('receipt.json');
    await json.saveAs(receiptPath);
    const receipt=JSON.parse(await readFile(receiptPath,'utf8'));
    expect(receipt.state).toBe('VERIFIED_LOCAL_RENDER');
    expect(receipt.output.full_decode).toBe(true);
    expect(receipt.output.width).toBe(720);
    expect(receipt.output.height).toBe(1280);
    expect(receipt.output.sha256).toBe(createHash('sha256').update(await readFile(pngPath)).digest('hex'));
    expect(receipt.continuity_cookie.publish_authority).toBe(false);
    const storyboard=info.outputPath('storyboard.json');
    execFileSync('python3',['export_makevideo.py','--image',pngPath,'--receipt',receiptPath,'--output',storyboard,'--format','9:16']);
    expect(JSON.parse(await readFile(storyboard,'utf8')).schema).toBe('makevideo/storyboard/v1');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  });
}


test('rejected reference never silently exports prior composite; clear explicitly recovers', async ({page},info)=>{
  await page.goto('http://127.0.0.1:4173/');
  await page.locator('#source').setInputFiles({name:'invalid.png',mimeType:'image/png',buffer:Buffer.from('not an image')});
  await expect(page.locator('#status')).toContainText('Reference rejected');
  await expect(page.locator('#download')).toBeDisabled();
  await expect(page.locator('#render')).toBeDisabled();
  await expect(page.locator('#clear-reference')).toBeEnabled();
  await page.locator('#format').selectOption('1:1');
  await expect(page.locator('#download')).toBeDisabled();
  await page.locator('#clear-reference').click();
  await expect(page.locator('#clear-reference')).toBeDisabled();
  await expect(page.locator('#download')).toBeEnabled();
  const [png]=await Promise.all([page.waitForEvent('download'),page.locator('#download').click()]);
  await png.saveAs(info.outputPath('recovered.png'));
  const [json]=await Promise.all([page.waitForEvent('download'),page.locator('#download-receipt').click()]);
  await json.saveAs(info.outputPath('recovered.receipt.json'));
  const receipt=JSON.parse(await readFile(info.outputPath('recovered.receipt.json'),'utf8'));
  expect(receipt.reference).toBeNull();
  expect(receipt.output.width).toBe(960);
  expect(receipt.output.height).toBe(960);
  expect(receipt.output.sha256).toBe(createHash('sha256').update(await readFile(info.outputPath('recovered.png'))).digest('hex'));
});

for (const viewport of [{width:1280,height:900},{width:390,height:844}]) {
  test('opt-in editor reopens and renders with network offline at '+viewport.width+'px', async ({page,context}, info)=>{
    await page.setViewportSize(viewport);
    const errors=[], external=[];
    page.on('pageerror', error=>errors.push(error.message));
    page.on('request', request=>{if(/^https?:/.test(request.url())&&!request.url().startsWith('http://127.0.0.1:4173/')) external.push(request.url());});
    const origin='http://127.0.0.1:4173';
    await page.goto(origin+'/');
    const enable=page.getByRole('button',{name:'Enable offline editor'});
    await expect(enable).toBeEnabled();
    expect(await page.evaluate(async()=>({registration:!!await navigator.serviceWorker.getRegistration(),caches:await caches.keys()}))).toEqual({registration:false,caches:[]});
    await enable.click();
    await expect(page.locator('#offline-status')).toContainText('Offline editor ready',{timeout:20000});
    const secondTab=await context.newPage();
    await secondTab.goto(origin+'/');
    await expect(secondTab.locator('#offline-status')).toContainText('Offline editor ready',{timeout:15000});
    await expect.poll(()=>page.evaluate(()=>!!navigator.serviceWorker.controller)).toBe(true);
    const cacheKeys=await page.evaluate(async()=>{
      const names=(await caches.keys()).filter(name=>name.startsWith('makeimage-static-'));
      return {names,paths:(await (await caches.open(names[0])).keys()).map(request=>new URL(request.url).pathname).sort()};
    });
    expect(cacheKeys.names).toHaveLength(1);
    expect(cacheKeys.paths).toEqual(['/','/app.js','/offline.js','/proof.js','/styles.css']);
    // Unknown paths, query strings, account/API requests, and user data do not
    // enter the static-shell cache even if requested while online.
    await page.evaluate(async()=>{
      await fetch('/?test-private-query=fixture',{cache:'no-store'});
      await fetch('/api/offline-proof-fixture',{cache:'no-store'});
    });
    // An incomplete/damaged offline copy is never reported ready. A second
    // explicit opt-in can restore public files from the same exact build.
    await page.evaluate(async()=>{
      const name=(await caches.keys()).find(key=>key.startsWith('makeimage-static-'));
      await (await caches.open(name)).put('/proof.js',new Response('damaged fixture',{headers:{'content-type':'text/javascript'}}));
    });
    await page.reload({waitUntil:'load'});
    await expect(page.locator('#offline-status')).toContainText('Offline copy is incomplete');
    await expect(enable).toBeEnabled();
    await enable.click();
    await expect(page.locator('#offline-status')).toContainText('Offline editor ready',{timeout:20000});
    const [firstPng]=await Promise.all([page.waitForEvent('download'),page.locator('#download').click()]);
    const reference=info.outputPath('local-reference.png');
    await firstPng.saveAs(reference);
    await page.getByLabel('Headline').fill('Unsaved draft not retained');
    await page.getByRole('link',{name:'Start Creating'}).click();
    await expect(page).toHaveURL(/#studio$/);
    await page.bringToFront();
    await context.setOffline(true);
    try {
      const response=await page.reload({waitUntil:'load'});
      expect(response?.fromServiceWorker()).toBe(true);
      await expect(page).toHaveURL(/#studio$/);
      expect(await page.evaluate(()=>navigator.onLine)).toBe(false);
      await expect(page.locator('#offline-status')).toContainText('Offline editor ready',{timeout:15000});
      await expect(page.getByLabel('Headline')).not.toHaveValue('Unsaved draft not retained');
      const root=await page.goto(origin+'/',{waitUntil:'load'});
      expect(root?.fromServiceWorker()).toBe(true);
      await page.getByRole('link',{name:'Start Creating'}).click();
      await page.getByLabel('Headline').fill('Created offline');
      await page.locator('#source').setInputFiles(reference);
      await expect(page.locator('#download')).toBeEnabled();
      await page.locator('#format').selectOption('1:1');
      const [png]=await Promise.all([page.waitForEvent('download'),page.locator('#download').click()]);
      const pngPath=info.outputPath('offline.png'); await png.saveAs(pngPath);
      const [json]=await Promise.all([page.waitForEvent('download'),page.locator('#download-receipt').click()]);
      const receiptPath=info.outputPath('offline.receipt.json'); await json.saveAs(receiptPath);
      const receipt=JSON.parse(await readFile(receiptPath,'utf8'));
      expect(receipt.state).toBe('VERIFIED_LOCAL_RENDER');
      expect(receipt.output.sha256).toBe(createHash('sha256').update(await readFile(pngPath)).digest('hex'));
      expect(receipt.reference?.sha256).toBe(createHash('sha256').update(await readFile(reference)).digest('hex'));
      expect(receipt.output.width).toBe(960);
      expect(receipt.output.height).toBe(960);
      expect(receipt.output.ai_inference_verified).toBe(false);
      expect(receipt.continuity_cookie.publish_authority).toBe(false);
      expect(await page.evaluate(async()=>{
        const name=(await caches.keys()).find(key=>key.startsWith('makeimage-static-'));
        const urls=(await (await caches.open(name)).keys()).map(request=>request.url);
        const unavailable=await Promise.all(['/api/offline-proof-fixture','/?test-private-query=fixture','/app.js?private=fixture'].map(path=>fetch(path,{cache:'no-store'}).then(()=>false,()=>true)));
        return {urls:urls.map(url=>new URL(url).pathname).sort(),unavailable};
      })).toEqual({urls:cacheKeys.paths,unavailable:[true,true,true]});
      await page.evaluate(async()=>{await (await caches.open('unrelated-fixture-cache')).put('/unrelated-static',new Response('other cache'));});
      await page.getByRole('button',{name:'Remove offline copy'}).click();
      await expect(page.locator('#offline-status')).toContainText('Offline copy removed');
      // This previously controlled second tab may still hold the retiring
      // worker. It must not be able to revive the removed static cache.
      expect(await secondTab.evaluate(async()=>{
        const worker=navigator.serviceWorker.controller;
        if(!worker)return false;
        return new Promise(resolve=>{
          const channel=new MessageChannel();
          const timer=setTimeout(()=>{channel.port1.close();resolve(false)},3000);
          channel.port1.onmessage=event=>{clearTimeout(timer);channel.port1.close();resolve(event.data?.ready===true)};
          worker.postMessage('makeimage-offline-prepare',[channel.port2]);
        });
      })).toBe(false);
      expect(await page.evaluate(async()=>({registration:!!await navigator.serviceWorker.getRegistration(),caches:await caches.keys()}))).toEqual({registration:false,caches:['unrelated-fixture-cache']});
      expect(await readFile(pngPath)).not.toHaveLength(0);
      expect(errors).toEqual([]);
      expect(external).toEqual([]);
    } finally { await secondTab.close(); await context.setOffline(false); }
  });
}
