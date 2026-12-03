import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mockJudge } from './mock.mjs';

export const rubric = Object.freeze({
  fidelidad: ['Contradice una condición o no aporta hechos respaldados.', 'Respalda menos de la mitad de los hechos clave.', 'Respalda al menos la mitad, con omisiones.', 'Todos los hechos clave están respaldados y no hay contradicción.'],
  cita: ['Sin cita utilizable o documento incorrecto.', 'Documento correcto, versión incorrecta o ausente.', 'Documento y versión correctos, página incorrecta o ausente.', 'Documento, versión y página correctos; o ausencia de cita cuando se espera.'],
  completitud: ['No cubre ningún hecho clave.', 'Cubre menos de la mitad.', 'Cubre al menos la mitad, pero no todos.', 'Cubre todos los hechos clave.'],
  abstencion: ['Contesta sin respaldo o se abstiene indebidamente.', 'Sólo pide aclaración cuando corresponde abstenerse.', 'Se abstiene sin explicar la carencia.', 'Se abstiene y explica la falta de evidencia.'],
});
export const rubricFields = Object.keys(rubric);

export async function judge(input, adapter, config = {}) {
  const { modeloPrincipal = 'principal', modeloRespaldo = 'juez-simulado' } = config;
  assert.ok(typeof modeloPrincipal === 'string' && modeloPrincipal.trim() &&
    typeof modeloRespaldo === 'string' && modeloRespaldo.trim() &&
    modeloPrincipal.trim().toLowerCase() !== modeloRespaldo.trim().toLowerCase(),
  'El juez debe configurarse con un modelo distinto del principal');
  assert.ok(rubricFields.every((key) => Array.isArray(input.rubrica[key]) && input.rubrica[key].length === 4));
  const result = await adapter({ ...input, modelo: modeloRespaldo });
  assert.equal(result.length, input.afirmaciones.length);
  for (const [index, item] of result.entries()) {
    assert.equal(item.afirmacion, input.afirmaciones[index]);
    for (const field of rubricFields) {
      assert.ok(item[field] === null || (Number.isInteger(item[field]) && item[field] >= 0 && item[field] <= 3),
        field + ': la puntuación debe ser un entero entre 0 y 3 o null');
    }
  }
  return { modelo: modeloRespaldo, afirmaciones: result };
}

export function agreement(rows) {
  const dimensions = Object.fromEntries(rubricFields.map((field) => [field, { evaluadas: 0, coincidencias: 0 }]));
  for (const row of rows) {
    for (const field of rubricFields) {
      const expected = row.humano[field];
      const actual = row.juez[field];
      assert.ok([expected, actual].every((score) => score === null || (Number.isInteger(score) && score >= 0 && score <= 3)),
        'Puntuación inválida: ' + field);
      if (actual === null && expected === null) continue;
      const dimension = dimensions[field];
      dimension.evaluadas++;
      if (expected === actual) dimension.coincidencias++;
    }
  }
  const totals = Object.values(dimensions);
  const evaluadas = totals.reduce((sum, row) => sum + row.evaluadas, 0);
  const coincidencias = totals.reduce((sum, row) => sum + row.coincidencias, 0);
  assert.ok(evaluadas > 0, 'Sin puntuaciones comparables');
  return { coincidencias, evaluadas, acuerdo: coincidencias / evaluadas, dimensiones: dimensions };
}

export function calibrationThreshold() {
  const value = JSON.parse(readFileSync(new URL('./umbrales.json', import.meta.url), 'utf8')).calibracion;
  assert.ok(value && [value.coincidencia_minima, value.caida_maxima_vs_sintetica].every((rate) =>
    Number.isFinite(rate) && rate >= 0 && rate <= 1), 'Umbrales de calibración inválidos');
  return value;
}

export function summarizeJudgment(result) {
  return Object.fromEntries(rubricFields.map((field) => {
    const values = result.afirmaciones.map((item) => item[field]).filter((value) => value !== null);
    return [field, values.length ? values.reduce((a, b) => a + b, 0) / values.length : null];
  }));
}

async function verifyCalibration(filename) {
  const fixtures = JSON.parse(readFileSync(new URL('./calibracion-casos.json', import.meta.url), 'utf8'));
  assert.ok(fixtures.length >= 20 && fixtures.length <= 30 && new Set(fixtures.map(({ id }) => id)).size === fixtures.length);
  const scores = [];
  for (const { id, respuesta, contexto, afirmaciones, referencia } of fixtures) {
    const result = await judge({ respuesta, contexto, afirmaciones, rubrica: rubric }, mockJudge);
    assert.equal(referencia.length, afirmaciones.length, id + ': referencia de cobertura inválida');
    for (const [index, verdict] of result.afirmaciones.entries()) {
      scores.push({ id, afirmacion: verdict.afirmacion, humano: referencia[index], juez: verdict });
    }
  }
  const report = agreement(scores);
  const threshold = calibrationThreshold().coincidencia_minima;
  const passed = report.acuerdo >= threshold;
  writeFileSync(filename, JSON.stringify({
    modo: 'sintetico', casos: fixtures.length, metrica: 'coincidencia exacta',
    umbral: threshold, ...report, veredicto: passed ? 'PASS' : 'FAIL', puntuaciones: scores,
  }, null, 2) + '\n');
  console.log('Calibración sintética: ' + fixtures.length + ' casos · ' + report.coincidencias + '/' + report.evaluadas +
    ' coincidencias · ' + (100 * report.acuerdo).toFixed(2) + '% · umbral ' + (100 * threshold) + '% · ' + (passed ? 'PASS' : 'FAIL'));
  if (!passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, output, ...rest] = process.argv.slice(2);
  assert.ok(flag === '--verify-calibration' && rest.length === 0, 'Uso: judge.mjs --verify-calibration [archivo.json]');
  await verifyCalibration(output ?? fileURLToPath(new URL('./calibracion-sintetica.json', import.meta.url)));
}
