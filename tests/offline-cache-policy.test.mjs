import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const bytes=Buffer.from('reviewed static JavaScript bytes');
const sha256=createHash('sha256').update(bytes).digest('hex');
const url='https://example.test/app.js';
const asset={url:'app.js',type:'javascript',sha256};
const contract=[asset,...['','proof.js','offline.js','styles.css'].map(url=>({...asset,url}))];
const raw=readFileSync(new URL('../web/sw.js',import.meta.url),'utf8');
const source=raw.replace('"__MAKEIMAGE_OFFLINE_BUILD__"',JSON.stringify({id:'a'.repeat(64),contract}));

test('offline cache requires exact public status, origin, MIME and bytes',async()=>{
  const context=vm.createContext({self:{registration:{scope:'https://example.test/'},addEventListener(){}},URL,crypto:webcrypto,Uint8Array});
  vm.runInContext(source,context);
  const matches=vm.runInContext('matches',context);
  function response({status=200,type='basic',redirected=false,address=url,contentType='text/javascript; charset=utf-8',cacheControl='public, max-age=60',vary='',body=bytes}={}) {
    return {status,type,redirected,url:address,headers:new Headers({'content-type':contentType,'cache-control':cacheControl,vary}),
      clone:()=>({arrayBuffer:async()=>Uint8Array.from(body).buffer})};
  }
  assert.equal(await matches(response(),url,asset),true);
  assert.equal(await matches(response({contentType:'application/javascript'}),url,asset),true);
  for(const variant of [
    {status:206},{type:'opaque'},{type:'cors'},{redirected:true},{address:'https://other.example/app.js'},
    {contentType:'text/html; charset=javascript'},{contentType:'text/not-javascript'},
    {cacheControl:'no-store'},{cacheControl:'public, Private = "set-cookie"'},{cacheControl:'Public, NO-STORE'},
    {vary:'Accept-Encoding, Cookie'},{vary:'Authorization'},{vary:'*'},{body:Buffer.from('other')},
  ]) assert.equal(await matches(response(variant),url,asset),false,JSON.stringify(variant));
});

test('offline worker never intercepts query, unknown API, authorization or non-GET requests',()=>{
  const handlers=new Map();
  const context=vm.createContext({self:{registration:{scope:'https://example.test/'},addEventListener(name,handler){handlers.set(name,handler)}},URL,crypto:webcrypto,Uint8Array});
  vm.runInContext(source,context);
  for(const req of [
    {url:'https://example.test/app.js?private=1',method:'GET'},
    {url:'https://example.test/?private=1#studio',method:'GET',mode:'navigate'},
    {url:'https://example.test/api/private#studio',method:'GET',mode:'navigate'},
    {url:'https://example.test/api/private',method:'GET'},
    {url:'https://other.example/app.js',method:'GET'},
    {url,method:'POST'},
    {url,method:'GET',headers:new Headers({authorization:'fixture'})},
  ]) {
    handlers.get('fetch')({request:{headers:new Headers(),...req},respondWith(){assert.fail('request must bypass offline worker')}});
  }
});

test('editor root fragment navigation uses exact root shell, not a query, other route or auth',async()=>{
  const handlers=new Map(),root='https://example.test/';
  const response={status:200,type:'basic',redirected:false,url:root,headers:new Headers({'content-type':'text/javascript'}),
    clone:()=>({arrayBuffer:async()=>Uint8Array.from(bytes).buffer})};
  const context=vm.createContext({
    self:{registration:{scope:root},addEventListener(name,handler){handlers.set(name,handler)}},
    URL,crypto:webcrypto,Uint8Array,caches:{async match(key){assert.equal(key,root);return response}},
  });
  vm.runInContext(source,context);
  let body;
  handlers.get('fetch')({request:{url:root+'#studio',method:'GET',mode:'navigate',headers:new Headers()},respondWith(value){body=value}});
  assert.equal(await body,response);
  for(const request of [
    {url:root+'?private=1#studio',headers:new Headers()},
    {url:root+'api/private#studio',headers:new Headers()},
    {url:root+'#studio',headers:new Headers({authorization:'fixture'})},
  ]) handlers.get('fetch')({request:{method:'GET',mode:'navigate',...request},respondWith(){assert.fail('query, another route and authorization must bypass offline cache')}});
});
