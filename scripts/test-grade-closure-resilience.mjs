import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const policy=fs.readFileSync('src/18_PoliticaCalificacionesDraft.gs','utf8');
const close=fs.readFileSync('src/10_PublicarCalificacionUnidad.gs','utf8');
const facade=fs.readFileSync('src/15_OperacionesAcademicas.gs','utf8');
assert.match(policy,/updateMask: 'draftGrade'/);
assert.doesNotMatch(policy,/updateMask: 'draftGrade,assignedGrade'/);
assert.doesNotMatch(policy,/\{draftGrade: value, assignedGrade:/);
assert.match(close,/CLOSE_MANUAL_GRADE_PRESENT/);
assert.match(close,/CLOSE_VERIFY_PENDING/);
assert.match(facade,/LockService\.getScriptLock\(\)/);
assert.match(facade,/lock\.releaseLock\(\)/);
function extract(source,name){
  const at=source.indexOf('function '+name+'(');
  assert.ok(at>=0,'No se encuentra '+name);
  const end=source.indexOf('\n}',at);
  assert.ok(end>at,'Sin final '+name);
  return source.slice(at,end+2);
}
const base={
  ACADEMIC_POLICY:{CLASSROOM:{AUTOMATIC_GRADE_FIELD:'draftGrade',AUTOMATIC_ASSIGNED_GRADE:false,AUTOMATIC_RETURN:false}},
  Utilities:{sleep(){}},
  submissions:{alice:{id:'sub-a',draftGrade:56,assignedGrade:null},bob:{id:'sub-b',draftGrade:61,assignedGrade:null}},
  Classroom:{Courses:{CourseWork:{StudentSubmissions:{patch(body,courseId,workId,subId,opts){
    assert.deepEqual(Object.keys(body),['draftGrade']);
    assert.equal(opts.updateMask,'draftGrade');
    assert.equal(courseId,'course');
    assert.equal(workId,'work');
    const uid=subId==='sub-a'?'alice':'bob';
    base.submissions[uid].draftGrade=body.draftGrade;
  }}}}},
  entregasPorAlumnoPublicacion_:()=>base.submissions
};
vm.createContext(base);
for(const [src,name] of [[policy,'escribirCalificacionDraft_'],[policy,'verificarCalificacionDraft_'],[close,'verificarYReintentarCalificacionUnidad_']])
  vm.runInContext(extract(src,name),base);
const execute=(js)=>vm.runInContext(js,base);
const work=[{uid:'alice',submissionId:'sub-a',grade:61},{uid:'bob',submissionId:'sub-b',grade:66}];
base.work=work;
assert.equal(execute('verificarYReintentarCalificacionUnidad_("course","work",work).length'),0);
assert.equal(base.submissions.alice.draftGrade,61);
assert.equal(base.submissions.bob.draftGrade,66);
base.submissions.bob.assignedGrade=90;
assert.throws(()=>execute('verificarYReintentarCalificacionUnidad_("course","work",work)'),/CLOSE_MANUAL_GRADE_PRESENT/);
assert.equal(base.submissions.bob.assignedGrade,90);
base.ACADEMIC_POLICY.NAMING={UNIT_PREFIX:'Unidad '};
base.extraerNumeroUnidad_=text=>{const m=String(text||'').match(/^Unidad\s+(\d+)$/);return m?Number(m[1]):null;};
vm.runInContext(extract(facade,'normalizarUnidadOperacion_'),base);
assert.equal(execute('normalizarUnidadOperacion_(2)'),'Unidad 2');
assert.equal(execute('normalizarUnidadOperacion_("2")'),'Unidad 2');
assert.equal(execute('normalizarUnidadOperacion_("Unidad 2")'),'Unidad 2');
assert.throws(()=>execute('normalizarUnidadOperacion_("2.5")'),/No se pudo identificar/);
assert.throws(()=>execute('normalizarUnidadOperacion_(0)'),/No se pudo identificar/);
assert.match(facade,/modo:'OMITIDO_POR_NOTAS_ASIGNADAS'/);
assert.match(facade,/noWrites:true/);
assert.ok(facade.indexOf('const publicado=detectarCierreConNotasAsignadas_')<
  facade.indexOf('const ss = SpreadsheetApp.openById',facade.indexOf('const publicado=detectarCierreConNotasAsignadas_')));
// Regression: the teacher chose an official U1 exam; the old exam must not
// contribute to either 70% (exam) or 30% (other published coursework).
const algSource=fs.readFileSync('src/13_RecalculoFinalCeros.gs','utf8');
const selectedWorks=[
  {id:'876666547526',title:'Examen 1',topicId:'u1',state:'PUBLISHED',maxPoints:100},
  {id:'878569197406',title:'Examen Unidad 1 - Algoritmos y Estructuras de Datos',topicId:'u1',state:'PUBLISHED',maxPoints:100},
  {id:'work-1',title:'Actividad 1',topicId:'u1',state:'PUBLISHED',maxPoints:100}
];
const gradesFor={
  '876666547526':{learner:{draftGrade:100}},
  '878569197406':{learner:{draftGrade:80}},
  'work-1':{learner:{id:'s1',state:'TURNED_IN',draftGrade:100}}
};
const mockSheet={
  getLastRow:()=>2,
  getDataRange:()=>({getValues:()=>[
    ['ID del curso','Unidad / tema','Tipo instrumento','Título','ID actividad Classroom'],
    ['871156334717','Unidad 1','EXAMEN','Examen Unidad 1 - Algoritmos y Estructuras de Datos','878569197406']
  ]})
};
const algCtx={
  Set,Date,Math,Number,String,
  Classroom:{Courses:{CourseWork:{StudentSubmissions:{get:(_c,w,id)=>Object.values(gradesFor[w]).find(s=>s.id===id)}}}},
  escribirCalificacionDraft_:(_c,w,id,grade)=>{Object.values(gradesFor[w]).find(s=>s.id===id).draftGrade=grade;},
  verificarCalificacionDraft_:(sub,expected)=>({ok:sub.draftGrade===expected&&sub.assignedGrade==null}),
  ACADEMIC_POLICY:{UNIT_GRADING:{SCOPE:'EXACT_UNIT_PUBLISHED',TOUCH_OTHER_UNITS:false,DELIVERY_ON_TIME:100,DELIVERY_LATE:90,DELIVERY_MISSING:0,MISSING_GRADE_VALUE:0,FINAL_ROUNDING:'NEAREST_INTEGER'}},
  politicaCalificacionUnidad_:()=>({examWeight:0.7,nonExamWeight:0.3}),
  buscarTopicIdUnidad_:()=> 'u1',
  listarCourseWorkPublicacion_:()=>selectedWorks,
  entregasPorAlumnoPromedio_:(_course,id)=>gradesFor[id],
  listarAlumnosPromedio_:()=>[{userId:'learner',profile:{name:{fullName:'Alumno'}}}],
  tieneNota_:s=>s?.draftGrade!==null&&s?.draftGrade!==undefined,
  normalizarNota_:(s,max)=>Number(s.draftGrade)/max*100,
  promedioSimple_:x=>x.reduce((a,b)=>a+b,0)/x.length,
  redondearCalificacionFinalCanonica_:n=>Math.round(n),
  redondearPromedio_:n=>Math.round(n*100)/100,
  captured:null,
  escribirReportePromedios_(_ss,_course,_unit,rows){algCtx.captured=rows;}
};
const algSs={getSheetByName:name=>name==='Quizzes'?mockSheet:null};
algCtx.algSs=algSs;
vm.createContext(algCtx);
vm.runInContext(extract(algSource,'calcularPromediosDirectoClassroomConCeros_'),algCtx);
vm.runInContext(extract(algSource,'calificarTrabajosCierrePorEntrega_'),algCtx);
const algResult=vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx);
assert.equal(algResult.examenes.length,1);
assert.equal(algResult.examenes[0].classroomId,'878569197406');
assert.equal(algResult.noExamen.length,1);
assert.equal(algResult.noExamen[0].classroomId,'work-1');
assert.equal(algCtx.captured[0][10],86,'80x70% + 100x30% = 86, never counting Examen 1');
assert.throws(()=>vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"another-course","Unidad 1")',algCtx),/Se esperaba exactamente 1 examen/,'Exception must not change other courses');
selectedWorks[1].state='DRAFT';
assert.throws(()=>vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx),/CLOSE_OFFICIAL_EXAM_NOT_FOUND/,'Never silently select the old exam');
selectedWorks[1].state='PUBLISHED';
console.log('PASS: Algorithms U1 only official 878569197406 counts for 70%; old exam excluded from 30%; others untouched.');
console.log('PASS: cierre reintenta notas desactualizadas, protege assignedGrade, usa exclusivamente draftGrade y serializa cierres.');

const delivery=gradesFor['work-1'].learner;
for(const [state,late,expected,final] of [['TURNED_IN',true,90,83],['CREATED',false,0,56],['TURNED_IN',false,100,86],['RETURNED',true,90,83]]){
 delivery.state=state;delivery.late=late;
 const result=vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx);
 assert.equal(delivery.draftGrade,expected);assert.equal(algCtx.captured[0][10],final);
 assert.equal(result.deliveryAudit.written,1);
}
delivery.assignedGrade=55;delivery.draftGrade=55;
assert.equal(vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx).deliveryAudit.publishedPreserved,1);
assert.equal(delivery.draftGrade,55);

// Missing submission: count zero without creating or patching any fake record.
delete gradesFor['work-1'].learner;
let result=vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx);
assert.equal(result.deliveryAudit.noSubmission,1);
assert.equal(algCtx.captured[0][10],56);
gradesFor['work-1'].learner={id:'s1',state:'TURNED_IN',late:true};
selectedWorks[2].associatedWithDeveloper=false;
algCtx.escribirCalificacionDraft_=()=>{throw Error('must not write foreign work');};
result=vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx);
assert.equal(result.deliveryAudit.readOnly,1);
assert.equal(algCtx.captured[0][10],83);
assert.equal(gradesFor['work-1'].learner.draftGrade,undefined);
delete selectedWorks[2].associatedWithDeveloper;
algCtx.escribirCalificacionDraft_=()=>{throw Error('API call failed: @ProjectPermissionDenied The Developer Console project is not permitted to make this request.');};
result=vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx);
assert.equal(result.deliveryAudit.readOnly,1);
assert.equal(algCtx.captured[0][10],83);
algCtx.escribirCalificacionDraft_=()=>{throw Error('temporary outage');};
assert.throws(()=>vm.runInContext('calcularPromediosDirectoClassroomConCeros_(algSs,"871156334717","Unidad 1")',algCtx),/temporary outage/);
console.log('PASS: absent records count zero; project-restricted coursework uses verified submission state without unauthorized writes; unrelated errors fail closed.');

const weightsCtx={ACADEMIC_POLICY:{UNIT_GRADING:{EXAM_WEIGHT:0.7,NON_EXAM_WEIGHT:0.3,COURSE_WEIGHTS:{'871158466533':{examWeight:0.5,nonExamWeight:0.5},'custom':{examWeight:0.2,nonExamWeight:0.8},'invalid':{examWeight:0.5,nonExamWeight:0.8}}}}};
vm.createContext(weightsCtx);
vm.runInContext(extract(facade,'politicaCalificacionUnidad_'),weightsCtx);
for(const [id,a,b] of [['871158466533',0.5,0.5],['custom',0.2,0.8],['another-course',0.7,0.3],['toString',0.7,0.3]]){
 const result=vm.runInContext('politicaCalificacionUnidad_('+JSON.stringify(id)+')',weightsCtx);
 assert.equal(result.examWeight,a);assert.equal(result.nonExamWeight,b);
}
assert.throws(()=>vm.runInContext('politicaCalificacionUnidad_("invalid")',weightsCtx),/UNIT_GRADING_INVALID_WEIGHTS/);
const reportSource=fs.readFileSync('src/09_PromediosUnidad.gs','utf8');
const legacy=[new Date(),'other','Unidad 1','uid','Alumno','',80,56,100,30,86,1,0,0];
let saved=[Array(14).fill('header'),legacy];
const sheet={getDataRange:()=>({getValues:()=>saved}),clearContents:()=>{saved=[];},getRange:(row)=>({setValues:v=>{saved.splice(row-1,v.length,...v);}}),setFrozenRows:()=>{}};
const reportCtx={UNIT_AVG_REQUEST:{REPORT_SHEET:'Promedios Unidad'},ss:{getSheetByName:()=>sheet},newRow:[new Date(),'871158466533','Unidad 2','uid','Alumno','',80,40,100,50,90,1,0,0]};
vm.createContext(reportCtx);vm.runInContext(extract(reportSource,'escribirReportePromedios_'),reportCtx);
vm.runInContext('escribirReportePromedios_(ss,"871158466533","Unidad 2",[newRow],{examWeight:0.5,nonExamWeight:0.5})',reportCtx);
assert.equal(saved[1][10],86);assert.equal(saved[1][14],70);assert.equal(saved[1][15],30);assert.equal(saved[2][10],90);assert.equal(saved[2][14],50);assert.equal(saved[2][15],50);
console.log('PASS: course weights, default isolation, invalid configuration, historical audit weights.');

 // Explicit per-call weights override course defaults, without persisting overrides.
for(const [examen,actividades] of [[70,30],[50,50],[60,40],[0,100],[100,0],[62.5,37.5]]){
 const p=weightsCtx.politicaCalificacionUnidad_('871158466533',{ponderaciones:{examen,actividades},modoActividades:'COMPLETO',examCourseWorkId:'878569197406'});
 assert.equal(p.examWeight,examen/100);assert.equal(p.nonExamWeight,actividades/100);
 assert.equal(p.modoActividades,'COMPLETO');assert.equal(p.examCourseWorkId,'878569197406');
}
assert.equal(weightsCtx.politicaCalificacionUnidad_('871158466533').examWeight,0.5);
for(const ponderaciones of [{examen:50,actividades:30},{examen:-1,actividades:101},{examen:'70',actividades:30},{examen:70},null]){
 assert.throws(()=>weightsCtx.politicaCalificacionUnidad_('course',{ponderaciones}),/UNIT_GRADING_INVALID_WEIGHTS/);
}
assert.throws(()=>weightsCtx.politicaCalificacionUnidad_('course',{modoActividades:'INVALID'}),/UNIT_GRADING_INVALID_ACTIVITY_MODE/);
assert.throws(()=>weightsCtx.politicaCalificacionUnidad_('course',{examCourseWorkId:'invalid'}),/UNIT_GRADING_INVALID_EXAM_ID/);
algCtx.ACADEMIC_POLICY.UNIT_GRADING.EXAM_WEIGHT=0.7;
algCtx.ACADEMIC_POLICY.UNIT_GRADING.NON_EXAM_WEIGHT=0.3;
vm.runInContext(extract(facade,'politicaCalificacionUnidad_'),algCtx);
let examReads=0;
algCtx.entregasPorAlumnoPromedio_=(_course,id)=>{
 assert.equal(id,'878569197406','COMPLETO must never read tasks or another exam');
 examReads++;return gradesFor[id];
};
algCtx.escribirCalificacionDraft_=()=>{throw Error('COMPLETO must never alter source grades');};
for(const [examen,actividades,expected] of [[70,30,86],[50,50,90],[60,40,88],[100,0,80],[0,100,100]]){
 const r=algCtx.calcularPromediosDirectoClassroomConCeros_(algSs,'871156334717','Unidad 1',{ponderaciones:{examen,actividades},modoActividades:'COMPLETO',examCourseWorkId:'878569197406'});
 assert.equal(algCtx.captured[0][10],expected);assert.equal(r.deliveryAudit.written,0);
 assert.equal(r.deliveryAudit.skipped,true);
}
assert.equal(examReads,4);
gradesFor['878569197406']={};
const missing=algCtx.calcularPromediosDirectoClassroomConCeros_(algSs,'871156334717','Unidad 1',{ponderaciones:{examen:70,actividades:30},modoActividades:'COMPLETO',examCourseWorkId:'878569197406'});
assert.equal(algCtx.captured[0][10],30);assert.equal(missing.faltantesComoCero,1);
console.log('PASS: explicit unit-level weights, 70/30 and 50/50, 0/100 extremes, no non-exam reads/writes, missing exam as zero, official exam identity and preserved defaults.');
// The same signed MCP closure transports only policy and IDs, not student grades.
const mcp=fs.readFileSync('mcp-cloud-run/server.mjs','utf8');
const {createHmac,randomBytes}=await import('node:crypto');
const signedCtx={createHmac,randomBytes,UUIDISH:/^[a-zA-Z0-9_-]{12,96}$/,GRADE_MODE:'PUBLISHED_COURSEWORK_DRAFT_GRADE_ONLY'};
vm.createContext(signedCtx);
vm.runInContext(extract(mcp,'signedClosureRequest'),signedCtx);
const config={courseIds:new Set(['123']),operationalContext:{},hmac:'test'};
const request=signedCtx.signedClosureRequest(config,'123',2,{ponderaciones:{examen:50,actividades:50},modoActividades:'COMPLETO',examCourseWorkId:'456',finalCourseWorkId:'789'});
assert.equal(request.params.ponderaciones.examen,50);assert.equal(request.params.ponderaciones.actividades,50);assert.equal(request.params.modoActividades,'COMPLETO');assert.equal(request.params.examCourseWorkId,'456');assert.equal(request.params.finalCourseWorkId,'789');
const {auth,...unsigned}=request;assert.equal(auth.signature,createHmac('sha256',config.hmac).update(JSON.stringify(unsigned)).digest('hex'));
assert.throws(()=>signedCtx.signedClosureRequest(config,'123',2,{ponderaciones:{examen:50,actividades:30}}),/UNIT_GRADING_INVALID_WEIGHTS/);
assert.equal(signedCtx.signedClosureRequest(config,'123',2).params.ponderaciones,undefined);
console.log('PASS: configurable policy is carried by the existing authenticated MCP tool and signed request.');

// Course closure: three units plus a published lab, existing exact target, draft only.
vm.runInContext(extract(mcp,'signedCourseClosureRequest'),signedCtx);
const courseRequest=signedCtx.signedCourseClosureRequest(config,'123',[1,2,3],[25,25,25,25],{additionalCourseWorkIds:['456'],finalCourseWorkId:'789'});
assert.equal(courseRequest.params.additionalCourseWorkIds[0],'456');assert.equal(courseRequest.params.finalCourseWorkId,'789');
assert.throws(()=>signedCtx.signedCourseClosureRequest(config,'123',[1,2,3],[25,25,25,25],{additionalCourseWorkIds:['456']}),/COURSE_CLOSE_EXPLICIT_IDS_INVALID/);
const courseWorks=[1,2,3].map(n=>({id:String(n),title:'Calificación Unidad '+n,state:'PUBLISHED',maxPoints:100}));
courseWorks.push({id:'456',title:'Lab',state:'PUBLISHED',maxPoints:100},{id:'789',title:'Calificación Final',state:'PUBLISHED',maxPoints:100});
const courseSubs={'1':[{id:'s1',userId:'a',draftGrade:80}],'2':[{id:'s2',userId:'a',draftGrade:60}],'3':[{id:'s3',userId:'a',draftGrade:40}],'456':[{id:'s4',userId:'a',assignedGrade:100}],'789':[{id:'s5',userId:'a'}]};
let writes=0;
const courseCtx={LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},Classroom:{Courses:{CourseWork:{list:()=>({courseWork:courseWorks}),create:()=>{throw Error('No duplicate activity');},StudentSubmissions:{list:(_c,w)=>({studentSubmissions:courseSubs[w]}),patch:(body,_c,w,_s,opts)=>{assert.equal(w,'789');assert.equal(opts.updateMask,'draftGrade');assert.deepEqual(Object.keys(body),['draftGrade']);courseSubs[w][0].draftGrade=body.draftGrade;writes++;}}}}}};
vm.createContext(courseCtx);vm.runInContext(fs.readFileSync('src/16_CierreMateria.gs','utf8'),courseCtx);
const closeParams={courseId:'123',unidades:[1,2,3],ponderaciones:[25,25,25,25],additionalCourseWorkIds:['456'],finalCourseWorkId:'789'};
assert.equal(courseCtx.cerrarMateria(closeParams).verificadas,1);assert.equal(courseSubs['789'][0].draftGrade,70);assert.equal(writes,1);
assert.equal(courseCtx.cerrarMateria(closeParams).actualizadas,0);
assert.throws(()=>courseCtx.cerrarMateria({...closeParams,finalCourseWorkId:'999'}),/COURSE_FINAL_TARGET_INVALID/);
assert.throws(()=>courseCtx.cerrarMateria({...closeParams,additionalCourseWorkIds:['1']}),/COURSE_EXTRA_SOURCE_INVALID/);
courseSubs['789'][0].assignedGrade=75;assert.equal(courseCtx.cerrarMateria(closeParams).noWrites,true);assert.equal(writes,1);
console.log('PASS: explicit lab source, exact published course target, independent readback and no assigned grades.');


const directSource=fs.readFileSync('src/18_PoliticaCalificacionesDraft.gs','utf8');
const directSubs={'123':{id:'a',userId:'123',draftGrade:10},'456':{id:'b',userId:'456',draftGrade:20}};
let directWrites=0;
const directCtx={Utilities:{sleep(){}},entregasPorAlumnoPublicacion_:()=>directSubs,
  ACADEMIC_POLICY:base.ACADEMIC_POLICY,
  Classroom:{Courses:{CourseWork:{
    get:()=>({state:'PUBLISHED',maxPoints:100,title:'Calificación Unidad 2'}),
    StudentSubmissions:{get:(_c,_w,id)=>Object.values(directSubs).find(s=>s.id===id),
      patch:(body,_c,_w,id,opts)=>{assert.equal(opts.updateMask,'draftGrade');assert.deepEqual(Object.keys(body),['draftGrade']);Object.values(directSubs).find(s=>s.id===id).draftGrade=body.draftGrade;directWrites++;}
    }
  }}}
};
vm.createContext(directCtx);
for(const name of ['escribirCalificacionDraft_','verificarCalificacionDraft_','registrarCalificacionesCalculadasDraft_'])vm.runInContext(extract(directSource,name),directCtx);
const direct=rows=>{directCtx.rows=rows;return vm.runInContext('registrarCalificacionesCalculadasDraft_("123","456",{confirmar:true,calificaciones:rows})',directCtx);};
const directRows=[{userId:'123',grade:69.5},{userId:'456',grade:0}];
assert.throws(()=>direct(directRows.slice(0,1)),/ROSTER_MISMATCH/);
assert.equal(directWrites,0);
assert.throws(()=>direct([directRows[0],directRows[0]]),/ROW_INVALID/);
assert.equal(directWrites,0);
assert.equal(direct(directRows).verificadas,2);
assert.equal(directSubs['123'].draftGrade,70);
assert.equal(directSubs['456'].draftGrade,0);
assert.equal(directWrites,2);
assert.equal(direct(directRows).actualizadas,0);
directSubs['456'].assignedGrade=100;
assert.throws(()=>direct(directRows),/PUBLISHED/);
assert.equal(directWrites,2);
assert.equal(directSubs['456'].assignedGrade,100);
const directServer=fs.readFileSync('mcp-cloud-run/server.mjs','utf8');
assert.match(directServer,/server\.registerTool\('registrar_calificaciones_draft'/);
assert.match(directServer,/const protectedWrite=.*'registrar_calificaciones_draft'/);
assert.match(directServer,/const scope=.*'registrar_calificaciones_draft'/);
const directWeb=fs.readFileSync('src/65_QuizAsistenciaWebApp.gs','utf8');
assert.match(directWeb,/registrarCalificacionesCalculadasDraft_\(String\(course.id\),workId,payload\)/);
console.log('Calculated draft batch writer: regression checks passed');
