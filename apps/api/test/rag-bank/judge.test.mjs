import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judge, rubric } from './judge.mjs';
import { mockJudge } from './mock.mjs';

const input = {
  respuesta: { decision: 'respuesta', texto: 'Corresponde la jornada de 30 horas. [1]' },
  rubrica: rubric,
  afirmaciones: ['jornada de 30 horas', 'segunda escala'],
};

test('el juez simulado puntúa por afirmación y deja fidelidad sin calibrar', async () => {
  const result = await judge(input, mockJudge, { modeloPrincipal: 'principal', modeloRespaldo: 'respaldo' });
  assert.equal(result.modelo, 'respaldo');
  assert.deepEqual(result.afirmaciones.map(({ completitud, fidelidad }) => [completitud, fidelidad]), [[1, null], [0, null]]);
});

test('se rechaza usar el modelo principal como juez', async () => {
  await assert.rejects(judge(input, () => assert.fail('adaptador invocado'), { modeloPrincipal: 'mismo', modeloRespaldo: 'mismo' }), /distinto del principal/);
});

test('se rechaza una rúbrica mal puntuada', async () => {
  const invalid = async () => (await mockJudge(input)).map((item) => ({ ...item, fidelidad: 2 }));
  await assert.rejects(judge(input, invalid), /puntuación/);
});
