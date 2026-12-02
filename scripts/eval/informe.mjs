/**
 * Generador de informes del corredor — AVEND ASESOR.
 *
 * Produce un Markdown legible para el triage humano (y para adjuntar a la
 * cola de revisión) y conserva los números que exige la documentación del
 * RAG: tasa de aprobación, cobertura por caso y clasificación R/G/C/E/X.
 */

import { CATEGORIAS } from './clasificacion.mjs';
import { fechaLegible, recortar } from './utilidades.mjs';

const ETIQUETA_TIPO = {
  respuesta: 'respuesta',
  aclaracion: 'aclaración',
  abstencion: 'abstención',
  conversacional: 'conversacional',
  error: 'ERROR',
};

/**
 * Resume los resultados de una corrida.
 *
 * @returns {Object} Métricas agregadas: totales, tasa de aprobación sobre
 *   casos «lista», cobertura media y conteo por categoría.
 */
export function resumir(resultados) {
  const lista = resultados.filter((r) => r.caso.estado === 'lista');
  const aprobadosLista = lista.filter((r) => r.evaluacion.aprobado);
  const evaluables = resultados.filter((r) => r.resultado.tipo !== 'error');
  const porCategoria = {};
  for (const resultado of resultados) {
    const categoria = resultado.clasificacion?.categoria;
    if (categoria) {
      porCategoria[categoria] = (porCategoria[categoria] ?? 0) + 1;
    }
  }
  return {
    total: resultados.length,
    totalLista: lista.length,
    aprobadosLista: aprobadosLista.length,
    tasaAprobacion: lista.length
      ? aprobadosLista.length / lista.length
      : null,
    coberturaMedia: evaluables.length
      ? evaluables.reduce(
          (total, r) => total + (r.evaluacion.cobertura ?? 0),
          0,
        ) / evaluables.length
      : null,
    porCategoria,
    fallos: resultados.filter((r) => !r.evaluacion.aprobado),
  };
}

/**
 * Compara las métricas de la corrida con la línea base (trinquete).
 *
 * @returns {{veredicto: string, exito: boolean, exitoDetalle: string}}
 */
export function compararLineaBase(resumen, lineaBase, tolerancia) {
  if (resumen.totalLista === 0) {
    return {
      veredicto: 'PUERTA NO ACTIVA',
      exito: true,
      exitoDetalle:
        'No hay casos con estado «lista»: la línea base no se aplica todavía. Valide casos y ejecute --actualizar-linea-base.',
    };
  }
  if ((lineaBase?.casosLista ?? 0) === 0) {
    return {
      veredicto: 'SIN LÍNEA BASE',
      exito: true,
      exitoDetalle:
        'La línea base no está establecida. Ejecute node scripts/eval/corredor.mjs --actualizar-linea-base y commitea linea-base.json.',
    };
  }
  if (resumen.totalLista < lineaBase.casosLista) {
    return {
      veredicto: 'REGRESIÓN',
      exito: false,
      exitoDetalle: `El banco validado se redujo: ${resumen.totalLista} casos «lista» frente a ${lineaBase.casosLista} registrados.`,
    };
  }
  const minimo = lineaBase.tasaAprobacion - tolerancia;
  if (resumen.tasaAprobacion < minimo) {
    return {
      veredicto: 'REGRESIÓN',
      exito: false,
      exitoDetalle: `Tasa de aprobación ${(resumen.tasaAprobacion * 100).toFixed(
        1,
      )}% por debajo del mínimo ${(minimo * 100).toFixed(1)}% (línea base ${(
        lineaBase.tasaAprobacion * 100
      ).toFixed(1)}%, tolerancia ${(tolerancia * 100).toFixed(1)}%).`,
    };
  }
  return {
    veredicto: 'ESTABLE',
    exito: true,
    exitoDetalle: `Tasa de aprobación ${(resumen.tasaAprobacion * 100).toFixed(
      1,
    )}% ≥ mínimo ${(minimo * 100).toFixed(1)}%.`,
  };
}

/** Genera el informe Markdown completo de la corrida. */
export function generarInforme({ config, resultados, resumen, lineaBase, comparacion }) {
  const lineas = [];
  lineas.push('# Informe de evaluación RAG — AVEND ASESOR');
  lineas.push('');
  lineas.push(`- Fecha: ${fechaLegible()} UTC`);
  lineas.push(`- API: ${config.api}`);
  lineas.push(
    `- Modo: heurística${config.conJuez ? ' + juez LLM (' + config.modeloJuez + ')' : ''}`,
  );
  lineas.push(
    `- Casos: ${resumen.total} (lista: ${resumen.totalLista}, borrador: ${
      resumen.total - resumen.totalLista
    }) · umbral de aprobación: ${config.umbral}/100`,
  );
  lineas.push('');

  lineas.push('## Resumen');
  lineas.push('');
  lineas.push('| Indicador | Valor |');
  lineas.push('| --- | --- |');
  lineas.push(
    `| Tasa de aprobación (casos lista) | ${
      resumen.tasaAprobacion === null
        ? 'n/a (sin casos lista)'
        : `${(resumen.tasaAprobacion * 100).toFixed(1)}% (${resumen.aprobadosLista}/${resumen.totalLista})`
    } |`,
  );
  lineas.push(
    `| Cobertura media de puntos clave | ${
      resumen.coberturaMedia === null
        ? 'n/a'
        : `${(resumen.coberturaMedia * 100).toFixed(1)}%`
    } |`,
  );
  lineas.push(
    `| Fallos totales (incluye borradores) | ${resumen.fallos.length} |`,
  );
  const categorias = Object.entries(resumen.porCategoria);
  lineas.push(
    `| Clasificación R/G/C/E/X | ${
      categorias.length
        ? categorias.map(([k, v]) => `${k}=${v}`).join(' · ')
        : 'sin fallos clasificables'
    } |`,
  );
  lineas.push('');
  lineas.push(`**Trinquete:** ${comparacion.veredicto} — ${comparacion.exitoDetalle}`);
  lineas.push('');

  lineas.push('## Resultados por caso');
  lineas.push('');
  lineas.push(
    '| ID | Dominio | Esperado | Obtenido | Cob. | Cita | Punt. | Cat. | Estado |',
  );
  lineas.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of resultados) {
    const cita = r.resultado_esperado.debe_citar
      ? r.evaluacion.citas
        ? 'sí'
        : 'no'
      : '—';
    lineas.push(
      `| ${r.caso.id} | ${r.caso.dominio} | ${
        ETIQUETA_TIPO[r.resultado_esperado.tipo] ?? r.resultado_esperado.tipo
      } | ${ETIQUETA_TIPO[r.resultado.tipo] ?? r.resultado.tipo} | ${(
        r.evaluacion.cobertura * 100
      ).toFixed(0)}% | ${cita} | ${r.evaluacion.puntuacion}/100 | ${
        r.clasificacion?.categoria ?? '—'
      } | ${r.evaluacion.aprobado ? 'APROBADO' : 'FALLA'} |`,
    );
  }
  lineas.push('');

  if (resumen.fallos.length) {
    lineas.push('## Fallos y clasificación para triage');
    lineas.push('');
    for (const r of resumen.fallos) {
      const clasificacion = r.clasificacion ?? {};
      lineas.push(`### ${r.caso.id} — ${r.caso.titulo}`);
      lineas.push('');
      lineas.push(`- Consulta: ${recortar(r.caso.turnos?.join(' → ') ?? r.caso.pregunta, 200)}`);
      lineas.push(
        `- Esperado: ${ETIQUETA_TIPO[r.resultado_esperado.tipo] ?? r.resultado_esperado.tipo} · Obtenido: ${
          ETIQUETA_TIPO[r.resultado.tipo] ?? r.resultado.tipo
        } (${r.resultado.tipo === 'error' ? r.resultado.detalle : `latencia ${r.resultado.latenciaMs} ms`})`,
      );
      const ausentes = (r.evaluacion.puntos ?? [])
        .filter((punto) => !punto.presente)
        .map((punto) => punto.punto);
      if (ausentes.length) {
        lineas.push(`- Puntos no verificados: ${ausentes.join(' · ')}`);
      }
      if (r.evaluacion.normas_faltantes?.length) {
        lineas.push(`- Normas esperadas no citadas: ${r.evaluacion.normas_faltantes.join(' · ')}`);
      }
      lineas.push(
        `- Clasificación: ${clasificacion.categoria ?? '—'} (${clasificacion.confianza ?? ''}) — ${clasificacion.razon ?? ''}`,
      );
      if (clasificacion.categoria && CATEGORIAS[clasificacion.categoria]) {
        lineas.push(`- Paso siguiente: ${CATEGORIAS[clasificacion.categoria].paso}`);
      }
      if (r.evaluacion.juez?.observaciones) {
        lineas.push(`- Juez LLM: ${r.evaluacion.juez.observaciones}`);
        if (r.evaluacion.juez.alucinacion_sospechada) {
          lineas.push('- Juez LLM: **sospecha de alucinación señalada**.');
        }
      }
      lineas.push(`- Respuesta (extracto): «${recortar(r.resultado.texto)}»`);
      lineas.push('');
    }
  } else {
    lineas.push('## Fallos');
    lineas.push('');
    lineas.push('Sin fallos en esta corrida.');
    lineas.push('');
  }

  lineas.push('## Próximos pasos sugeridos');
  lineas.push('');
  const conteo = resumen.porCategoria;
  const sugerencias = [];
  if (conteo.X) sugerencias.push('- X: atender primero la infraestructura/proveedor; los demás fallos no son medibles hasta que el API responda.');
  if (conteo.R) sugerencias.push('- R: agrupar los fallos de recuperación por tema antes de tocar código: suelen compartir carril o umbral.');
  if (conteo.G) sugerencias.push('- G: revisar el prompt y la verificación por afirmación de los casos señalados; uno a uno, con evidencia guardada.');
  if (conteo.C) sugerencias.push('- C: elevar a curaduría la lista de temas sin documento aprobado; es su cola, no la del código.');
  if (conteo.E) sugerencias.push('- E: revisar la consolidación de citas de las fuentes indicadas en cada caso.');
  if (!sugerencias.length) sugerencias.push('- Consolidar la mejora: ejecutar --actualizar-linea-base si la tasa mejoró, y commitear el resultado.');
  lineas.push(...sugerencias);
  lineas.push('');
  lineas.push('---');
  lineas.push('');
  lineas.push(
    'Este informe lo genera `scripts/eval/corredor.mjs`. La clasificación automática es una hipótesis con confianza declarada; el triage humano confirma C frente a R con el inventario documental.',
  );
  return lineas.join('\n');
}
