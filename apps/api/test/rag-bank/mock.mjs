export const normalize = (text) =>
  text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('es').replace(/\s+/gu, ' ').trim();

export async function mockJudge({ respuesta, afirmaciones }) {
  return afirmaciones.map((afirmacion) => ({
    afirmacion,
    fidelidad: null,
    cita: null,
    completitud: Number(normalize(respuesta.texto).includes(normalize(afirmacion))),
    abstencion: null,
  }));
}

const clarification = new Set([1, 5, 13, 18, 22, 26, 30, 34, 38, 44]);
const abstention = new Set([6, 7, 16, 20, 24, 27, 31, 36, 40, 43, 56, 57, 58]);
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
