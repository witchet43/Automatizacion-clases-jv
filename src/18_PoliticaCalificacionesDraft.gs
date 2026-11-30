/**
 * Invariante global de calificaciones automáticas.
 * Los valores autorizados viven en ACADEMIC_POLICY.CLASSROOM.
 */
function escribirCalificacionDraft_(courseId, workId, submissionId, grade) {
  const value = Number(grade);
  if (!Number.isFinite(value)) throw new Error('La calificación automática debe ser numérica.');
  if (ACADEMIC_POLICY.CLASSROOM.AUTOMATIC_GRADE_FIELD !== 'draftGrade' || ACADEMIC_POLICY.CLASSROOM.AUTOMATIC_ASSIGNED_GRADE !== false) {
    throw new Error('La política canónica no autoriza publicar calificaciones automáticas.');
  }

  // Nunca borrar ni alterar la nota publicada por el profesor; el único
  // campo que escribe la automatización es draftGrade.
  Classroom.Courses.CourseWork.StudentSubmissions.patch(
    {draftGrade: value},
    String(courseId), String(workId), String(submissionId),
    {updateMask: 'draftGrade'}
  );
  return value;
}

function verificarCalificacionDraft_(submission, expected) {
  const draft = submission && submission.draftGrade !== undefined && submission.draftGrade !== null
    ? Number(submission.draftGrade) : null;
  const assigned = submission && submission.assignedGrade !== undefined && submission.assignedGrade !== null
    ? Number(submission.assignedGrade) : null;
  const value = Number(expected);
  return {
    ok: draft !== null && Math.abs(draft - value) <= 0.001 && assigned === null,
    draftGrade: draft,
    assignedGrade: assigned,
    esperado: value
  };
}

function politicaCalificacionAutomaticaDraft_() {
  return Object.freeze({
    campoEscritura: ACADEMIC_POLICY.CLASSROOM.AUTOMATIC_GRADE_FIELD,
    assignedGradeAutomatico: ACADEMIC_POLICY.CLASSROOM.AUTOMATIC_ASSIGNED_GRADE,
    assignedGradeSoloParaLimpiar: false,
    returnAutomatico: ACADEMIC_POLICY.CLASSROOM.AUTOMATIC_RETURN
  });
}


function registrarCalificacionesCalculadasDraft_(courseId,workId,payload) {
  const p=payload||{};
  if(p.confirmar!==true||!Array.isArray(p.calificaciones)||!p.calificaciones.length||p.calificaciones.length>100)
    throw new Error('CALCULATED_GRADES_INVALID');
  const work=Classroom.Courses.CourseWork.get(courseId,workId);
  if(work.state!=='PUBLISHED'||Number(work.maxPoints)!==100||
     !/^Calificación (Unidad [1-9][0-9]*|Final( del Curso)?)$/.test(String(work.title||'')))
    throw new Error('CALCULATED_TARGET_INVALID');
  const current=entregasPorAlumnoPublicacion_(courseId,workId);
  const seen=new Set();
  const goals=p.calificaciones.map(function(row){
    if(!row||typeof row.userId!=='string'||!/^\d+$/.test(row.userId)||seen.has(row.userId)||
       typeof row.grade!=='number'||!Number.isFinite(row.grade)||row.grade<0||row.grade>100)
      throw new Error('CALCULATED_ROW_INVALID');
    seen.add(row.userId);
    const sub=current[row.userId];
    if(!sub||!sub.id||sub.assignedGrade!=null)throw new Error('CALCULATED_SUBMISSION_INVALID_OR_PUBLISHED');
    return {uid:row.userId,submissionId:String(sub.id),grade:Math.round(row.grade)};
  });
  if(goals.length!==Object.keys(current).length)throw new Error('CALCULATED_ROSTER_MISMATCH');
  const changed=goals.filter(function(x){return !verificarCalificacionDraft_(current[x.uid],x.grade).ok;});
  changed.forEach(function(x){
    const latest=Classroom.Courses.CourseWork.StudentSubmissions.get(courseId,workId,x.submissionId);
    if(String(latest.userId)!==x.uid||latest.assignedGrade!=null)throw new Error('CALCULATED_CONCURRENT_CHANGE');
    escribirCalificacionDraft_(courseId,workId,x.submissionId,x.grade);
  });
  for(let attempt=0;attempt<4;attempt++){
    if(attempt)Utilities.sleep(500*attempt);
    const after=entregasPorAlumnoPublicacion_(courseId,workId);
    if(Object.keys(after).length!==goals.length||goals.some(function(x){
      return !after[x.uid]||String(after[x.uid].id)!==x.submissionId||after[x.uid].assignedGrade!=null;
    }))throw new Error('CALCULATED_CONCURRENT_CHANGE');
    if(goals.every(function(x){return verificarCalificacionDraft_(after[x.uid],x.grade).ok;}))
      return {courseWorkId:String(workId),estadoCalificacion:'DRAFT_ONLY',actualizadas:changed.length,verificadas:goals.length};
  }
  throw new Error('CALCULATED_VERIFY_PENDING');
}
