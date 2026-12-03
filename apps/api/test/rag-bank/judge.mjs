import assert from 'node:assert/strict';

export const rubric = Object.freeze({
  fidelidad: 'La evidencia sustenta la afirmación, incluidas sus condiciones.',
  cita: 'La cita apunta al documento y versión que respaldan la afirmación.',
  completitud: 'La respuesta cubre el criterio sin omitir condiciones.',
  abstencion: 'La respuesta se abstiene cuando falta evidencia.',
});

export const rubricFields = Object.keys(rubric);

export async function judge(input, adapter, config = {}) {
  const { modeloPrincipal = 'principal', modeloRespaldo = 'juez-simulado' } = config;
  assert.ok(modeloPrincipal && modeloRespaldo && modeloPrincipal !== modeloRespaldo,
    'El juez debe configurarse con un modelo distinto del principal');
  assert.ok(rubricFields.every((key) => typeof input.rubrica[key] === 'string' && input.rubrica[key].trim()));
  const result = await adapter({ ...input, modelo: modeloRespaldo });
  assert.equal(result.length, input.afirmaciones.length);
  for (const [index, item] of result.entries()) {
    assert.equal(item.afirmacion, input.afirmaciones[index]);
    for (const field of rubricFields) {
      assert.ok(item[field] === null || (typeof item[field] === 'number' && item[field] >= 0 && item[field] <= 1),
        `${field}: la puntuación debe estar entre 0 y 1 o ser null`);
    }
  }
  return { modelo: modeloRespaldo, afirmaciones: result };
}
