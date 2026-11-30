/** Cierre/recalculo final estricto: no modifica instrumentos fuente; la política vive en ACADEMIC_POLICY. */
function procesarSolicitudRecalculoFinalUnidadCero_() {
  const ss=SpreadsheetApp.openById(QUIZ_PIPELINE.SPREADSHEET_ID);
  const cfg=ss.getSheetByName('Configuración Quizzes');
  if(!cfg) throw new Error('No existe Configuración Quizzes.');
  const vals=cfg.getRange(1,1,Math.max(cfg.getLastRow(),1),8).getDisplayValues();
  let row=-1;
  for(let i=1;i<vals.length;i++) if(String(vals[i][0]||'').trim()==='SOLICITUD_RECALCULAR_PUBLICAR_UNIDAD'){row=i+1;break;}
  if(row<0) return {procesado:false,motivo:'SIN_SOLICITUD_CONFIGURADA'};
  const estado=String(cfg.getRange(row,2).getDisplayValue()||'').trim().toUpperCase();
  if(estado!=='SOLICITAR') return {procesado:false,motivo:'SIN_SOLICITUD_PENDIENTE',estado:estado};
  const courseId=String(cfg.getRange(row,4).getDisplayValue()||'').trim();
  const unidad=String(cfg.getRange(row,7).getDisplayValue()||'').trim()||ACADEMIC_POLICY.NAMING.UNIT_PREFIX+'1';
  if(!courseId) throw new Error('Falta ID curso.');
  cfg.getRange(row,2).setValue('PROCESANDO');
  cfg.getRange(row,3).setValue('Recalculando solo '+unidad+' con la política canónica de cierre de unidad.');
  cfg.getRange(row,6).setValue(new Date()); SpreadsheetApp.flush();
  try {
    const result=calcularPromediosDirectoClassroomConCeros_(ss,courseId,unidad);
    const final=publicarCalificacionUnidadFinal_(ss,courseId,unidad,ACADEMIC_POLICY.CLASSROOM.FINAL_GRADE_PREFIX+extraerNumeroUnidad_(unidad));
    cfg.getRange(row,2).setValue('PROCESADO');
    cfg.getRange(row,3).setValue('Recalculo completado: '+result.alumnos+' alumnos; '+result.noExamen.length+' instrumentos no-examen; '+result.faltantesComoCero+' ausencias/no asignaciones contabilizadas según política; '+final.actualizadas+' calificaciones finales DRAFT sobrescritas y verificadas.');
    cfg.getRange(row,6).setValue(new Date());
    return {promedios:result,cierre:final};
  } catch(err) {
    cfg.getRange(row,2).setValue('ERROR'); cfg.getRange(row,3).setValue(String(err&&err.message?err.message:err)); cfg.getRange(row,6).setValue(new Date()); throw err;
  }
}

/** Motor único de cálculo; su semántica se deriva de ACADEMIC_POLICY.UNIT_GRADING. */
function calcularPromediosDirectoClassroomConCeros_(ss,courseId,unidad,opciones){
  const policy=politicaCalificacionUnidad_(courseId,opciones);
  const completo=policy.modoActividades==='COMPLETO';
  const unitPolicy=ACADEMIC_POLICY.UNIT_GRADING;
  if(unitPolicy.SCOPE!=='EXACT_UNIT_PUBLISHED'||unitPolicy.TOUCH_OTHER_UNITS!==false){
    throw new Error('La política canónica no autoriza el cierre estricto solicitado.');
  }
  const topicId=String(buscarTopicIdUnidad_(courseId,unidad));
  const all=listarCourseWorkPublicacion_(courseId).filter(w=>
    String(w.state||'').toUpperCase()==='PUBLISHED'&&
    String(w.topicId||'')===topicId&&
    Number(w.maxPoints||0)>0&&
    !/^Calificación\s+Unidad\b/i.test(String(w.title||'').trim())
  );

  const examenIds=new Set(),q=ss.getSheetByName('Quizzes');
  if(q&&q.getLastRow()>1){
    const d=q.getDataRange().getValues(),h={};d[0].forEach((v,i)=>h[String(v)]=i);
    for(let i=1;i<d.length;i++){
      const r=d[i];
      if(String(r[h['ID del curso']]||'').trim()!==String(courseId))continue;
      if(String(r[h['Unidad / tema']]||'').trim().toLowerCase()!==String(unidad).trim().toLowerCase())continue;
      const tipo=String(r[h['Tipo instrumento']]||'').trim().toUpperCase(),titulo=String(r[h['Título']]||'').trim();
      if(tipo==='EXAMEN'||/^EXAMEN\b/i.test(titulo)){
        const id=String(r[h['ID actividad Classroom']]||'').trim();if(id)examenIds.add(id);
      }
    }
  }

  // Única excepción académica: el docente definió el examen oficial de
  // Algoritmos y Estructuras de Datos, Unidad 1, el 04-nov-2026.
  // No se eliminan ni reclasifican los exámenes; el no oficial queda
  // excluido de AMBOS componentes (70% y 30%) del promedio.
  const oficialUnidadUno=policy.examCourseWorkId||(String(courseId)==='871156334717'&&
    String(unidad).trim().toLowerCase()==='unidad 1'?'878569197406':'');
  const clasificados=all.map(w=>({
    classroomId:String(w.id),titulo:String(w.title||''),maxPoints:Number(w.maxPoints),
    associatedWithDeveloper:w.associatedWithDeveloper,
    deliveryGraded:/^(TAREA|PR[ÁA]CTICA|ACTIVIDAD)\b/i.test(String(w.title||'').trim()),
    esExamen:examenIds.has(String(w.id))||/^EXAMEN\b/i.test(String(w.title||'').trim())
  }));
  if(oficialUnidadUno&&!clasificados.some(w=>w.esExamen&&w.classroomId===oficialUnidadUno))
    throw new Error('CLOSE_OFFICIAL_EXAM_NOT_FOUND: no se incluye el examen oficial publicado de Unidad 1.');
  const instrumentos=oficialUnidadUno
    ?clasificados.filter(w=>!w.esExamen||w.classroomId===oficialUnidadUno)
    :clasificados;
  const examenes=instrumentos.filter(x=>x.esExamen),noExamen=instrumentos.filter(x=>!x.esExamen);
  if(policy.examWeight>0&&examenes.length!==1) throw new Error('Se esperaba exactamente 1 examen publicado en '+unidad+'; encontrados: '+examenes.length+'.');
  if(!completo&&policy.nonExamWeight>0&&!noExamen.length) throw new Error('No hay instrumentos no-examen publicados en '+unidad+'.');

  const grades={};instrumentos.filter(w=>w.esExamen?policy.examWeight>0:(!completo&&policy.nonExamWeight>0)).forEach(w=>grades[w.classroomId]=entregasPorAlumnoPromedio_(courseId,w.classroomId));
  const students=listarAlumnosPromedio_(courseId),rows=[];let faltantesComoCero=0;

  const deliveryAudit=completo||policy.nonExamWeight===0?{counts:{written:0,skipped:true,mode:completo?'COMPLETO':'ZERO_WEIGHT'},derived:{}}:calificarTrabajosCierrePorEntrega_(courseId,noExamen,grades,students,unitPolicy);

  students.forEach(student=>{
    const uid=String(student.userId),nombre=student.profile&&student.profile.name?student.profile.name.fullName:uid,email=student.profile&&student.profile.emailAddress?student.profile.emailAddress:'';
    let faltNoExam=0,faltExam=0;
    const norm=(w,esExamen)=>{
      const sub=grades[w.classroomId][uid];
      const derived=!esExamen&&deliveryAudit.derived[w.classroomId];
      if(derived&&Object.prototype.hasOwnProperty.call(derived,uid))return derived[uid];
      if(!tieneNota_(sub)){
        faltantesComoCero++;
        if(esExamen) faltExam++; else faltNoExam++;
        return unitPolicy.MISSING_GRADE_VALUE;
      }
      return normalizarNota_(sub,w.maxPoints);
    };
    const exam=policy.examWeight===0?0:promedioSimple_(examenes.map(w=>norm(w,true)));
    const non=completo?100:policy.nonExamWeight===0?0:promedioSimple_(noExamen.map(w=>norm(w,false)));
    const final=redondearCalificacionFinalCanonica_(exam*policy.examWeight+non*policy.nonExamWeight);
    rows.push([
      new Date(),String(courseId),unidad,uid,nombre,email,
      redondearPromedio_(exam),redondearPromedio_(exam*policy.examWeight),
      redondearPromedio_(non),redondearPromedio_(non*policy.nonExamWeight),
      final,noExamen.length,faltNoExam,faltExam
    ]);
  });

  escribirReportePromedios_(ss,courseId,unidad,rows,policy);
  return {
    courseId:String(courseId),unidad:unidad,alumnos:rows.length,examenes:examenes,noExamen:noExamen,
    reporte:'Promedios Unidad',deliveryAudit:deliveryAudit.counts,faltantesComoCero:faltantesComoCero,politica:policy,modo:unitPolicy.SCOPE,calificacionFinal:unitPolicy.FINAL_ROUNDING
  };
}

/** Evaluate real submission status; never fabricate a Classroom submission or bypass project permissions. */
function calificarTrabajosCierrePorEntrega_(courseId,works,grades,students,policy){
  const counts={onTime:0,late:0,missing:0,publishedPreserved:0,written:0,unchanged:0,noSubmission:0,readOnly:0,readOnlyWorks:[]};
  const derived=Object.create(null);
  const api=Classroom.Courses.CourseWork.StudentSubmissions;
  works.filter(w=>w.deliveryGraded).forEach(w=>{
    const byStudent=grades[w.classroomId];
    const values=derived[w.classroomId]=Object.create(null);
    let readOnly=w.associatedWithDeveloper===false;
    students.forEach(student=>{
      const uid=String(student.userId),sub=byStudent[uid];
      if(!sub){counts.missing++;counts.noSubmission++;values[uid]=policy.DELIVERY_MISSING;return;}
      if(!sub.id)throw new Error('CLOSE_DELIVERY_SUBMISSION_ID_MISSING');
      if(sub.assignedGrade!==undefined&&sub.assignedGrade!==null){counts.publishedPreserved++;return;}
      const state=String(sub.state||'').toUpperCase();
      const delivered=state==='TURNED_IN'||state==='RETURNED';
      if(!['TURNED_IN','RETURNED','NEW','CREATED','RECLAIMED_BY_STUDENT'].includes(state))throw new Error('CLOSE_DELIVERY_UNKNOWN_STATE');
      const late=delivered&&sub.late===true;
      const pct=delivered?(late?policy.DELIVERY_LATE:policy.DELIVERY_ON_TIME):policy.DELIVERY_MISSING;
      if(!Number.isFinite(pct))throw new Error('CLOSE_DELIVERY_POLICY_INVALID');
      counts[delivered?(late?'late':'onTime'):'missing']++;
      const expected=Math.round(w.maxPoints*pct)/100;
      if(typeof sub.draftGrade==='number'&&Math.abs(sub.draftGrade-expected)<0.001){counts.unchanged++;return;}
      if(!readOnly){
        try{escribirCalificacionDraft_(courseId,w.classroomId,sub.id,expected);}
        catch(err){
          if(!/@ProjectPermissionDenied\b/.test(String(err&&err.message||err)))throw err;
          readOnly=true;
        }
      }
      if(readOnly){values[uid]=pct;counts.readOnly++;return;}
      const after=api.get(String(courseId),String(w.classroomId),String(sub.id));
      if(!verificarCalificacionDraft_(after,expected).ok)throw new Error('CLOSE_DELIVERY_READBACK_MISMATCH');
      byStudent[uid]=after;counts.written++;
    });
    if(readOnly)counts.readOnlyWorks.push({classroomId:w.classroomId,titulo:w.titulo});
  });
  return {counts:counts,derived:derived};
}
