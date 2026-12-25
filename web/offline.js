// Offline access is opt-in and exclusively stores the editor's static files.
const enable = document.getElementById('offline-enable');
const disable = document.getElementById('offline-disable');
const status = document.getElementById('offline-status');
const workerURL = new URL('./sw.js', location.href).href;
const scopeURL = new URL('./', location.href).href;
const ownedCache = /^makeimage-static-[a-f0-9]{64}$/;
// Origin-scoped Web Locks serialize explicit enable/remove across tabs. If the
// browser cannot coordinate those operations, leave the online editor intact.
const supported = 'serviceWorker' in navigator && 'caches' in window && window.isSecureContext
  && typeof navigator.locks?.request === 'function';
const lock = 'makeimage-offline-storage-v1';
let busy = false;

function show(message, canEnable, canDisable) {
  status.textContent = message;
  enable.disabled = !canEnable;
  disable.disabled = !canDisable;
}
function owns(registration) {
  if (registration?.scope !== scopeURL) return false;
  const workers = [registration.active, registration.installing, registration.waiting].filter(Boolean);
  return workers.length > 0 && workers.every(worker => worker.scriptURL === workerURL);
}
async function registration() { return navigator.serviceWorker.getRegistration(scopeURL); }
function workerReady(worker) {
  return new Promise((resolve, reject) => {
    if (!worker) return reject(new Error('No offline worker'));
    let timer;
    const finish = (error) => {
      clearTimeout(timer); worker.removeEventListener('statechange', change);
      error ? reject(error) : resolve(worker);
    };
    const change = () => {
      if (worker.state === 'activated') finish();
      else if (worker.state === 'redundant') finish(new Error('Offline installation failed'));
    };
    worker.addEventListener('statechange', change);
    timer = setTimeout(() => finish(new Error('Offline installation timed out')), 15000);
    change();
  });
}
function finishInstalling(worker) {
  if (!worker) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer;
    const finish = error => {
      clearTimeout(timer); worker.removeEventListener('statechange', change);
      error ? reject(error) : resolve();
    };
    const change = () => {
      if (['installed','activating','activated','redundant'].includes(worker.state)) finish();
    };
    worker.addEventListener('statechange', change);
    timer = setTimeout(() => finish(new Error('Offline update still preparing')),15000);
    change();
  });
}
function ask(worker, command) {
  return new Promise(resolve => {
    if (!worker || worker.state !== 'activated') return resolve(false);
    const channel = new MessageChannel();
    const finish = answer => { clearTimeout(timer); channel.port1.close(); resolve(answer); };
    const timer = setTimeout(() => finish(false), 15000);
    channel.port1.onmessage = event => finish(event.data?.ready === true);
    try { worker.postMessage(command, [channel.port2]); } catch { finish(false); }
  });
}
async function refresh() {
  if (busy) return;
  if (!supported) return show('Offline editor storage is not supported here. The online local editor remains available.',false,false);
  try {
    const reg = await registration();
    if (!reg) {
      const saved = (await caches.keys()).some(name => ownedCache.test(name));
      return show(saved ? 'Offline registration is inactive; remove the saved editor copy or enable it again.' : 'Offline editor is not enabled. Connect once to enable it.',true,saved);
    }
    if (!owns(reg)) return show('A different browser offline registration is already active. No changes made.',false,false);
    const ready = await ask(reg.active, 'makeimage-offline-status');
    show(ready ? 'Offline editor ready. Save your work before leaving; drafts are not retained.' : 'Offline copy is incomplete. Connect and try again.',!ready,true);
  } catch { show('Offline availability could not be verified.',true,false); }
}
enable.addEventListener('click', async () => {
  if (busy || !supported) return;
  busy = true; show('Preparing offline editor…',false,false);
  try {
    await navigator.locks.request(lock,async()=>{
      const existing = await registration();
      if (existing && !owns(existing)) throw new Error('Different registration');
      const reg = await navigator.serviceWorker.register(workerURL,{scope:scopeURL});
      const worker = await workerReady(reg.active || reg.installing || reg.waiting);
      const ready = await ask(worker,'makeimage-offline-prepare');
      if (!ready) throw new Error('Offline shell unavailable');
    });
    show('Offline editor ready. Save your work before leaving; drafts are not retained.',false,true);
  } catch { show('Offline copy not verified. Stay online and reload to retry.',true,true); }
  finally { busy = false; }
});
disable.addEventListener('click', async () => {
  if (busy || !supported) return;
  busy = true; show('Removing offline editor copy…',false,false);
  try {
    await navigator.locks.request(lock,async()=>{
      const reg = await registration();
      if (reg && !owns(reg)) throw new Error('Different registration');
      // A background version update must finish before removal, so its install
      // cannot repopulate the static cache after the user's explicit removal.
      await finishInstalling(reg?.installing);
      const active = reg?.active || navigator.serviceWorker.controller;
      if (active?.scriptURL === workerURL && !await ask(active,'makeimage-offline-retire')) {
        throw new Error('Offline worker did not finish removal');
      }
      if (reg && !await reg.unregister()) throw new Error('Offline registration could not be removed');
      for (const name of await caches.keys()) {
        if (ownedCache.test(name)) await caches.delete(name);
      }
      if ((await caches.keys()).some(name => ownedCache.test(name))) throw new Error('Offline cache remains');
    });
    show('Offline copy removed. Your downloaded images and receipts are unchanged.',true,false);
  } catch { show('Offline copy removal could not be verified.',true,true); }
  finally { busy = false; }
});
refresh();
