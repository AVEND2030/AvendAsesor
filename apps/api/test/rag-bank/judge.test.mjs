import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { bindReviewerRatings } from './judge-live.mjs';
import { agreement, judge, rubric } from './judge.mjs';
import { mockJudge } from './mock.mjs';

const input = {
  respuesta: { decision: 'respuesta', texto: 'Corresponde la jornada de 30 horas. [1]' },
  rubrica: rubric,
  afirmaciones: ['jornada de 30 horas', 'segunda escala'],
};

test('el juez simulado puntúa por afirmación y deja fidelidad sin calibrar', async () => {
  const result = await judge(input, mockJudge, { modeloPrincipal: 'principal', modeloRespaldo: 'respaldo' });
  assert.equal(result.modelo, 'respaldo');
  assert.deepEqual(result.afirmaciones.map(({ completitud, fidelidad }) => [completitud, fidelidad]), [[2, null], [2, null]]);
});

test('se rechaza usar el modelo principal como juez', async () => {
  await assert.rejects(judge(input, () => assert.fail('adaptador invocado'), { modeloPrincipal: 'mismo', modeloRespaldo: 'mismo' }), /distinto del principal/);
});

test('se rechaza una rúbrica mal puntuada', async () => {
  const invalid = async () => (await mockJudge(input)).map((item) => ({ ...item, fidelidad: 4 }));
  await assert.rejects(judge(input, invalid), /puntuación/);
});

test('acuerdo exacto cuenta la omisión unilateral como desacuerdo', () => {
  const sample = { fidelidad: 3, cita: null, completitud: 2, abstencion: null };
  const result = agreement([{ humano: sample, juez: { ...sample, fidelidad: null } }]);
  assert.equal(result.evaluadas, 2);
  assert.equal(result.acuerdo, 0.5);
});

test('calibración live vincula 24 respuestas al SHA sin compartir la nota de los revisores', () => {
  const cases = Array.from({ length: 24 }, (_, i) => ({
    id: 'CD-' + String(i + 1).padStart(3, '0'), pregunta: 'pregunta', historial: [],
    decision_esperada: 'respuesta', afirmaciones_clave: ['regla'], fuentes_esperadas: [], contenido_prohibido: [],
  }));
  const evidence = Buffer.from(JSON.stringify({ modo: 'live', resultados: cases.map((entry) => ({
    caso_id: entry.id, ejecuciones: [{ texto: 'regla', decision_obtenida: 'respuesta', citas_obtenidas: [] }],
  })) }));
  const reviews = {
    sha256_evidencia: createHash('sha256').update(evidence).digest('hex'),
    revisores: ['R1', 'R2'],
    casos: cases.map((entry) => ({ id: entry.id, evidencia: 'Dictamen común, anexo 1', fuentes: [{ documento: 'D', version: '1', pagina: 2, extracto: 'regla' }],
      puntuaciones: [{ fidelidad: 3, cita: 3, completitud: 3, abstencion: 0 }] })),
  };
  const bound = bindReviewerRatings(evidence, reviews, cases);
  assert.equal(bound.length, 24);
  assert.ok(!JSON.stringify(bound[0].input).includes('puntuaciones'));
  assert.throws(() => bindReviewerRatings(Buffer.concat([evidence, Buffer.from(' ')]), reviews, cases), /no corresponden/);
  assert.throws(() => bindReviewerRatings(evidence, { ...reviews, revisores: ['R1', 'R1'] }, cases), /distintos/);
  assert.throws(() => bindReviewerRatings(evidence, { ...reviews, revisores: ['Ana Pérez', 'Ana Perez'] }, cases), /distintos/);
});
