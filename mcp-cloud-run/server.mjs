import express from 'express';
import {createGoogleAgentFlow,attachOriginalForm} from './google-agent-oauth.mjs';
import fs from 'node:fs';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { jwtVerify, createRemoteJWKSet, SignJWT, importPKCS8 } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const SCOPES=Object.freeze({read:'academic.read',grade:'academic.close_unit'});
const UUIDISH=/^[a-zA-Z0-9_-]{12,96}$/;
const GRADE_MODE='PUBLISHED_COURSEWORK_DRAFT_GRADE_ONLY';

function required(name,env=process.env){
  const value=String(env[name]||'').trim();
  if(!value)throw Error('MCP_CONFIG_REQUIRED: '+name);
  return value;
}
function validHttps(value,name){
  let u;
  try{u=new URL(value);}catch{throw Error('MCP_INVALID_URL: '+name);}
  if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)
    throw Error('MCP_INVALID_URL: '+name);
  return u;
}
export function loadConfig(env=process.env,contextPath=join(dirname(fileURLToPath(import.meta.url)),'context.json')){
  const publicUrl=required('MCP_PUBLIC_URL',env).replace(/\/$/,'');
  const authMode=String(env.MCP_AUTH_MODE||'oauth').trim().toLowerCase();
  if(authMode!=='oauth')throw Error('MCP_OAUTH_REQUIRED');
  const issuer=authMode==='oauth'?required('MCP_OAUTH_ISSUER',env):'';
  const jwksUrl=authMode==='oauth'?required('MCP_OAUTH_JWKS_URL',env):'';
  validHttps(publicUrl,'MCP_PUBLIC_URL');
  if(authMode==='oauth'){
    const issuerUrl=validHttps(issuer,'MCP_OAUTH_ISSUER');
    const jwks=validHttps(jwksUrl,'MCP_OAUTH_JWKS_URL');
    if(issuerUrl.origin!==jwks.origin)throw Error('MCP_JWKS_ISSUER_ORIGIN_MISMATCH');
  }
  if(new URL(publicUrl).pathname!=='/')throw Error('MCP_PUBLIC_URL_MUST_BE_ROOT');
  const allowed=authMode==='oauth'
    ?new Set(required('MCP_ALLOWED_SUBJECTS',env).split(',').map(x=>x.trim()).filter(Boolean))
    :new Set();
  if(authMode==='oauth'&&!allowed.size)throw Error('MCP_SUBJECT_ALLOWLIST_REQUIRED');
  const hmac=required('ACADEMIC_WRITE_HMAC_KEY',env);
  if(hmac.length<32)throw Error('MCP_HMAC_KEY_TOO_SHORT');
  const config=JSON.parse(fs.readFileSync(contextPath,'utf8'));
  const ctx=config.operationalContext;
  if(!ctx||Object.keys(ctx).sort().join(',')!==[
    'contractVersion','endpoint','manifestSha256','repository','source','workflow'
  ].sort().join(','))throw Error('MCP_CANONICAL_CONTEXT_INVALID');
  if(!/^[a-f0-9]{64}$/.test(ctx.manifestSha256)||ctx.contractVersion!=='1.1.0')
    throw Error('MCP_MANIFEST_INVALID');
  const upstream=validHttps(ctx.endpoint,'ACADEMIC_CANONICAL_WEBAPP');
  if(upstream.hostname!=='script.google.com'||!/^\/macros\/s\/[^/]+\/exec$/.test(upstream.pathname))
    throw Error('MCP_UPSTREAM_MUST_BE_CANONICAL_APPS_SCRIPT');
  if(!Array.isArray(config.courseIds)||!config.courseIds.length||
    !config.courseIds.every(x=>/^\d+$/.test(x)))throw Error('MCP_COURSE_REGISTRY_INVALID');
  const webAppAuthMode=String(env.GOOGLE_WEBAPP_AUTH_MODE||'legacy').trim();
  if(!['legacy','google_oauth'].includes(webAppAuthMode))throw Error('GOOGLE_WEBAPP_AUTH_MODE_INVALID');
  if(env.MCP_DEPLOY_COMMIT&&webAppAuthMode!=='legacy')
    throw Error('MCP_WEBAPP_DIRECT_HTTP_REQUIRED_IN_PRODUCTION');
  const academicTransport=String(env.ACADEMIC_UPSTREAM_TRANSPORT||'webapp').trim();
  if(!['webapp','script_api'].includes(academicTransport))
    throw Error('ACADEMIC_UPSTREAM_TRANSPORT_INVALID');
  if(env.MCP_DEPLOY_COMMIT&&academicTransport!=='webapp')
    throw Error('MCP_WEBAPP_ONLY_REQUIRED_IN_PRODUCTION');
  let googleOAuthUser=null;
  if(academicTransport==='script_api'){
    googleOAuthUser={
      clientId:required('GOOGLE_ACADEMIC_OAUTH_CLIENT_ID',env),
      clientSecret:required('GOOGLE_ACADEMIC_OAUTH_CLIENT_SECRET',env),
      refreshToken:required('GOOGLE_ACADEMIC_OAUTH_REFRESH_TOKEN',env),
      executionDeploymentId:required('GOOGLE_ACADEMIC_EXECUTION_DEPLOYMENT_ID',env)
    };
    if(!/^[A-Za-z0-9_-]{30,200}$/.test(googleOAuthUser.executionDeploymentId))
      throw Error('GOOGLE_ACADEMIC_EXECUTION_DEPLOYMENT_INVALID');
    if(!/^[0-9]+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(googleOAuthUser.clientId))
      throw Error('GOOGLE_ACADEMIC_OAUTH_CLIENT_ID_INVALID');
  }
  return {
    publicUrl,issuer,jwksUrl,allowedSubjects:allowed,hmac,authMode,webAppAuthMode,
    academicTransport,googleOAuthUser,
    googleAgent:env.GOOGLE_AGENT_CLIENT_SECRET?{clientId:required('GOOGLE_AGENT_CLIENT_ID',env),clientSecret:required('GOOGLE_AGENT_CLIENT_SECRET',env),redirectUri:required('GOOGLE_AGENT_REDIRECT_URI',env),teacherEmail:required('GOOGLE_AGENT_TEACHER_EMAIL',env)}:null,
    operationalContext:ctx,upstreamUrl:ctx.endpoint,
    courseIds:new Set(config.courseIds),port:Number(env.PORT||8080),
    releaseCommit:String(env.MCP_DEPLOY_COMMIT||'')
  };
}

export function signedClosureRequest(config,courseId,unidad,options={}){
  const id=String(courseId);
  if(!config.courseIds.has(id))throw Error('COURSE_NOT_REGISTERED');
  if(!Number.isSafeInteger(unidad)||unidad<1||unidad>50)
    throw Error('UNIT_NUMBER_INVALID');
  const {ponderaciones,modoActividades,examCourseWorkId,finalCourseWorkId}=options;
  if(ponderaciones!==undefined){
    const w=ponderaciones;
    if(!w||![w.examen,w.actividades].every(x=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=100)||Math.abs(w.examen+w.actividades-100)>1e-6)
      throw Error('UNIT_GRADING_INVALID_WEIGHTS');
  }
  if(modoActividades!==undefined&&!['CALCULAR','COMPLETO'].includes(modoActividades))
    throw Error('UNIT_GRADING_INVALID_ACTIVITY_MODE');
  for(const id of [examCourseWorkId,finalCourseWorkId])if(id!==undefined&&!/^\d+$/.test(id))throw Error('UNIT_CLOSURE_ID_INVALID');
  const title='Calificación Unidad '+unidad;
  const requestId='grade_'+id+'_'+unidad+'_'+randomBytes(12).toString('hex');
  if(!UUIDISH.test(requestId))throw Error('MCP_REQUEST_ID_INVALID');
  const unsigned={
    action:'uaqExecutor',operation:'cerrarUnidad',courseId:id,
    title,requestId,
    params:{titulo:title,title,unidad:'Unidad '+unidad,modo:GRADE_MODE,
      ...(ponderaciones===undefined?{}:{ponderaciones:{examen:ponderaciones.examen,actividades:ponderaciones.actividades}}),
      ...(modoActividades===undefined?{}:{modoActividades}),
      ...(examCourseWorkId===undefined?{}:{examCourseWorkId}),
      ...(finalCourseWorkId===undefined?{}:{finalCourseWorkId})},
    operationalContext:config.operationalContext
  };
  const timestamp=Date.now();
  const nonce=randomBytes(24).toString('base64url');
  const signature=createHmac('sha256',config.hmac).update(JSON.stringify(unsigned)).digest('hex');
  return {...unsigned,auth:{timestamp,nonce,signature}};
}

/**
 * The MCP only transports minimal requests. Academic rules, student evidence,
 * grading and idempotency are exclusively implemented by the canonical WebApp.
 */
export function signedAcademicRequest(config, operation, courseId, title, params, requestId) {
  const id=String(courseId);
  const allowed=new Set(['actividad','tarea','practica','quiz','examen','material','clase','quizAsistencia']);
  if(!allowed.has(operation))throw Error('OPERATION_NOT_ALLOWED');
  if(!config.courseIds.has(id))throw Error('COURSE_NOT_REGISTERED');
  if(typeof title!=='string'||!title.trim()||title.length>250)throw Error('TITLE_INVALID');
  if(!UUIDISH.test(String(requestId)))throw Error('REQUEST_ID_INVALID');
  if(!params||typeof params!=='object'||Array.isArray(params))throw Error('PARAMS_INVALID');
  if('assignedGrade' in params||'state' in params&&params.state!=='DRAFT')
    throw Error('DRAFT_ONLY_REQUIRED');
  const unsigned={
    action:'uaqExecutor',operation,courseId:id,title:title.trim(),requestId,
    params:{...params,title:title.trim(),state:'DRAFT'},
    operationalContext:config.operationalContext
  };
  const timestamp=Date.now(),nonce=randomBytes(24).toString('base64url');
  const signature=createHmac('sha256',config.hmac).update(JSON.stringify(unsigned)).digest('hex');
  return {...unsigned,auth:{timestamp,nonce,signature}};
}
export function signedHmacProbe(config){
  // Domain-separated key-equivalence proof; never transmits any secret or key digest.
  // A distinct proof distinguishes mismatched keys from JSON encoding drift.
  const challenge=randomBytes(16).toString('hex');
  const proof=createHmac('sha256',config.hmac)
    .update('academic-hmac-key-equivalence:'+challenge).digest('hex');
  const unsigned={
    action:'diagnosticarFirma',
    requestId:'probe_'+randomBytes(18).toString('hex'),
    operationalContext:config.operationalContext,
    diagnostic:{challenge,proof}
  };
  const timestamp=Date.now(),nonce=randomBytes(24).toString('base64url');
  const signature=createHmac('sha256',config.hmac)
    .update(JSON.stringify(unsigned)).digest('hex');
  return {...unsigned,auth:{timestamp,nonce,signature}};
}

export function signedAcademicReadRequest(config,action,courseId,options={}){
  if(!['diagnosticarClase','auditarIdentidadClassroom'].includes(action))
    throw Error('ACADEMIC_READ_ACTION_INVALID');
  if(!config.courseIds.has(String(courseId)))throw Error('COURSE_NOT_REGISTERED');
  const unsigned={
    action,courseId:String(courseId),
    requestId:'read_'+randomBytes(18).toString('hex'),
    ...options,operationalContext:config.operationalContext
  };
  const timestamp=Date.now(),nonce=randomBytes(24).toString('base64url');
  const signature=createHmac('sha256',config.hmac)
    .update(JSON.stringify(unsigned)).digest('hex');
  return {...unsigned,auth:{timestamp,nonce,signature}};
}
export function signedSubmissionRequest(config, action, courseId, courseWorkId, params, requestId) {
  const actions=new Set(['listarEntregasEvaluables','leerEvidenciaEntrega','guardarEvaluacionDraft','importarCalificacionesForms','registrarCalificacionesCalculadasDraft']);
  if(!actions.has(action))throw Error('SUBMISSION_ACTION_INVALID');
  if(!config.courseIds.has(String(courseId)))throw Error('COURSE_NOT_REGISTERED');
  if(!/^\d+$/.test(String(courseWorkId)))throw Error('COURSEWORK_ID_INVALID');
  const payload={...(params||{}),courseWorkId:String(courseWorkId)};
  if(action==='guardarEvaluacionDraft'){
    if(!UUIDISH.test(String(requestId)))throw Error('REQUEST_ID_INVALID');
    if(!Number.isFinite(payload.grade)||payload.grade<0||payload.grade>100)
      throw Error('GRADE_INVALID');
    if('assignedGrade' in payload)throw Error('DRAFT_ONLY_REQUIRED');
  }
  // Apps Script authenticates every signed submission call, including reads,
  // and requires a valid requestId. Read calls do not reserve write receipts.
  const correlationId=requestId||('read_'+randomBytes(18).toString('hex'));
  if(!UUIDISH.test(String(correlationId)))throw Error('REQUEST_ID_INVALID');
  const unsigned={
    action,courseId:String(courseId),requestId:correlationId,params:payload,
    operationalContext:config.operationalContext
  };
  const timestamp=Date.now(),nonce=randomBytes(24).toString('base64url');
  const signature=createHmac('sha256',config.hmac).update(JSON.stringify(unsigned)).digest('hex');
  return {...unsigned,auth:{timestamp,nonce,signature}};
}

export function signedCourseClosureRequest(config,courseId,unidades,ponderaciones,options={}){
  const id=String(courseId);
  if(!config.courseIds.has(id))throw Error('COURSE_NOT_REGISTERED');
  if(!Array.isArray(unidades)||!unidades.length||unidades.some(n=>!Number.isSafeInteger(n)||n<1||n>50)||
     new Set(unidades).size!==unidades.length)throw Error('UNITS_INVALID');
  const {additionalCourseWorkIds,finalCourseWorkId}=options;
  const extra=additionalCourseWorkIds===undefined?[]:additionalCourseWorkIds;
  if(!Array.isArray(extra)||extra.some(x=>typeof x!=='string'||!/^\d+$/.test(x))||
     new Set(extra).size!==extra.length||(finalCourseWorkId!==undefined&&!/^\d+$/.test(finalCourseWorkId))||
     (extra.length&&!finalCourseWorkId)||extra.includes(finalCourseWorkId))
    throw Error('COURSE_CLOSE_EXPLICIT_IDS_INVALID');
  if(ponderaciones!==undefined&&(!Array.isArray(ponderaciones)||ponderaciones.length!==unidades.length+extra.length||
    ponderaciones.some(x=>typeof x!=='number'||!Number.isFinite(x)||x<0)||
    Math.abs(ponderaciones.reduce((a,b)=>a+b,0)-100)>1e-6))
    throw Error('COURSE_WEIGHTS_INVALID');
  const title='Calificación Final del Curso';
  const requestId='course_'+id+'_'+randomBytes(12).toString('hex');
  const unsigned={
    action:'uaqExecutor',operation:'cerrarMateria',courseId:id,title,requestId,
    params:{titulo:title,title,modo:GRADE_MODE,unidades,
      ...(ponderaciones===undefined?{}:{ponderaciones}),
      ...(additionalCourseWorkIds===undefined?{}:{additionalCourseWorkIds}),
      ...(finalCourseWorkId===undefined?{}:{finalCourseWorkId})},
    operationalContext:config.operationalContext
  };
  const timestamp=Date.now(),nonce=randomBytes(24).toString('base64url');
  return {...unsigned,auth:{timestamp,nonce,
    signature:createHmac('sha256',config.hmac).update(JSON.stringify(unsigned)).digest('hex')}};
}

// Diagnostic contract: public, bounded and safe for MCP tools and Cloud Logging.
// Never include request bodies, response bodies, raw URLs, tokens or student data.
const SAFE_DIAG_TOKEN=/^[A-Z][A-Z0-9_]{2,79}$/;
function safeDiagnosticToken(value,fallback){
  const token=String(value||'');
  return SAFE_DIAG_TOKEN.test(token)?token:fallback;
}
function safeRequestHint(body){
  const id=String(body?.requestId||'');
  return /^[A-Za-z0-9_-]{12,96}$/.test(id)?id.slice(-12):null;
}
function webAppResponseHop(response){
  // fetch follows Google's redirect. Only the hostname class is retained.
  try{
    const hostname=new URL(response.url).hostname.toLowerCase();
    if(hostname==='script.google.com')return 'APPS_SCRIPT_WEBAPP_ENTRY';
    if(hostname==='script.googleusercontent.com'||hostname.endsWith('.script.googleusercontent.com'))
      return 'APPS_SCRIPT_RESPONSE_REDIRECT';
    if(hostname==='accounts.google.com')return 'GOOGLE_LOGIN_REDIRECT';
    return 'UNEXPECTED_HTTP_DESTINATION';
  }catch{return response?.redirected?'WEBAPP_REDIRECT_UNKNOWN':'WEBAPP_HTTP_GATE_UNKNOWN';}
}
function diagnosticError(errorCode,fields={}){
  const error=new Error(errorCode);
  error.publicDiagnostic={errorCode,...fields};
  return error;
}
export function diagnosticPayload(error){
  const raw=String(error?.message||error||'UNKNOWN');
  const match=raw.match(/^([A-Z][A-Z0-9_]{2,79})(?::\s*(\d{3}|[A-Z][A-Z0-9_]{2,79}))?$/);
  const explicit=error?.publicDiagnostic||{};
  const errorCode=safeDiagnosticToken(explicit.errorCode||match?.[1],'MCP_INTERNAL_FAILURE');
  const httpStatus=Number(explicit.httpStatus||match?.[2]||0);
  const fallbackHop=/^(MCP_CONFIG_|MCP_INVALID_URL|MCP_MANIFEST_|MCP_CANONICAL_CONTEXT_|MCP_HMAC_)/.test(errorCode)?'MCP_STARTUP_CONFIG':
    /^(WRITE_AUTH_REQUIRED|INSUFFICIENT_SCOPE|STUDENT_DATA_REQUIRES_AUTH|STUDENT_GRADES_REQUIRE_AUTH)/.test(errorCode)?'MCP_TOOL_AUTHORIZATION':
    /^GITHUB_APP_CREDENTIALS/.test(errorCode)?'GITHUB_APP_CONFIG':
    /^GITHUB_APP_TOKEN/.test(errorCode)?'GITHUB_APP_TOKEN_EXCHANGE':
    /^GITHUB_ACTIONS_/.test(errorCode)?'GITHUB_ACTIONS_API':
    /^GITHUB_/.test(errorCode)?'GITHUB_APP':
    /^CLOUD_RUN_/.test(errorCode)?'CLOUD_RUN_ADMIN_API':
    /^GCP_METADATA_/.test(errorCode)?'CLOUD_RUN_METADATA_SERVER':
    /^SECRET_MANAGER_/.test(errorCode)?'GOOGLE_SECRET_MANAGER':
    /^(ACADEMIC_HMAC_|APPS_SCRIPT_HMAC_|CLOUD_RUN_HMAC_)/.test(errorCode)?'MCP_TO_APPS_SCRIPT_HMAC':
    'MCP_ADAPTER';
  const source=Array.isArray(explicit.sourceLocation)
    ?explicit.sourceLocation.filter(x=>/^[A-Za-z_$][\w.$]{0,79}$/.test(String(x))).slice(0,3):[];
  const data={
    ok:false,
    errorCode,
    failedAt:safeDiagnosticToken(explicit.failedAt,fallbackHop),
    phase:safeDiagnosticToken(explicit.phase,
      fallbackHop==='MCP_STARTUP_CONFIG'?'CONFIG_VALIDATION':
      fallbackHop==='MCP_TOOL_AUTHORIZATION'?'TOOL_AUTHORIZATION':'OPERATION'),
    diagnosticId:/^[a-f0-9]{16}$/.test(String(explicit.diagnosticId||''))
      ?explicit.diagnosticId:randomBytes(8).toString('hex')
  };
  const configKey=raw.match(/^MCP_CONFIG_REQUIRED:\s*(MCP_[A-Z0-9_]+|ACADEMIC_WRITE_HMAC_KEY)$/)?.[1];
  if(configKey)data.configKey=configKey; // name only, never value
  if(httpStatus>=100&&httpStatus<=599)data.httpStatus=httpStatus;
  if(explicit.wasRedirected===true)data.wasRedirected=true;
  if(['HTML','JSON','OTHER'].includes(explicit.responseType))data.responseType=explicit.responseType;
  if(/^[A-Za-z0-9_-]{1,50}$/.test(String(explicit.operation||'')))data.operation=explicit.operation;
  if(/^[A-Za-z0-9_-]{1,12}$/.test(String(explicit.requestIdHint||'')))
    data.requestIdHint=explicit.requestIdHint;
  if(source.length)data.sourceLocation=source;
  if(['GOOGLE_APPS_SCRIPT','GOOGLE_CLASSROOM','GOOGLE_DRIVE','GOOGLE_FORMS','GOOGLE_CALENDAR','GOOGLE_SHEETS','GOOGLE_DOCS','EXTERNAL_HTTP','AUTH0','GITHUB','GOOGLE_CLOUD_RUN'].includes(explicit.provider))
    data.provider=explicit.provider;
  // Distinguishes an HTTP gate failure from an Apps Script HMAC failure.
  if(errorCode.startsWith('UPSTREAM_HTTP_'))data.nextCheck='CHECK_WEBAPP_HTTP_ACCESS_AND_REDIRECT';
  else if(/^(ACADEMIC_HMAC_|APPS_SCRIPT_HMAC_|CLOUD_RUN_HMAC_)/.test(errorCode))data.nextCheck='CHECK_HMAC_EQUIVALENCE';
  else if(errorCode==='GITHUB_APP_CREDENTIALS_NOT_CONFIGURED')data.nextCheck='CHECK_OPTIONAL_GITHUB_APP_SETTINGS';
  else if(errorCode==='GOOGLE_USER_OAUTH_REFRESH_INVALID_GRANT')
    data.nextCheck='REAUTHORIZE_GOOGLE_REFRESH_TOKEN';
  else if(errorCode==='GOOGLE_USER_OAUTH_REFRESH_INVALID_CLIENT')
    data.nextCheck='VERIFY_GOOGLE_OAUTH_CLIENT_ID_SECRET_PAIR';
  else if(errorCode==='GOOGLE_USER_OAUTH_REFRESH_UNAUTHORIZED_CLIENT')
    data.nextCheck='VERIFY_GOOGLE_OAUTH_CLIENT_CONFIGURATION';
  else if(errorCode==='MCP_INTERNAL_FAILURE')data.nextCheck='CHECK_CLOUD_RUN_DIAGNOSTIC_ID';
  return data;
}
// Google identity is obtained at runtime from the existing Cloud Run service
// account. Never persist or print access tokens. Auth0 tokens are NOT Google
// OAuth tokens and must never be forwarded to script.google.com.
export async function googleWebAppOAuthToken(fetcher=fetch){
  const metadata='http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
  const url=metadata+'?scopes='+encodeURIComponent('https://www.googleapis.com/auth/drive.readonly');
  let response;
  try{response=await fetcher(url,{
    headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(10000)
  });}catch{throw diagnosticError('GOOGLE_WEBAPP_OAUTH_TOKEN_FETCH_FAILED',{
    failedAt:'CLOUD_RUN_METADATA_SERVER',phase:'GOOGLE_OAUTH_TOKEN'
  });}
  if(!response.ok)throw diagnosticError('GOOGLE_WEBAPP_OAUTH_TOKEN_HTTP_'+response.status,{
    failedAt:'CLOUD_RUN_METADATA_SERVER',phase:'GOOGLE_OAUTH_TOKEN',
    httpStatus:response.status
  });
  let value;
  try{value=await response.json();}catch{
    throw diagnosticError('GOOGLE_WEBAPP_OAUTH_TOKEN_INVALID',{
      failedAt:'CLOUD_RUN_METADATA_SERVER',phase:'GOOGLE_OAUTH_TOKEN'
    });
  }
  if(!value?.access_token||typeof value.access_token!=='string')
    throw diagnosticError('GOOGLE_WEBAPP_OAUTH_TOKEN_MISSING',{
      failedAt:'CLOUD_RUN_METADATA_SERVER',phase:'GOOGLE_OAUTH_TOKEN'
    });
  return value.access_token;
}
// Official Google Apps Script Execution API. Unlike restricted WebApps,
// scripts.run accepts a correctly scoped *user* OAuth token (not service accounts).
// Never log tokens, token responses, Google error messages, input bodies or grades.
export async function callScriptApi(config,body,fetcher=fetch){
  const ctx={operation:String(body?.operation||body?.action||'').slice(0,50),
    requestIdHint:safeRequestHint(body),provider:'GOOGLE_APPS_SCRIPT'};
  const auth=config.googleOAuthUser;
  if(!auth?.clientId||!auth.clientSecret||!auth.refreshToken||!auth.executionDeploymentId)
    throw diagnosticError('GOOGLE_USER_OAUTH_CONFIG_REQUIRED',{
      ...ctx,failedAt:'CLOUD_RUN_SECRET_CONFIG',phase:'CONFIG_VALIDATION'
    });
  let refresh;
  try{
    refresh=await fetcher('https://oauth2.googleapis.com/token',{
      method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
      // UI-created Secret Manager versions sometimes contain a trailing newline.
      // Normalize surrounding whitespace in memory only; never print values.
      body:new URLSearchParams({client_id:auth.clientId.trim(),
        client_secret:auth.clientSecret.trim(),
        refresh_token:auth.refreshToken.trim(),grant_type:'refresh_token'}),
      signal:AbortSignal.timeout(15000)
    });
  }catch{
    throw diagnosticError('GOOGLE_USER_OAUTH_REFRESH_TRANSPORT_FAILED',{
      ...ctx,failedAt:'GOOGLE_OAUTH_TOKEN_ENDPOINT',phase:'TOKEN_REFRESH'
    });
  }
  if(!refresh.ok){
    // Google's RFC 6749 error code is safe to expose; error_description,
    // response URL, raw body, client ID and refresh token are NEVER logged.
    let oauthCode='UNKNOWN';
    try{
      const payload=await refresh.json();
      const candidate=String(payload?.error||'').toUpperCase();
      if(['INVALID_GRANT','INVALID_CLIENT','UNAUTHORIZED_CLIENT',
          'INVALID_REQUEST','UNSUPPORTED_GRANT_TYPE','ACCESS_DENIED',
          'TEMPORARILY_UNAVAILABLE'].includes(candidate))oauthCode=candidate;
    }catch{}
    throw diagnosticError('GOOGLE_USER_OAUTH_REFRESH_'+oauthCode,{
      ...ctx,failedAt:'GOOGLE_OAUTH_TOKEN_ENDPOINT',phase:'TOKEN_REFRESH',
      httpStatus:refresh.status
    });
  }
  let token;
  try{token=await refresh.json();}catch{
    throw diagnosticError('GOOGLE_USER_OAUTH_REFRESH_BAD_JSON',{
      ...ctx,failedAt:'GOOGLE_OAUTH_TOKEN_ENDPOINT',phase:'RESPONSE_DECODE'
    });
  }
  if(typeof token?.access_token!=='string'||token.access_token.length<12)
    throw diagnosticError('GOOGLE_USER_OAUTH_REFRESH_NO_TOKEN',{
      ...ctx,failedAt:'GOOGLE_OAUTH_TOKEN_ENDPOINT',phase:'TOKEN_REFRESH'
    });
  let response;
  try{
    response=await fetcher('https://script.googleapis.com/v1/scripts/'+
      encodeURIComponent(auth.executionDeploymentId)+':run',{
      method:'POST',headers:{'content-type':'application/json',
        Authorization:'Bearer '+token.access_token},
      body:JSON.stringify({function:'ejecutarServicioAcademicoApi',parameters:[body]}),
      signal:AbortSignal.timeout(180000)
    });
  }catch{
    throw diagnosticError('APPS_SCRIPT_EXECUTION_API_TRANSPORT_FAILED',{
      ...ctx,failedAt:'APPS_SCRIPT_EXECUTION_API',phase:'NETWORK_TRANSPORT'
    });
  }
  if(!response.ok)throw diagnosticError('APPS_SCRIPT_EXECUTION_API_HTTP_'+response.status,{
    ...ctx,failedAt:'APPS_SCRIPT_EXECUTION_API',phase:'GOOGLE_API_RESPONSE',
    httpStatus:response.status
  });
  let execution;
  try{execution=await response.json();}catch{
    throw diagnosticError('APPS_SCRIPT_EXECUTION_API_BAD_JSON',{
      ...ctx,failedAt:'APPS_SCRIPT_EXECUTION_API',phase:'RESPONSE_DECODE'
    });
  }
  if(execution?.error)
    throw diagnosticError('APPS_SCRIPT_EXECUTION_API_RUNTIME_ERROR',{
      ...ctx,failedAt:'APPS_SCRIPT_EXECUTION_API',phase:'REMOTE_EXECUTION'
    });
  const data=execution?.response?.result;
  if(!data||typeof data!=='object')
    throw diagnosticError('APPS_SCRIPT_EXECUTION_API_EMPTY_RESULT',{
      ...ctx,failedAt:'APPS_SCRIPT_EXECUTION_API',phase:'RESPONSE_DECODE'
    });
  if(data.ok!==true){
    const details=data?.errorDetails||{};
    throw diagnosticError(safeDiagnosticToken(data.errorCode,'UPSTREAM_REJECTED'),{
      ...ctx,failedAt:safeDiagnosticToken(details.failedAt,'APPS_SCRIPT_EXECUTION'),
      phase:safeDiagnosticToken(details.stage,'APPS_SCRIPT_HANDLER'),
      sourceLocation:details.sourceLocation
    });
  }
  return data;
}
export async function callWebApp(config,body,fetcher=fetch){
  if(config.academicTransport==='script_api')
    return await callScriptApi(config,body,fetcher);
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),180000);
  const context={operation:String(body?.operation||body?.action||'').slice(0,50),
    requestIdHint:safeRequestHint(body),provider:'GOOGLE_APPS_SCRIPT'};
  try{
    let response;
    try{
      const accessToken=config.webAppAuthMode==='google_oauth'
        ?await googleWebAppOAuthToken(fetcher):null;
      response=await fetcher(config.upstreamUrl,{
        method:'POST',redirect:'follow',
        headers:{'content-type':'text/plain;charset=utf-8',
          ...(accessToken?{Authorization:'Bearer '+accessToken}:{})},
        body:JSON.stringify(body),signal:controller.signal
      });
    }catch(err){
      if(err?.publicDiagnostic)throw err;
      const timeoutError=err?.name==='AbortError'||err?.name==='TimeoutError';
      throw diagnosticError(timeoutError?'WEBAPP_TRANSPORT_TIMEOUT':'WEBAPP_TRANSPORT_FAILURE',{
        ...context,failedAt:'MCP_TO_APPS_SCRIPT_WEBAPP',phase:timeoutError?'TIMEOUT':'NETWORK_TRANSPORT'
      });
    }
    if(!response.ok){
      throw diagnosticError('UPSTREAM_HTTP_'+response.status,{
        ...context,failedAt:webAppResponseHop(response),
        phase:'GOOGLE_HTTP_RESPONSE',httpStatus:response.status,
        wasRedirected:response.redirected===true
      });
    }
    let raw;
    try{raw=await response.text();}
    catch{throw diagnosticError('WEBAPP_RESPONSE_READ_FAILED',{
      ...context,failedAt:'APPS_SCRIPT_RESPONSE',phase:'BODY_READ'
    });}
    if(raw.length>1024*1024)throw diagnosticError('UPSTREAM_RESPONSE_TOO_LARGE',{
      ...context,failedAt:'APPS_SCRIPT_RESPONSE',phase:'RESPONSE_SIZE'
    });
    let result;
    try{result=JSON.parse(raw);}catch{
      const contentType=String(response.headers?.get?.('content-type')||'').toLowerCase();
      throw diagnosticError('UPSTREAM_NON_JSON',{
        ...context,failedAt:webAppResponseHop(response),phase:'RESPONSE_DECODE',
        responseType:contentType.includes('html')?'HTML':'OTHER'
      });
    }
    if(!result||result.ok!==true){
      let code=String(result?.errorCode||'UPSTREAM_REJECTED');
      if(code==='ACADEMIC_CONTEXT_MISMATCH'&&Array.isArray(result?.errorDetails?.mismatchFields)){
        const keys=result.errorDetails.mismatchFields.filter(k=>
          /^(source|contractVersion|manifestSha256|repository|workflow|endpoint)$/.test(k));
        if(keys.length)code='ACADEMIC_CONTEXT_MISMATCH_'+keys.map(k=>
          k.replace(/([a-z])([A-Z])/g,'$1_$2').toUpperCase()).join('_');
      }
      const details=result?.errorDetails||{};
      throw diagnosticError(safeDiagnosticToken(code,'UPSTREAM_REJECTED'),{
        ...context,
        failedAt:safeDiagnosticToken(details.failedAt,'APPS_SCRIPT_EXECUTION'),
        phase:safeDiagnosticToken(details.stage,'APPS_SCRIPT_HANDLER'),
        sourceLocation:details.sourceLocation
      });
    }
    return result;
  }finally{clearTimeout(timeout);}
}

// Read-only runtime check; no secret values, hashes or fingerprints are returned.
export async function runtimeHmacMatchesLatest(config,fetcher=fetch){
  const metadata='http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
  const tokenResp=await fetcher(metadata,{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(8000)});
  if(!tokenResp.ok)throw Error('GCP_METADATA_TOKEN_UNAVAILABLE');
  const token=await tokenResp.json();
  if(!token.access_token)throw Error('GCP_METADATA_TOKEN_INVALID');
  const url='https://secretmanager.googleapis.com/v1/projects/classroom-mcp-512122/secrets/academic-write-hmac/versions/latest:access';
  const res=await fetcher(url,{
    headers:{Authorization:'Bearer '+token.access_token},signal:AbortSignal.timeout(12000)
  });
  if(!res.ok)throw Error('SECRET_MANAGER_LATEST_ACCESS_FAILED');
  const data=await res.json();
  if(typeof data.payload?.data!=='string')throw Error('SECRET_MANAGER_PAYLOAD_MISSING');
  const latest=Buffer.from(data.payload.data,'base64');
  const current=Buffer.from(config.hmac,'utf8');
  // Match Apps Script's and the MCP's whitespace normalization.
  const normalized=Buffer.from(latest.toString('utf8').trim(),'utf8');
  return current.length===normalized.length && timingSafeEqual(current,normalized);
}

// Google Cloud Run API read-only diagnosis using attached workload identity.
// Metadata-server token is scoped to Google APIs; it is never sent to ChatGPT.
export async function describeCloudRunDeployment({fetcher=fetch,env=process.env}={}){
  const project='classroom-mcp-512122',location='us-central1',service='academic-classroom-mcp-oauth';
  const metadata='http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
  const tokenResponse=await fetcher(metadata,{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(8000)});
  if(!tokenResponse.ok)throw Error('GCP_METADATA_TOKEN_UNAVAILABLE: '+tokenResponse.status);
  const token=await tokenResponse.json();
  if(!token.access_token)throw Error('GCP_METADATA_TOKEN_INVALID');
  const base='https://run.googleapis.com/v2/projects/'+project+'/locations/'+location;
  const headers={Authorization:'Bearer '+token.access_token};
  const result=await fetcher(base+'/services/'+service,{headers,signal:AbortSignal.timeout(12000)});
  if(!result.ok)throw Error('CLOUD_RUN_VIEWER_ACCESS_OR_API_ERROR: '+result.status);
  const data=await result.json();
  const traffic=await Promise.all((data.trafficStatuses||data.traffic||[]).map(async t=>{
    const revision=t.revision||null;
    let image=null,imageDigest=null,revisionCommit=null;
    if(revision){
      if(!/^academic-classroom-mcp-oauth-[a-zA-Z0-9-]+$/.test(revision))
        throw Error('CLOUD_RUN_REVISION_NAME_INVALID');
      const revisionResponse=await fetcher(base+'/services/'+service+'/revisions/'+revision,
        {headers,signal:AbortSignal.timeout(12000)});
      if(!revisionResponse.ok)throw Error('CLOUD_RUN_REVISION_READ_FAILED: '+revisionResponse.status);
      const details=await revisionResponse.json();
      image=details.containers?.[0]?.image||null;
      imageDigest=details.containers?.[0]?.imageDigest||null;
      revisionCommit=details.labels?.['github-commit']||null;
    }
    return {revision,percent:Number(t.percent||0),type:t.type||null,image,imageDigest,revisionCommit};
  }));
  return {
    project,location,service,
    latestCreatedRevision:data.latestCreatedRevision||null,
    latestReadyRevision:data.latestReadyRevision||null,
    traffic,
    deploymentCommit:env.MCP_DEPLOY_COMMIT||null,
    expectedRuntimeImage:data.template?.containers?.[0]?.image||null,
    serviceReady:(data.conditions||[]).filter(x=>x.type==='Ready').map(x=>x.state||x.status),
    verifiedVia:'Cloud Run Admin API v2 with runtime service account'
  };
}


const GITHUB_OWNER='witchet43',GITHUB_REPO='Automatizacion-clases-jv';
const GITHUB_WORKFLOW='deploy-cloud-run-mcp.yml';
export async function githubActionsCall(kind,{runId,confirmar}={}, {fetcher=fetch,env=process.env}={}){
  const appId=String(env.GITHUB_APP_ID||'').trim();
  const installationId=String(env.GITHUB_APP_INSTALLATION_ID||'').trim();
  const pem=String(env.GITHUB_APP_PRIVATE_KEY||'').replace(/\\n/g,'\n');
  if(!/^\d+$/.test(appId)||!/^\d+$/.test(installationId)||!pem.includes('BEGIN PRIVATE KEY'))
    throw Error('GITHUB_APP_CREDENTIALS_NOT_CONFIGURED');
  const key=await importPKCS8(pem,'RS256');
  const now=Math.floor(Date.now()/1000);
  const jwt=await new SignJWT({iss:appId}).setProtectedHeader({alg:'RS256'})
    .setIssuedAt(now-30).setExpirationTime(now+540).sign(key);
  const headers={Authorization:'Bearer '+jwt,Accept:'application/vnd.github+json',
    'X-GitHub-Api-Version':'2022-11-28'};
  const root='https://api.github.com';
  const install=await fetcher(root+'/app/installations/'+installationId+'/access_tokens',{
    method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({repositories:[GITHUB_REPO],permissions:{actions:kind==='dispatch'?'write':'read'}}),
    signal:AbortSignal.timeout(12000)
  });
  if(!install.ok)throw Error('GITHUB_APP_TOKEN_FAILED: '+install.status);
  const credentials=await install.json();
  if(!credentials.token)throw Error('GITHUB_APP_TOKEN_MISSING');
  const auth={Authorization:'Bearer '+credentials.token,Accept:'application/vnd.github+json',
    'X-GitHub-Api-Version':'2022-11-28'};
  const base=root+'/repos/'+GITHUB_OWNER+'/'+GITHUB_REPO+'/actions';
  let url,opts={headers:auth,signal:AbortSignal.timeout(15000)};
  if(kind==='dispatch'){
    if(confirmar!==true)throw Error('DEPLOY_CONFIRMATION_REQUIRED');
    url=base+'/workflows/'+GITHUB_WORKFLOW+'/dispatches';
    opts={...opts,method:'POST',headers:{...auth,'Content-Type':'application/json'},
      body:JSON.stringify({ref:'main',inputs:{confirm_deploy:true}})};
  }else if(kind==='runs'){
    url=base+'/workflows/'+GITHUB_WORKFLOW+'/runs?per_page=20';
  }else if(kind==='run'){
    if(!Number.isSafeInteger(runId)||runId<1)throw Error('WORKFLOW_RUN_ID_INVALID');
    url=base+'/runs/'+runId;
  }else throw Error('GITHUB_ACTIONS_OPERATION_INVALID');
  const resp=await fetcher(url,opts);
  if(!resp.ok)throw Error('GITHUB_ACTIONS_API_FAILED: '+resp.status);
  if(kind==='dispatch')return {ok:true,accepted:true,workflow:GITHUB_WORKFLOW,ref:'main',executionId:null,
    note:'GitHub accepts dispatch asynchronously; query recent runs to identify its execution.'};
  const data=await resp.json();
  const scrub=r=>({id:r.id,status:r.status,conclusion:r.conclusion,headSha:r.head_sha,
    createdAt:r.created_at,updatedAt:r.updated_at,url:r.html_url,runAttempt:r.run_attempt});
  return kind==='runs'?{ok:true,workflow:GITHUB_WORKFLOW,runs:(data.workflow_runs||[]).map(scrub)}:
    {ok:true,run:scrub(data)};
}

function toolOk(payload){return {content:[{type:'text',text:JSON.stringify(payload)}]};}
function toolFail(error){
  const diagnostic=diagnosticPayload(error);
  console.error('MCP_CHAIN_DIAGNOSTIC '+JSON.stringify(diagnostic));
  return {isError:true,content:[{type:'text',text:JSON.stringify(diagnostic)}]};
}

export async function verifyBearer(config,header,scope,jwks=undefined){
  if(typeof header!=='string'||!/^Bearer [^\s]+$/.test(header))
    throw Error('AUTH_REQUIRED');
  const token=header.slice(7);
  const keys=jwks||createRemoteJWKSet(new URL(config.jwksUrl));
  const {payload}=await jwtVerify(token,keys,{
    issuer:config.issuer,audience:config.publicUrl,algorithms:['RS256'],
    clockTolerance:30
  });
  if(!payload.sub||!config.allowedSubjects.has(String(payload.sub)))
    throw Error('SUBJECT_NOT_ALLOWED');
  const scopes=new Set(String(payload.scope||'').split(/\s+/).filter(Boolean));
  if(!scopes.has(scope))throw Error('INSUFFICIENT_SCOPE');
  return {subject:String(payload.sub),scopes};
}
function challenge(config,scope,error='invalid_token'){
  const metadata=config.publicUrl+'/.well-known/oauth-protected-resource';
  return 'Bearer resource_metadata="'+metadata+'", scope="'+scope+
    '", error="'+error+'", error_description="Authorize academic access"';
}
// Public read tools may receive either a read-only identity or an authenticated
// owner with the stronger grading scope. Private student data still requires
// the explicit academic.read scope and a verified OAuth subject.
function mayUsePublicReadTool(identity){
  return identity.scopes.has(SCOPES.read)||identity.scopes.has(SCOPES.grade);
}
function buildServer(config,identity,fetcher){
  // Explicit tool-level policies are required for mixed authentication: an absent
  // securitySchemes array inherits the server's OAuth policy in ChatGPT.
  const readSecurity={securitySchemes:[{type:'oauth2',scopes:[SCOPES.read]}]};
  const privateReadSecurity={securitySchemes:[{type:'oauth2',scopes:[SCOPES.read]}]};
  const gradeSecurity={securitySchemes:[{type:'oauth2',scopes:[SCOPES.grade]}]};
  const server=new McpServer({name:'classroom-academic-gateway',version:'1.0.0'});
  server.registerTool('gateway_status',{
    title:'Estado del Gateway académico',
    description:'Estado local, o prueba HMAC firmada de solo lectura contra Apps Script cuando verificarFirma=true; nunca modifica Classroom.',
    inputSchema:{verificarFirma:z.boolean().optional()},...readSecurity,
    annotations:{readOnlyHint:true}
  },async({verificarFirma=false})=>{
    if(!mayUsePublicReadTool(identity))return toolFail(Error('INSUFFICIENT_SCOPE'));
    const status={configured:true,transport:'STREAMABLE_HTTP_OAUTH',
      service:'ACADEMIC_CLASSROOM_CANONICAL_MCP',writesThrough:'SIGNED_WEBAPP_ONLY',
      siteEdited:false,secretExposed:false,manifestSha256:config.operationalContext.manifestSha256,
      contextVersion:config.operationalContext.contractVersion,contextFields:config.operationalContext};
    if(!verificarFirma)return toolOk(status);
    try{
      const data=await callWebApp(config,signedHmacProbe(config),fetcher);
      if(data.signatureAccepted!==true){
        let runtimeMatchesLatest=null;
        if(data.keyEquivalent===false){
          runtimeMatchesLatest=await runtimeHmacMatchesLatest(config,fetcher).catch(()=>null);
        }
        throw Error(data.keyEquivalent===false
          ?(runtimeMatchesLatest===true?'APPS_SCRIPT_HMAC_DIFFERS_FROM_SECRET_MANAGER'
            :runtimeMatchesLatest===false?'CLOUD_RUN_HMAC_DIFFERS_FROM_SECRET_MANAGER'
            :'ACADEMIC_HMAC_KEYS_DIFFER')
          :'ACADEMIC_HMAC_SIGNED_PAYLOAD_DIFFERS');
      }
      return toolOk({...status,upstreamHmacAccepted:true});
    }catch(error){return toolFail(error);}
  });
  server.registerTool('consultar_despliegues_mcp',{
    title:'Consultar las últimas ejecuciones de despliegue',
    description:'Lista las veinte ejecuciones más recientes del workflow MCP autorizado en GitHub Actions.',
    inputSchema:{},...readSecurity,annotations:{readOnlyHint:true}
  },async()=>{
    try{if(!mayUsePublicReadTool(identity))throw Error('INSUFFICIENT_SCOPE');
      return toolOk(await githubActionsCall('runs',{}, {fetcher}));}
    catch(e){return toolFail(e);}
  });
  server.registerTool('consultar_ejecucion_mcp',{
    title:'Consultar una ejecución de despliegue',
    description:'Lee el estado y conclusión de un run de GitHub Actions del repositorio autorizado.',
    inputSchema:{runId:z.number().int().positive()},...readSecurity,annotations:{readOnlyHint:true}
  },async({runId})=>{
    try{if(!mayUsePublicReadTool(identity))throw Error('INSUFFICIENT_SCOPE');
      return toolOk(await githubActionsCall('run',{runId},{fetcher}));}
    catch(e){return toolFail(e);}
  });
  server.registerTool('iniciar_despliegue_mcp',{
    title:'Iniciar despliegue autorizado del MCP',
    description:'Dispara exclusivamente el workflow de Cloud Run sobre main, solo tras confirmación explícita.',
    inputSchema:{confirmar:z.literal(true)},...gradeSecurity,
    annotations:{readOnlyHint:false,destructiveHint:false}
  },async({confirmar})=>{
    try{if(config.authMode!=='oauth'||!identity.scopes.has(SCOPES.grade))
      throw Error('WRITE_AUTH_REQUIRED');
      return toolOk(await githubActionsCall('dispatch',{confirmar},{fetcher}));}
    catch(e){return toolFail(e);}
  });
  server.registerTool('verificar_despliegue',{
    title:'Verificar despliegue de Classroom Academic Gateway',
    description:'Consulta con identidad de Cloud Run la revisión, imagen, commit y distribución de tráfico del servicio MCP sin modificar recursos.',
    inputSchema:{},...readSecurity,
    annotations:{readOnlyHint:true}
  },async()=>{
    try{
      if(!mayUsePublicReadTool(identity))throw Error('INSUFFICIENT_SCOPE');
      return toolOk(await describeCloudRunDeployment({fetcher}));
    }catch(e){return toolFail(e);}
  });
  server.registerTool('diagnosticar_clase',{
    title:'Diagnóstico académico de Classroom',
    description:'Consultar trabajos DRAFT y PUBLISHED en el curso registrado mediante la WebApp canónica, sin cambios.',
    inputSchema:{courseId:z.string().regex(/^\d+$/),soloClassroom:z.boolean().optional()},
    ...readSecurity,
    annotations:{readOnlyHint:true}
  },async({courseId,soloClassroom=true})=>{
    try{
      if(!mayUsePublicReadTool(identity))throw Error('INSUFFICIENT_SCOPE');
      if(!config.courseIds.has(courseId))throw Error('COURSE_NOT_REGISTERED');
      const data=await callWebApp(config,signedAcademicReadRequest(
        config,'diagnosticarClase',courseId,{soloClassroom,soloDrafts:false}
      ),fetcher);
      return toolOk(data);
    }catch(e){return toolFail(e);}
  });
  server.registerTool('auditar_recursos',{
    title:'Auditar recursos académicos',
    description:'Auditar encabezados y recursos existentes en Classroom mediante Apps Script, sin realizar cambios.',
    inputSchema:{courseId:z.string().regex(/^\d+$/)},
    ...readSecurity,annotations:{readOnlyHint:true}
  },async({courseId})=>{
    try{
      if(!mayUsePublicReadTool(identity))throw Error('INSUFFICIENT_SCOPE');
      if(!config.courseIds.has(courseId))throw Error('COURSE_NOT_REGISTERED');
      return toolOk(await callWebApp(config,signedAcademicReadRequest(
        config,'auditarIdentidadClassroom',courseId
      ),fetcher));
    }catch(e){return toolFail(e);}
  });
  server.registerTool('crear_recurso',{
    title:'Crear recurso académico en borrador',
    description:'Crea o reutiliza una actividad, tarea, práctica, material, quiz, examen o paquete de clase mediante la WebApp canónica. Jamás publica recursos automáticamente.',
    inputSchema:{
      courseId:z.string().regex(/^\d+$/),
      operation:z.enum(['actividad','tarea','practica','quiz','examen','material','clase','quizAsistencia']),
      title:z.string().min(1).max(250),
      requestId:z.string().regex(UUIDISH),
      params:z.record(z.string(),z.unknown()).default({})
    },
    ...gradeSecurity,annotations:{readOnlyHint:false,destructiveHint:false}
  },async({courseId,operation,title,requestId,params})=>{
    try{
      if(config.authMode!=='oauth')throw Error('WRITE_AUTH_REQUIRED');
      if(!identity.scopes.has(SCOPES.grade))throw Error('INSUFFICIENT_SCOPE');
      const request=signedAcademicRequest(config,operation,courseId,title,params,requestId);
      const data=await callWebApp(config,request,fetcher);
      return toolOk({ok:true,operation,courseId,requestId,result:data});
    }catch(e){return toolFail(e);}
  });
  server.registerTool('anexar_formulario_original',{
    title:'Anexar formulario original a borrador existente',
    description:'Copia únicamente el adjunto Forms de una actividad del mismo curso mediante Google Classroom MCP oficial; verifica el mismo ID y estado DRAFT.',
    inputSchema:{courseId:z.string().regex(/^\d+$/),sourceWorkId:z.string().regex(/^\d+$/),targetWorkId:z.string().regex(/^\d+$/),formId:z.string().regex(/^[A-Za-z0-9_-]+$/),confirmar:z.literal(true)},
    ...gradeSecurity,annotations:{readOnlyHint:false,destructiveHint:false}
  },async(args)=>{
    try{if(config.authMode!=='oauth'||!identity.scopes.has(SCOPES.grade))throw Error('WRITE_AUTH_REQUIRED');
      return toolOk(await attachOriginalForm(config,args,fetcher));
    }catch(e){return toolFail(e);}
  });
  server.registerTool('listar_entregas',{
    title:'Consultar entregas evaluables',
    description:'Consulta entregas de un trabajo mediante la WebApp canónica. Requiere OAuth por contener datos personales.',
    inputSchema:{courseId:z.string().regex(/^\d+$/),courseWorkId:z.string().regex(/^\d+$/)},
    ...privateReadSecurity,annotations:{readOnlyHint:true}
  },async({courseId,courseWorkId})=>{
    try{
      if(config.authMode!=='oauth')throw Error('STUDENT_DATA_REQUIRES_AUTH');
      if(!identity.scopes.has(SCOPES.read))throw Error('INSUFFICIENT_SCOPE');
      const data=await callWebApp(config,signedSubmissionRequest(config,'listarEntregasEvaluables',courseId,courseWorkId,{}),fetcher);
      return toolOk(data);
    }catch(e){return toolFail(e);}
  });
  server.registerTool('calificar_entrega_draft',{
    title:'Calificar entrega en borrador',
    description:'Guarda la evaluación de una entrega solo en draftGrade mediante Apps Script. Requiere OAuth; nunca assignedGrade.',
    inputSchema:{
      courseId:z.string().regex(/^\d+$/),courseWorkId:z.string().regex(/^\d+$/),
      submissionId:z.string().min(1),grade:z.number().min(0).max(100),
      feedback:z.string().max(5000).optional(),requestId:z.string().regex(UUIDISH)
    },
    ...gradeSecurity,annotations:{readOnlyHint:false,destructiveHint:false}
  },async({courseId,courseWorkId,submissionId,grade,feedback,requestId})=>{
    try{
      if(config.authMode!=='oauth')throw Error('STUDENT_GRADES_REQUIRE_AUTH');
      if(!identity.scopes.has(SCOPES.grade))throw Error('INSUFFICIENT_SCOPE');
      const body=signedSubmissionRequest(config,'guardarEvaluacionDraft',courseId,courseWorkId,
        {submissionId,grade,...(feedback?{feedback}:{})},requestId);
      return toolOk(await callWebApp(config,body,fetcher));
    }catch(e){return toolFail(e);}
  });
  server.registerTool('registrar_calificaciones_draft',{
    title:'Registrar calificaciones calculadas en borrador',
    description:'Registra un lote completo de notas calculadas y autorizadas por el docente en una actividad de cierre existente publicada. Redondea al entero más cercano; escribe exclusivamente draftGrade y verifica cada alumno. Nunca crea actividades ni modifica assignedGrade.',
    inputSchema:{courseId:z.string().regex(/^\d+$/),courseWorkId:z.string().regex(/^\d+$/),
      calificaciones:z.array(z.object({userId:z.string().regex(/^\d+$/),grade:z.number().min(0).max(100)}).strict()).min(1).max(100),
      confirmar:z.literal(true),requestId:z.string().regex(UUIDISH)},
    ...gradeSecurity,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}
  },async({courseId,courseWorkId,calificaciones,confirmar,requestId})=>{
    try{
      if(config.authMode!=='oauth'||!identity.scopes.has(SCOPES.grade)||confirmar!==true)throw Error('WRITE_AUTH_REQUIRED');
      return toolOk(await callWebApp(config,signedSubmissionRequest(config,'registrarCalificacionesCalculadasDraft',courseId,courseWorkId,{calificaciones,confirmar},requestId),fetcher));
    }catch(e){return toolFail(e);}
  });
  server.registerTool('importar_calificaciones_forms',{
    title:'Importar calificaciones Forms en borrador',
    description:'Importa puntuaciones verificadas de un formulario asociado a una actividad existente, sin publicar ni devolver entregas. Preserva calificaciones existentes.',
    inputSchema:{courseId:z.string().regex(/^\d+$/),courseWorkId:z.string().regex(/^\d+$/),confirmar:z.literal(true),requestId:z.string().regex(UUIDISH)},
    ...gradeSecurity,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}
  },async({courseId,courseWorkId,confirmar,requestId})=>{
    try{
      if(config.authMode!=='oauth'||!identity.scopes.has(SCOPES.grade)||confirmar!==true)throw Error('WRITE_AUTH_REQUIRED');
      return toolOk(await callWebApp(config,signedSubmissionRequest(config,'importarCalificacionesForms',courseId,courseWorkId,{confirmar},requestId),fetcher));
    }catch(e){return toolFail(e);}
  });
  server.registerTool('cerrar_materia',{
    title:'Cerrar materia: promedio de unidades en borrador',
    description:'Calcula el promedio final de unidades y componentes adicionales publicados por ID. Pesos iguales por defecto; ponderaciones explícitas corresponden a unidades seguidas de componentes adicionales. Para componentes adicionales exige finalCourseWorkId publicado existente. Guarda solo draftGrade.',
    inputSchema:{
      courseId:z.string().regex(/^\d+$/),
      unidades:z.array(z.number().int().min(1).max(50)).min(1),
      ponderaciones:z.array(z.number().min(0).max(100)).optional(),
      additionalCourseWorkIds:z.array(z.string().regex(/^\d+$/)).optional(),
      finalCourseWorkId:z.string().regex(/^\d+$/).optional(),
      confirmar:z.literal(true)
    },
    ...gradeSecurity,annotations:{readOnlyHint:false,destructiveHint:false}
  },async({courseId,unidades,ponderaciones,additionalCourseWorkIds,finalCourseWorkId,confirmar})=>{
    try{
      if(config.authMode!=='oauth'||!identity.scopes.has(SCOPES.grade)||confirmar!==true)
        throw Error('WRITE_AUTH_REQUIRED');
      const result=await callWebApp(config,
        signedCourseClosureRequest(config,courseId,unidades,ponderaciones,{additionalCourseWorkIds,finalCourseWorkId}),fetcher);
      if(result.modo==='OMITIDO_POR_NOTAS_ASIGNADAS')
        return toolOk({ok:true,operation:'cerrarMateria',mode:'SKIPPED_ASSIGNED',courseId,
          courseWorkId:result.finalCourseWorkId||'',noWrites:true});
      if(result.estadoCalificacion!=='DRAFT_ONLY'||result.estado!=='PUBLISHED'||
        !result.courseWorkId)throw Error('COURSE_CLOSE_POSTFLIGHT_MISMATCH');
      return toolOk({ok:true,operation:'cerrarMateria',courseId,
        courseWorkId:result.courseWorkId,courseWorkState:'PUBLISHED',
        studentGradeState:'DRAFT_ONLY',students:result.alumnos,updated:result.actualizadas,verified:result.verificadas});
    }catch(e){return toolFail(e);}
  });
  server.registerTool('cerrar_unidad',{
    title:'Calificación Unidad N (actividad publicada, notas en borrador)',
    description:'Recalcula la unidad exacta con ponderaciones explícitas examen/actividades de 0 a 100 que suman 100; si se omiten usa política vigente. CALCULAR aplica revisión habitual, COMPLETO concede todos los puntos de actividades sin revisar entregas. Permite seleccionar examen oficial y actividad final PUBLISHED existente por ID. Guarda exclusivamente draftGrade y requiere OAuth, confirmación explícita y HMAC.',
    inputSchema:{
      courseId:z.string().regex(/^\d+$/),
      unidad:z.number().int().min(1).max(50),
      ponderaciones:z.object({examen:z.number().min(0).max(100),actividades:z.number().min(0).max(100)}).optional(),
      modoActividades:z.enum(['CALCULAR','COMPLETO']).optional(),
      examCourseWorkId:z.string().regex(/^\d+$/).optional(),
      finalCourseWorkId:z.string().regex(/^\d+$/).optional(),
      confirmar:z.boolean().optional()
    },
    ...gradeSecurity,
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}
  },async({courseId,unidad,ponderaciones,modoActividades,examCourseWorkId,finalCourseWorkId,confirmar})=>{
    if(config.authMode!=='oauth')return toolFail(Error('WRITE_AUTH_REQUIRED'));
    if(!identity.scopes.has(SCOPES.grade)||confirmar!==true)
      return toolFail(Error('INSUFFICIENT_SCOPE_OR_CONFIRMATION'));
    try{
      const result=await callWebApp(config,signedClosureRequest(config,courseId,unidad,{ponderaciones,modoActividades,examCourseWorkId,finalCourseWorkId}),fetcher);
      const closure=result.cierre||{};
      if(result.modo==='OMITIDO_POR_NOTAS_ASIGNADAS')
        return toolOk({ok:true,operation:'cerrarUnidad',mode:'SKIPPED_MANUAL_ASSIGNED_GRADES',
          courseId,unidad,courseWorkId:result.finalCourseWorkId||'',noWrites:true});
      if(result.estadoCalificacion!=='DRAFT_ONLY'||closure.estado!=='PUBLISHED'||
        closure.estadoCalificacion!=='DRAFT_ONLY')
        throw Error('CLOSURE_POSTFLIGHT_STATE_MISMATCH');
      return toolOk({ok:true,operation:'cerrarUnidad',courseId,unidad,
        title:'Calificación Unidad '+unidad,courseWorkId:closure.courseWorkId||'',
        url:closure.alternateLink||'',courseWorkState:'PUBLISHED',
        studentGradeState:'DRAFT_ONLY',students:closure.alumnosReporte,
        gradesChanged:closure.actualizadas,unchanged:closure.sinCambios,
        verified:closure.verificadas,policy:result.promedios?.politica,
        noAssignedGradesPublished:true});
    }catch(e){return toolFail(e);}
  });
  // SDK v1 silently drops `securitySchemes` passed to registerTool().
  // Preserve SDK-generated JSON schemas by decorating its tools/list handler,
  // so ChatGPT can distinguish public reads from OAuth-protected operations.
  const baseListHandler=server.server._requestHandlers?.get('tools/list');
  if(typeof baseListHandler!=='function')throw Error('MCP_TOOLS_LIST_HANDLER_MISSING');
  const requiredWrite=new Set(['iniciar_despliegue_mcp','crear_recurso',
    'calificar_entrega_draft','registrar_calificaciones_draft','importar_calificaciones_forms','cerrar_materia','cerrar_unidad','anexar_formulario_original']);
  server.server.setRequestHandler(ListToolsRequestSchema,async(request,extra)=>{
    const listed=await baseListHandler(request,extra);
    return {...listed,tools:listed.tools.map(tool=>{
      const securitySchemes=requiredWrite.has(tool.name)
        ? [{type:'oauth2',scopes:[SCOPES.grade]}]
        : tool.name==='listar_entregas'
          ? [{type:'oauth2',scopes:[SCOPES.read]}]
          : [{type:'oauth2',scopes:[SCOPES.read]}];
      return {...tool,securitySchemes,_meta:{...tool._meta,securitySchemes}};
    })};
  });
  return server;
}

export const RELEASE_PROBE_ACCOUNT='classroom-mcp-deployer@classroom-mcp-512122.iam.gserviceaccount.com';
const googleReleaseJwks=createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
export async function verifyReleaseProbeToken(config,header,jwks=googleReleaseJwks){
  if(typeof header!=='string'||!/^Bearer [^ ]+$/.test(header))throw Error('RELEASE_PROBE_AUTH_REQUIRED');
  const {payload}=await jwtVerify(header.slice(7),jwks,{
    algorithms:['RS256'],issuer:['https://accounts.google.com','accounts.google.com'],
    audience:config.publicUrl+'/release/probe',maxTokenAge:'10m',
    requiredClaims:['exp','iat','sub','email','email_verified']
  });
  if(payload.email!==RELEASE_PROBE_ACCOUNT||payload.email_verified!==true)
    throw Error('RELEASE_PROBE_IDENTITY_DENIED');
  return true;
}
export function createApp(config,{fetcher=fetch,jwks,releaseJwks}={}){
  const app=express();
  app.disable('x-powered-by');
  app.use(express.json({limit:'64kb'}));
  app.get(['/health','/healthz'],(_req,res)=>res.json({status:'ok',service:'classroom-academic-gateway-mcp',auth:config.authMode}));
  const googleAgentFlow=createGoogleAgentFlow(config,{fetcher});
  if(googleAgentFlow){
    app.get('/oauth/google/start',googleAgentFlow.start);
    app.get('/oauth/google/callback',googleAgentFlow.callback);
  }
  // Deployment-only identity: never grants MCP OAuth scopes or access to Classroom.
  app.post('/release/probe',async(req,res)=>{
    try{await verifyReleaseProbeToken(config,req.headers.authorization,releaseJwks);}
    catch{return res.status(401).json({ok:false,error:'RELEASE_PROBE_UNAUTHORIZED'});}
    try{
      const data=await callWebApp(config,signedHmacProbe(config),fetcher);
      if(data.signatureAccepted!==true||data.keyEquivalent!==true)throw Error('RELEASE_HMAC_REJECTED');
      return res.json({ok:true,commit:config.releaseCommit,upstreamHmacAccepted:true,noAcademicWrites:true});
    }catch{return res.status(503).json({ok:false,error:'RELEASE_UPSTREAM_NOT_VERIFIED'});}
  });
  const metadata={
    resource:config.publicUrl,
    authorization_servers:[config.issuer],
    scopes_supported:[SCOPES.read,SCOPES.grade]
  };
  if(config.authMode==='oauth')
    app.get(['/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp'],
      (_req,res)=>res.json(metadata));
  app.all('/mcp',async(req,res)=>{
    if(req.headers.origin&&!['https://chatgpt.com','https://chat.openai.com'].includes(req.headers.origin))
      return res.status(403).json({error:'origin_forbidden',errorCode:'MCP_ORIGIN_FORBIDDEN',failedAt:'MCP_ORIGIN_POLICY',phase:'HTTP_REQUEST',httpStatus:403});
    if(req.method!=='POST')return res.status(405).set('Allow','POST').end();
    let identity;
    try{
      const isToolCall=req.body?.method==='tools/call';
      const tool=isToolCall?req.body?.params?.name:'';
      const protectedWrite=['cerrar_unidad','cerrar_materia','crear_recurso','calificar_entrega_draft','registrar_calificaciones_draft','importar_calificaciones_forms','iniciar_despliegue_mcp','anexar_formulario_original'].includes(tool);
      const privateRead=tool==='listar_entregas';
      if(!req.headers.authorization && !isToolCall){
        // MCP initialization and tool metadata remain discoverable; no academic
        // operation or user-specific data is accessible without OAuth.
        identity={subject:'discovery-only',scopes:new Set()};
      }else{
        identity=await verifyBearer(config,req.headers.authorization,
          protectedWrite?SCOPES.grade:SCOPES.read,jwks).catch(async error=>{
            if(!protectedWrite&&!privateRead&&error.message==='INSUFFICIENT_SCOPE')
              return await verifyBearer(config,req.headers.authorization,SCOPES.grade,jwks);
            throw error;
          });
      }
    }catch(e){
      const scope=['cerrar_unidad','cerrar_materia','crear_recurso','calificar_entrega_draft','registrar_calificaciones_draft','importar_calificaciones_forms','iniciar_despliegue_mcp','anexar_formulario_original'].includes(req.body?.params?.name)?SCOPES.grade:SCOPES.read;
      const authCode=['AUTH_REQUIRED','INSUFFICIENT_SCOPE','SUBJECT_NOT_ALLOWED'].includes(e?.message)
        ?e.message:'MCP_OAUTH_TOKEN_REJECTED';
      const insufficient=e.message==='INSUFFICIENT_SCOPE';
      const forbidden=insufficient||e.message==='SUBJECT_NOT_ALLOWED';
      const status=forbidden?403:401;
      const diagnostic=diagnosticPayload(diagnosticError(authCode,{
        failedAt:'MCP_OAUTH_BOUNDARY',phase:'BEARER_VALIDATION',
        provider:'AUTH0',httpStatus:status
      }));
      console.error('MCP_CHAIN_DIAGNOSTIC '+JSON.stringify({...diagnostic,requiredScope:scope}));
      if(e.message!=='SUBJECT_NOT_ALLOWED')
        res.set('WWW-Authenticate',challenge(config,scope,
          insufficient?'insufficient_scope':'invalid_token'));
      return res.status(status).json({error:forbidden?'forbidden':'unauthorized',...diagnostic});
    }
    const server=buildServer(config,identity,fetcher);
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    try{
      await server.connect(transport);
      await transport.handleRequest(req,res,req.body);
    }catch(e){
      const diagnostic=diagnosticPayload(diagnosticError('MCP_TRANSPORT_FAILURE',{
        failedAt:'MCP_STREAMABLE_HTTP',phase:'RPC_DISPATCH',httpStatus:500
      }));
      console.error('MCP_CHAIN_DIAGNOSTIC '+JSON.stringify(diagnostic));
      if(!res.headersSent)res.status(500).json({error:'mcp_transport_failed',...diagnostic});
    }finally{
      await transport.close().catch(()=>{});
      await server.close().catch(()=>{});
    }
  });
  return app;
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  try{
    const config=loadConfig();
    createApp(config).listen(config.port,'0.0.0.0',()=>{
      console.log('Academic JV MCP ready on port '+config.port+' (auth='+config.authMode+')');
    });
  }catch(error){
    const diagnostic=diagnosticPayload(error);
    diagnostic.failedAt='MCP_STARTUP_CONFIG';
    diagnostic.phase='CONFIG_VALIDATION';
    console.error('MCP_CHAIN_DIAGNOSTIC '+JSON.stringify(diagnostic));
    process.exitCode=1;
  }
}
