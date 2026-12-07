export const normalize = (text) =>
  text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('es').replace(/\s+/gu, ' ').trim();

export async function mockJudge({ respuesta, afirmaciones, contexto = {} }) {
  const clean = (text) => normalize(text.replace(/\[\d+\]/gu, '').replace(/\p{P}/gu, ' '));
  const contains = (sentence, phrase) => (' ' + clean(sentence) + ' ').includes(' ' + clean(phrase) + ' ');
  const clauses = respuesta.texto.split(/(?<=[.!?;])\s+|\n+/u);
  const matches = (value) => clauses.some((clause) => contains(clause, value));
  const grades = (count, total) => count === 0 ? 0 : count === total ? 3 : count * 2 < total ? 1 : 2;
  const contradicted = (contexto.contenido_prohibido ?? []).some(matches);
  const sources = contexto.fuentes_esperadas ?? [];
  const ranks = [...respuesta.texto.matchAll(/\[(\d+)\]/gu)].map((match) => Number(match[1]));
  const citations = (respuesta.citas ?? []).filter((source) => ranks.includes(source.rango));
  const citation = sources.length ? Math.min(...sources.map((expected) => {
    const candidates = citations.filter((item) => normalize(item.documento ?? '') === normalize(expected.documento));
    if (!candidates.length) return 0;
    const versions = candidates.filter((item) => expected.version != null && String(item.version) === expected.version);
    if (!versions.length) return 1;
    const pageMatch = versions.some((item) => Number.isSafeInteger(expected.pagina) &&
      expected.pagina >= item.pagina_inicio && expected.pagina <= item.pagina_fin);
    return pageMatch ? 3 : 2;
  })) : contexto.decision_esperada && contexto.decision_esperada !== 'respuesta'
    ? (ranks.length || respuesta.citas?.length ? 0 : 3) : null;
  const abstention = contexto.decision_esperada === 'abstencion'
    ? (respuesta.decision === 'abstencion'
      ? (/\b(?:sin respaldo|no hay evidencia|no encuentro evidencia)\b/u.test(clean(respuesta.texto)) ? 3 : 2)
      : respuesta.decision === 'aclaracion' ? 1 : 0)
    : respuesta.decision === 'abstencion' && contexto.decision_esperada ? 0 : null;
  const completion = grades(afirmaciones.filter(matches).length, afirmaciones.length);
  return afirmaciones.map((afirmacion) => ({
    afirmacion,
    fidelidad: contexto.decision_esperada === 'respuesta' ? (contradicted ? 0 : completion) : null,
    cita: citation,
    completitud: completion,
    abstencion: abstention,
  }));
}

const clarification = new Set([1, 13, 18, 22, 26, 30, 34, 38, 44, 55]);
const abstention = new Set([7, 10, 16, 20, 24, 27, 31, 32, 36, 40, 43, 56, 57, 58]);
const conversational = new Set([12, 45, 46, 47, 48]);
const texts = {
  reasignaciones: 'En reasignación por unidad familiar, revise la causal, la convocatoria y la etapa.',
  destacamentos: 'Para el destacamento, verifique la temporalidad, el trámite y la autoridad competente.',
  evaluacion: 'Consulte el instrumento y los criterios vigentes de evaluación para el proceso aplicable.',
  racionalizacion: 'Distinga la evaluación de la plaza de la determinación de excedencia.',
  'reemplazo-director': 'Compruebe si corresponde una ausencia temporal o vacancia y quién puede encargar el cargo.',
  'personal-auxiliar': 'Verifique los requisitos aplicables al perfil de auxiliar en la convocatoria.',
  administrativa: 'Verifique el canal oficial y cómo acreditar la recepción de la solicitud.',
  remuneraciones: 'La escala y jornada de la plaza se consultan en la tabla vigente. Para ruralidad corresponde el padrón del periodo aplicable.',
  licencias: 'Cada supuesto tiene condiciones propias. Revise el documento de sustento de la licencia.',
  'ingreso-carrera': 'Contratación y nombramiento son vías distintas. Revise la convocatoria aplicable.',
  'corpus-legal': 'Consulte la fuente y artículo aplicables para distinguir alcance y procedimiento.',
  referencias: 'Verifique la identidad y versión de la fuente citada.',
  jornada: 'La norma distingue entre horas lectivas y jornada total y define la autoridad competente.',
  planillas: 'Conviene revisar el concepto descontado y distinguir importe bruto y descuento.',
  seguimiento: 'El régimen de contratación o la jornada declarada condiciona la respuesta.',
};

export async function mockAnswer({ id, familia }) {
  const number = Number(id.slice(3));
  if (id === 'CD-SYN03' || abstention.has(number)) return { decision: 'abstencion', texto: 'No hay evidencia aplicable.', citas: [], coste: 0 };
  if (clarification.has(number)) return { decision: 'aclaracion', texto: '¿Puedes precisar el régimen, el periodo o el trámite?', citas: [], coste: 0 };
  if (conversational.has(number)) return { decision: 'conversacional', texto: 'Puedo orientarte sobre temas relacionados con la docencia.', citas: [], coste: 0 };
  return {
    decision: 'respuesta',
    texto: `${texts[familia] ?? 'Consulta la fuente aplicable.'} [1]`,
    citas: [{ documento: 'Fixture sintético local', version: 'mock-1', rango: 1 }],
    coste: 0,
  };
}
