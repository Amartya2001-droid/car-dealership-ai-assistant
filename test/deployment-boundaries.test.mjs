import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localStore } from '../app-core/local-store.mjs';
import { handleApi } from '../app-core/api.mjs';
const env = { ADMIN_EMAIL:'owner@example.test', ADMIN_PASSWORD:'synthetic-password-1234' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'northstar-isolated-'));
  const db = localStore(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return db;
}
async function call(db,path,{method='GET',body,cookie,config=env,ip='local-test'}={}) {
  const response=await handleApi(new Request('https://staging.example.test/api'+path,{method,headers:{'Content-Type':'application/json','cf-connecting-ip':ip,...(cookie?{Cookie:cookie}:{})},...(body?{body:JSON.stringify(body)}:{})}),config,db);
  return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
test('staff sessions fail closed on credential rotation or absent configuration', async t=>{
  const db=fixture(t);
  const login=await call(db,'/auth/login',{method:'POST',body:{email:env.ADMIN_EMAIL,password:env.ADMIN_PASSWORD}});
  assert.equal(login.status,200);
  assert.equal((await call(db,'/admin/overview',{cookie:login.cookie})).status,200);
  assert.equal((await call(db,'/admin/overview',{cookie:login.cookie,config:{...env,ADMIN_PASSWORD:'new-synthetic-password'}})).status,401);
  assert.equal((await call(db,'/admin/overview',{cookie:login.cookie,config:{}})).status,401);
  assert.equal((await call(db,'/auth/login',{method:'POST',body:{email:env.ADMIN_EMAIL,password:'short'},config:{...env,ADMIN_PASSWORD:'short'}})).status,503);
});
test('separate staging databases deny foreign credentials and shopper tracking codes',async t=>{
  const a=fixture(t), b=fixture(t);
  const login=await call(a,'/auth/login',{method:'POST',body:{email:env.ADMIN_EMAIL,password:env.ADMIN_PASSWORD}});
  assert.equal(login.status,200);
  assert.equal((await call(b,'/admin/overview',{cookie:login.cookie})).status,401);
  const inquiry=await call(a,'/inquiries',{method:'POST',body:{name:'Synthetic shopper',email:'test@example.test',message:'Synthetic inquiry'}});
  assert.equal(inquiry.status,201);
  const token=inquiry.data.trackingToken;
  assert.ok(token);
  assert.equal((await call(a,'/request/status',{method:'POST',body:{token}})).status,200);
  assert.equal((await call(b,'/request/status',{method:'POST',body:{token}})).status,404);
});
test('global login ceiling also limits attempts across rotating client IPs',async t=>{
  const db=fixture(t);
  for(let i=0;i<30;i++){
    assert.equal((await call(db,'/auth/login',{method:'POST',ip:'synthetic-'+i,body:{email:env.ADMIN_EMAIL,password:'wrong'}})).status,401);
  }
  assert.equal((await call(db,'/auth/login',{method:'POST',ip:'synthetic-new',body:{email:env.ADMIN_EMAIL,password:env.ADMIN_PASSWORD}})).status,429);
});
