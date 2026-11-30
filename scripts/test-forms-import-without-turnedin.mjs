import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

// Regression: las notas completas de Forms se importan aunque la entrega de
// Classroom no esté TURNED_IN. No cambia el estado ni se publica calificación.
const monitor = fs.readFileSync('src/04_MonitorCalificaciones.gs', 'utf8');
const safeForms = fs.readFileSync('src/16_ReconciliacionImportacion.gs', 'utf8');
const policies = fs.readFileSync('src/00_PoliticasCanonicas.gs', 'utf8');
const policyText = policies.match(/FORMS_GRADE_IMPORT:\s*Object\.freeze\(\{[\s\S]*?\}\)/)?.[0] || '';
assert.match(policyText, /REQUIRE_CLASSROOM_TURNED_IN:\s*false/);
assert.match(policyText, /REQUIRE_COMPLETE_FORMS_SCORE:\s*true/);
assert.match(policyText, /WRITE_ONLY_DRAFT_GRADE:\s*true/);
assert.match(policyText, /NEVER_RETURN_SUBMISSION:\s*true/);

const extract = (source, name) => {
  const match = source.match(new RegExp('function\\s+' + name + '\\s*\\([^]*?\\n\\}'));
  assert.ok(match, 'No se encontró función ' + name);
  return match[0];
};
const submissions = [
  {userId:'created',id:'submission-created',state:'CREATED',draftGrade:null,assignedGrade:null},
  {userId:'turned',id:'submission-turned',state:'TURNED_IN',draftGrade:null,assignedGrade:null},
  {userId:'already',id:'submission-already',state:'CREATED',draftGrade:33,assignedGrade:null},
  {userId:'incomplete',id:'submission-incomplete',state:'CREATED',draftGrade:null,assignedGrade:null}
];
const students = ['created','turned','already','incomplete'].map(userId => ({
  userId,profile:{emailAddress:userId+'@example.edu',name:{fullName:userId}}
}));
const formResponse = (email,points) => ({
  getRespondentEmail:()=>email,
  getTimestamp:()=>new Date('2026-09-21T10:00:00Z'),
  getGradableItemResponses:()=>[{getScore:()=>points}]
});
const writes = [];
const policy = {
  REQUIRE_CLASSROOM_TURNED_IN:false, REQUIRE_COMPLETE_FORMS_SCORE:true,
  REQUIRE_EXACT_EMAIL_IDENTITY:true, WRITE_ONLY_DRAFT_GRADE:true,
  PRESERVE_EXISTING_GRADE:true, NEVER_RETURN_SUBMISSION:true
};
const sandbox = {
  ACADEMIC_POLICY:{FORMS_GRADE_IMPORT:policy},
  QUIZ_PIPELINE:{SPREADSHEET_ID:'test-sheet'},
  obtenerAjusteCalificacionQuiz_:()=>0,
  Classroom:{Courses:{
    CourseWork:{
      get:()=>({maxPoints:100,associatedWithDeveloper:false}),
      StudentSubmissions:{
        list:()=>({studentSubmissions:submissions}),
        patch:(body,courseId,workId,id,options)=>{
          assert.deepEqual(Object.keys(body),['draftGrade']);
          assert.equal(options.updateMask,'draftGrade');
          const sub=submissions.find(x=>x.id===id);
          assert.ok(sub);sub.draftGrade=body.draftGrade;writes.push({id,grade:body.draftGrade});
        }
      }
    },
    Students:{list:()=>({students})}
  }},
  FormApp:{openById:()=>({getResponses:()=>[
    formResponse('created@example.edu',80),
    formResponse('turned@example.edu',70),
    formResponse('already@example.edu',90),
    formResponse('incomplete@example.edu',null),
    formResponse('unmatched@example.edu',60)
  ]})},
  SpreadsheetApp:{openById:()=>({getSheetByName:()=>null})}
};
vm.createContext(sandbox);
vm.runInContext(extract(safeForms,'puntajeSeguroRespuestaForms_'),sandbox);
vm.runInContext(extract(monitor,'procesarCalificacionesQuiz_'),sandbox);
const result = vm.runInContext("procesarCalificacionesQuiz_('course','exam','form',true,'quiz')",sandbox);
assert.equal(result.actualizadas,2,'Debe importar CREATED y TURNED_IN.');
assert.equal(result.yaCalificadas,1,'No debe sobrescribir la nota preexistente.');
assert.equal(result.noTurnedIn,2,'Debe auditar las dos entregas con puntaje elegible sin TURNED_IN, sin bloquear; una respuesta incompleta se excluye antes.');
assert.equal(result.noTurnedInNoBloqueaImportacion,true);
assert.equal(result.sinPuntajeForms.length,1,'Puntaje incompleto no se importa.');
assert.equal(result.sinCorrespondencia.length,1,'Correo sin correspondencia no se importa.');
assert.equal(submissions[0].draftGrade,80);
assert.equal(submissions[1].draftGrade,70);
assert.equal(submissions[2].draftGrade,33);
assert.equal(submissions[3].draftGrade,null);
assert.equal(writes.length,2);
assert.equal(submissions.every(x=>x.assignedGrade===null),true);
assert.equal(submissions[0].state,'CREATED','No debe marcar la entrega ni devolverla.');
console.log('PASS: Forms completo importa con y sin TURNED_IN; preserva notas existentes, identidad, puntajes completos y DRAFT_ONLY.');

 // Exercise the actual WebApp importer, not only the legacy monitor.
{
 const course='123456789', work='987654321', formId='generic-form-test';
 const subs=[{id:'s1',userId:'u1',state:'CREATED',draftGrade:0},{id:'s2',userId:'u2',state:'NEW'},{id:'s3',userId:'u3',state:'CREATED',draftGrade:40,assignedGrade:40}];
 const pupils=subs.map(s=>({userId:s.userId,profile:{emailAddress:s.userId+'@example.edu'}}));
 const item={getType:()=> 'MULTIPLE_CHOICE',getId:()=>1,asMultipleChoiceItem:()=>({getPoints:()=>100})};
 const form={getId:()=>formId,isQuiz:()=>true,getItems:()=>[item],getResponses:()=>pupils.map((s,i)=>({getRespondentEmail:()=>s.profile.emailAddress,getTimestamp:()=>new Date(0),getGradableItemResponses:()=>[{getItem:()=>item,getScore:()=>[80,0,90][i]}]}))};
 const ctx={QUIZ_PIPELINE:{SPREADSHEET_ID:'test',QUIZZES_SHEET:'quizzes'},SpreadsheetApp:{openById:()=>({getSheetByName:()=>null})},FormApp:{openByUrl:()=>form},LockService:{getScriptLock:()=>({waitLock(){},releaseLock(){}})},Classroom:{Courses:{Students:{list:()=>({students:pupils})},CourseWork:{get:()=>({maxPoints:100,materials:[{link:{url:'https://docs.google.com/forms/d/'+formId+'/edit'}}]}),StudentSubmissions:{list:()=>({studentSubmissions:subs}),get:(_c,_w,id)=>({...subs.find(s=>s.id===id)}),patch:(body,_c,_w,id,opt)=>{assert.deepEqual(Object.keys(body),['draftGrade']);assert.equal(opt.updateMask,'draftGrade');subs.find(s=>s.id===id).draftGrade=body.draftGrade;}}}}}};
 vm.createContext(ctx);
 vm.runInContext(extract(monitor,'importarCalificacionesFormsActividad_'),ctx);
 const result=ctx.importarCalificacionesFormsActividad_(course,work);
 assert.equal(result.imported,2);
 assert.equal(result.verifiedMatches,2);
 assert.equal(result.complete,false);
 assert.equal(subs[0].draftGrade,80);
 assert.equal(subs[1].draftGrade,0);
 assert.equal(subs[2].draftGrade,40);
 assert.equal(subs[2].assignedGrade,40);
 assert.equal(ctx.importarCalificacionesFormsActividad_(course,work).unchanged,2);
}

 // Regression for a newly created coursework with a public responder URL and
 // no registry association. Reject lookalike and ambiguous matches before writes.
{
 const publicUrl='https://docs.google.com/forms/d/e/PUBLIC_TEST/viewform';
 const item={getType:()=> 'MULTIPLE_CHOICE',getId:()=>1,asMultipleChoiceItem:()=>({getPoints:()=>100})};
 const candidate=(id,url)=>({getId:()=>id,getPublishedUrl:()=>url,getEditUrl:()=> 'https://docs.google.com/forms/d/'+id+'/edit',isQuiz:()=>true,getItems:()=>[item],getResponses:()=>[{getRespondentEmail:()=> 'student@example.edu',getTimestamp:()=>new Date(0),getGradableItemResponses:()=>[{getItem:()=>item,getScore:()=>85}]}]});
 const forms={wrong:candidate('wrong',publicUrl.replace('PUBLIC_TEST','OTHER')),right:candidate('right',publicUrl)};
 const sub={id:'s1',userId:'u1',state:'CREATED',draftGrade:0};
 let writes=0, inventory=['wrong','right'];
 const ctx={QUIZ_PIPELINE:{SPREADSHEET_ID:'test',QUIZZES_SHEET:'quizzes'},
 SpreadsheetApp:{openById:()=>({getSheetByName:()=>null})},
 FormApp:{openByUrl(){throw Error('public URL not directly editable');},openById:id=>forms[id]},
 Drive:{Files:{list(options){assert.equal(options.q,"mimeType = 'application/vnd.google-apps.form' and trashed = false");assert.equal(options.fields,'nextPageToken,incompleteSearch,files(id)');assert.equal(options.corpora,'user');const i=Number(options.pageToken||0);return {files:inventory.slice(i,i+1).map(id=>({id})),nextPageToken:i+1<inventory.length?String(i+1):undefined};}}},
 LockService:{getScriptLock:()=>({waitLock(){},releaseLock(){}})},
 Classroom:{Courses:{Students:{list:()=>({students:[{userId:'u1',profile:{emailAddress:'student@example.edu'}}]})},CourseWork:{get:()=>({maxPoints:100,materials:[{link:{url:publicUrl+'?usp=sharing'}}]}),StudentSubmissions:{list:()=>({studentSubmissions:[sub]}),get:()=>({...sub}),patch:(body,_c,_w,_id,opt)=>{assert.equal(opt.updateMask,'draftGrade');assert.deepEqual(Object.keys(body),['draftGrade']);sub.draftGrade=body.draftGrade;writes++;}}}}}};
 vm.createContext(ctx);
 vm.runInContext(extract(monitor,'importarCalificacionesFormsActividad_'),ctx);
 const run=()=>ctx.importarCalificacionesFormsActividad_('123','456');
 assert.equal(run().formId,'right');assert.equal(sub.draftGrade,85);assert.equal(writes,1);
 assert.equal(run().unchanged,1);assert.equal(writes,1);
 inventory=['wrong'];assert.throws(run,/FORMS_LINK_NOT_RESOLVABLE/);assert.equal(writes,1);
 forms.other=candidate('other',publicUrl);inventory=['right','other'];assert.throws(run,/FORMS_LINK_AMBIGUOUS/);assert.equal(writes,1);
 ctx.Drive.Files.list=()=>{throw Error('403 insufficient permission');};assert.throws(run,/FORMS_DRIVE_METADATA_AUTH_FAILED/);assert.equal(writes,1);
 ctx.Drive.Files.list=()=>({incompleteSearch:true});assert.throws(run,/FORMS_DRIVE_METADATA_INCOMPLETE/);assert.equal(writes,1);
 ctx.Drive.Files.list=()=>({files:[],nextPageToken:'repeat'});assert.throws(run,/FORMS_DRIVE_METADATA_PAGINATION_INVALID/);assert.equal(writes,1);
 console.log('PASS: public responder URL exact match, missing/ambiguous fail closed, draft-only and idempotence');
}
