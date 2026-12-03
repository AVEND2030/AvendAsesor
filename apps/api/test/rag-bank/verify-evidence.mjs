import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadBank } from './validate.mjs';

const [directory, requested = '3'] = process.argv.slice(2);
const repeat = Number(requested);
assert.ok(directory && Number.isSafeInteger(repeat) && repeat > 0);
const files = readdirSync(directory).filter((name) => /^\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.json$/u.test(name));
assert.equal(files.length, 1, 'Debe existir exactamente una evidencia fechada');
const report = JSON.parse(readFileSync(join(directory, files[0]), 'utf8'));
assert.equal(report.modo, 'mock');
assert.equal(report.repeticiones, repeat);
assert.ok(Number.isFinite(Date.parse(report.inicio_utc)));
const cases = loadBank();
assert.deepEqual(report.resultados.map(({ caso_id }) => caso_id), cases.map(({ id }) => id));
for (const row of report.resultados) {
  assert.equal(row.resultado, 'pass');
  assert.equal(row.ejecuciones.length, repeat);
  assert.equal(row.estabilidad, repeat > 1 ? true : null);
}
const families = new Set(cases.map(({ familia }) => familia));
assert.equal(report.indicadores.length, families.size);
const check = (metric) => {
  assert.ok(Number.isSafeInteger(metric.n) && metric.n >= 0);
  assert.ok(metric.n === 0 ? metric.valor === null : Number.isFinite(metric.valor) && metric.valor >= 0);
};
for (const row of report.indicadores) {
  assert.ok(families.delete(row.familia));
  const familyCases = cases.filter(({ familia }) => familia === row.familia);
  assert.equal(row.casos, familyCases.length);
  for (const key of ['fidelidad', 'cita_correcta', 'completitud', 'abstencion', 'estabilidad']) {
    check(row[key]);
    if (row[key].n) assert.ok(row[key].valor <= 1);
  }
  assert.equal(row.estabilidad.n, repeat > 1 ? row.casos : 0);
  assert.equal(row.coste_latencia.coste_medio.n, row.casos * repeat);
  assert.equal(row.coste_latencia.coste_medio.valor, 0);
  assert.equal(row.coste_latencia.latencia_media_ms.n, row.casos * repeat);
  check(row.coste_latencia.latencia_media_ms);
}
console.log(files[0] + ': 1 evidencia, ' + cases.length + ' casos × ' + repeat +
  ', ' + report.indicadores.length + ' familias × 6 indicadores');
