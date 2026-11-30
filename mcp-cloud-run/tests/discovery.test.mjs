import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHmac} from 'node:crypto';
import {loadConfig,createApp,signedSubmissionRequest,signedHmacProbe,runtimeHmacMatchesLatest} from '../server.mjs';

function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'academic-mcp-discovery-'));
  const filepath=path.join(dir,'context.json');
  fs.writeFileSync(filepath,JSON.stringify({operationalContext:{
    source:'config/academic-context.json',contractVersion:'1.1.0',
    manifestSha256:'a'.repeat(64),repository:'witchet43/Automatizacion-clases-jv',
    workflow:'Academic Web App',endpoint:'https://script.google.com/macros/s/TESTDEPLOYMENT/exec'
  },courseIds:['871149624583']}));
  const config=loadConfig({
    MCP_PUBLIC_URL:'https://mcp.example.com',MCP_OAUTH_ISSUER:'https://issuer.example.com/',
    MCP_OAUTH_JWKS_URL:'https://issuer.example.com/.well-known/jwks.json',
    MCP_ALLOWED_SUBJECTS:'academic-user-123',
    ACADEMIC_WRITE_HMAC_KEY:'a_very_long_fake_test_key_over_32_characters'
  },filepath);
  return {dir,config};
}
async function rpc(base,method,params,id=1){
  const res=await fetch(base+'/mcp',{method:'POST',headers:{
    'content-type':'application/json','accept':'application/json, text/event-stream'
  },body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
  let raw=await res.text();
  if(raw.includes('data: '))raw=raw.match(/data: (.+)/)?.[1]||raw;
  return {status:res.status,headers:res.headers,json:JSON.parse(raw)};
}

test('MCP discovers tools but rejects all unauthenticated academic operations',async()=>{
  const f=fixture(), app=createApp(f.config);
  const listener=await new Promise(resolve=>{
    const s=app.listen(0,'127.0.0.1',()=>resolve(s));
  });
  const base='http://127.0.0.1:'+listener.address().port;
  try{
    let r=await rpc(base,'initialize',{protocolVersion:'2025-06-18',capabilities:{},
      clientInfo:{name:'discovery-test',version:'1'}});
    assert.equal(r.status,200,JSON.stringify(r.json));
    r=await rpc(base,'tools/list',{},2);
    assert.equal(r.status,200,JSON.stringify(r.json));
    const names=(r.json.result?.tools||[]).map(x=>x.name);
    const expected=['gateway_status','consultar_despliegues_mcp','consultar_ejecucion_mcp',
      'iniciar_despliegue_mcp','verificar_despliegue','diagnosticar_clase',
      'auditar_recursos','crear_recurso','listar_entregas','calificar_entrega_draft','registrar_calificaciones_draft',
      'cerrar_materia','cerrar_unidad','importar_calificaciones_forms','anexar_formulario_original'];
    assert.deepEqual(names.slice().sort(),expected.slice().sort());
    // Discovery metadata is public, but all tool invocation requires scoped OAuth.
    const discovered=new Map((r.json.result?.tools||[]).map(t=>[t.name,t]));
    for(const publicTool of ['gateway_status','consultar_despliegues_mcp',
      'consultar_ejecucion_mcp','verificar_despliegue','diagnosticar_clase',
      'auditar_recursos']){
      assert.deepEqual(discovered.get(publicTool)?.securitySchemes,
        [{type:'oauth2',scopes:['academic.read']}],publicTool+' must require OAuth');
    }
    assert.deepEqual(discovered.get('listar_entregas')?.securitySchemes,
      [{type:'oauth2',scopes:['academic.read']}],
      'Student submissions require authenticated academic.read');
    for(const protectedTool of ['iniciar_despliegue_mcp','crear_recurso',
      'calificar_entrega_draft','registrar_calificaciones_draft','cerrar_materia','cerrar_unidad','importar_calificaciones_forms','anexar_formulario_original']){
      assert.deepEqual(discovered.get(protectedTool)?.securitySchemes,
        [{type:'oauth2',scopes:['academic.close_unit']}],
        protectedTool+' must require scoped OAuth');
    }
    r=await rpc(base,'tools/call',{name:'importar_calificaciones_forms',arguments:{courseId:'871149624583',courseWorkId:'101',confirmar:true,requestId:'forms_import_test_002'}},5);
    assert.equal(r.status,401);
    assert.match(r.headers.get('www-authenticate'),/academic.close_unit/);
    r=await rpc(base,'tools/call',{name:'registrar_calificaciones_draft',arguments:{courseId:'871149624583',courseWorkId:'101',calificaciones:[{userId:'123',grade:70}],confirmar:true,requestId:'calculated_grade_test_001'}},6);
    assert.equal(r.status,401);
    assert.match(r.headers.get('www-authenticate'),/academic.close_unit/);
    r=await rpc(base,'tools/call',{name:'gateway_status',arguments:{}},3);
    assert.equal(r.status,401,'Anonymous gateway_status must be denied');
    assert.match(r.headers.get('www-authenticate'),/academic.read/);
    r=await rpc(base,'tools/call',{name:'listar_entregas',arguments:{
      courseId:'871149624583',courseWorkId:'893188672194'}},4);
    assert.equal(r.status,401,'Student submissions must require an authenticated identity');
    assert.match(r.headers.get('www-authenticate'),/scope="academic.read"/);
  }finally{
    await new Promise(resolve=>listener.close(resolve));
    fs.rmSync(f.dir,{recursive:true,force:true});
  }
});

test('signed student submission reads include correlation id and valid HMAC',()=>{
  const f=fixture();
  try{
    const req=signedSubmissionRequest(f.config,'listarEntregasEvaluables',
      '871149624583','893188672194',{});
    assert.match(req.requestId,/^[A-Za-z0-9_-]{12,96}$/);
    const {auth,...unsigned}=req;
    const expected=createHmac('sha256',f.config.hmac)
      .update(JSON.stringify(unsigned)).digest('hex');
    assert.equal(auth.signature,expected);
    assert.match(auth.signature,/^[a-f0-9]{64}$/);
    assert.equal(req.params.courseWorkId,'893188672194');
  }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('HMAC read-only probe matches signing contract and never sends academic writes',async()=>{
  const f=fixture();
  try{
    const request=signedHmacProbe(f.config);
    const {auth,...unsigned}=request;
    assert.equal(request.action,'diagnosticarFirma');
    assert.equal('courseId' in request,false);
    assert.equal('operation' in request,false);
    assert.equal('params' in request,false);
    assert.match(request.diagnostic.challenge,/^[a-f0-9]{32}$/);
    assert.equal(request.diagnostic.proof,createHmac('sha256',f.config.hmac)
      .update('academic-hmac-key-equivalence:'+request.diagnostic.challenge).digest('hex'));
    assert.equal(auth.signature,createHmac('sha256',f.config.hmac)
      .update(JSON.stringify(unsigned)).digest('hex'));
    const sent=[];
    const app=createApp(f.config,{fetcher:async(_url,options)=>{
      sent.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ok:true,signatureAccepted:true,keyEquivalent:true}),{status:200});
    }});
    const listener=await new Promise(resolve=>{
      const s=app.listen(0,'127.0.0.1',()=>resolve(s));
    });
    const base='http://127.0.0.1:'+listener.address().port;
    try{
      const r=await rpc(base,'tools/call',{name:'gateway_status',
        arguments:{verificarFirma:true}});
      assert.equal(r.status,401,'Unauthenticated HMAC probe must be rejected');
      assert.equal(sent.length,0,'WebApp must not receive unauthenticated probe');
    }finally{await new Promise(resolve=>listener.close(resolve));}
  }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('runtime HMAC comparison checks latest secret without exposing its value',async()=>{
  const f=fixture();
  const secret=Buffer.from(f.config.hmac,'utf8').toString('base64');
  const requests=[];
  const fetcher=async (url,init)=>{
    requests.push({url,headers:init.headers});
    if(url.startsWith('http://metadata.google.internal/')){
      return new Response(JSON.stringify({access_token:'fake-service-account-token'}));
    }
    if(url.includes('/versions/latest:access'))
      return new Response(JSON.stringify({payload:{data:secret}}));
    throw Error('UNKNOWN_REQUEST');
  };
  try{
    assert.equal(await runtimeHmacMatchesLatest(f.config,fetcher),true);
    assert.equal(requests.length,2);
    assert.ok(requests[1].headers.Authorization.startsWith('Bearer '));
    const modified={...f.config,hmac:'other-key-which-is-not-the-same'};
    assert.equal(await runtimeHmacMatchesLatest(modified,fetcher),false);
  }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
