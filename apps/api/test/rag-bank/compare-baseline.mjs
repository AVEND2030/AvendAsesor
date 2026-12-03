import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateThresholdConfig } from './validate.mjs';

const metrics = ['fidelidad', 'cita_correcta', 'completitud', 'abstencion', 'estabilidad', 'coste_usd', 'latencia_ms'];
const operational = new Set(['coste_usd', 'latencia_ms']);
const metricOf = (row, key) => {
  if (key === 'coste_usd') return row.coste_latencia.coste_medio;
  if (key === 'latencia_ms') return row.coste_latencia.latencia_media_ms;
  return row[key];
};

export function compareBaselines(previous, current, config = validateThresholdConfig()) {
  assert.ok(previous.version_runner && previous.version_runner === current.version_runner &&
    previous.repeticiones === 3 && current.repeticiones === 3, 'Versiones o repeticiones incompatibles');
  assert.ok(['mock', 'live'].includes(previous.modo) && ['mock', 'live'].includes(current.modo), 'Modos de referencia inválidos');
  const sameMode = previous.modo === current.modo;
  const a = sameMode ? previous.cohorte : previous.cohorte_live;
  const b = sameMode ? current.cohorte : current.cohorte_live;
  assert.ok(/^[a-f0-9]{64}$/u.test(a?.hash) && a.hash === b?.hash && a.casos === b.casos,
    'Cohortes incompatibles: cambió el banco, el oráculo o la cobertura. Genere un mock de la misma cohorte.');

  const familyCount = Object.keys(config).length;
  const byFamily = (cohort) => {
    const rows = new Map(cohort.indicadores.map((row) => [row.familia, row]));
    assert.equal(rows.size, familyCount, 'Número de familias de la línea base inválido');
    assert.equal(cohort.indicadores.length, familyCount, 'Familias duplicadas en la línea base');
    return rows;
  };
  const left = byFamily(a);
  const right = byFamily(b);
  const detail = [];
  for (const [family, { delta_maximo: limit }] of Object.entries(config)) {
    const before = left.get(family);
    const after = right.get(family);
    assert.ok(before && after && before.casos === after.casos, family + ': familia ausente o incompatible');
    for (const indicator of metrics) {
      const p = metricOf(before, indicator);
      const c = metricOf(after, indicator);
      assert.ok(p && c && p.denominador === c.denominador, family + '/' + indicator + ': denominadores incompatibles');
      for (const value of [p, c]) {
        assert.ok(Number.isSafeInteger(value.denominador) && value.denominador > 0 &&
          Number.isSafeInteger(value.n) && value.n >= 0 && value.n <= value.denominador &&
          (value.n ? Number.isFinite(value.valor) && value.valor >= 0 &&
            (operational.has(indicator) || value.valor <= 1) : value.valor === null),
        family + '/' + indicator + ': métrica inválida');
      }
      const delta = p.valor === null || c.valor === null ? null : c.valor - p.valor;
      const comparable = sameMode || !operational.has(indicator);
      const deterioration = operational.has(indicator) ? delta : -delta;
      const regression = comparable && ((p.n > 0 && c.n === 0) ||
        (delta !== null && deterioration - limit[indicator] > 1e-12));
      detail.push({
        familia: family, indicador: indicator,
        anterior: p.valor, actual: c.valor, delta, regresion: regression,
        mediciones_anterior: p.n + '/' + p.denominador,
        mediciones_actual: c.n + '/' + c.denominador,
        criterio: comparable ? 'umbral ' + limit[indicator] : 'diagnóstico entre modos',
      });
    }
  }
  return detail;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [previous, current, ...extra] = process.argv.slice(2);
  assert.ok(previous && current && !extra.length, 'Uso: compare-baseline.mjs <anterior.json> <actual.json>');
  const [a, b] = [previous, current].map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const results = compareBaselines(a, b);
  console.table(results);
  const count = results.filter(({ regresion }) => regresion).length;
  console.log('Regresiones: ' + count + ' (' + results.length + ' comparaciones)');
  if (count) process.exitCode = 1;
}
