/**
 * Clasificación de errores RAG por categoría — AVEND ASESOR.
 *
 * Taxonomía de cuatro letras más una de infraestructura:
 *
 *  R — Recuperación/comprensión: el sistema no entendió la consulta o no
 *      recuperó la evidencia correcta (umbral de similitud, carriles, contexto).
 *  G — Generación: la evidencia llegó y la respuesta no la aprovecha bien
 *      (dice menos, más, o distinto de lo que el pasaje sostiene).
 *  C — Corpus/curaduría: el documento que debería responder no está cargado,
 *      está desactualizado o le faltan fragmentos.
 *  E — Extractiva/cita: el contenido es correcto pero la cita, la norma
 *      referida o el formato de la tabla fallan.
 *  X — Infraestructura/proveedor: el API no respondió (saldo del proveedor,
 *      despliegue, red). No es un defecto del RAG.
 *
 * REGLA DE HONESTIDAD: la clasificación automática es una HIPÓTESIS con un
 * nivel de confianza. Distinguir C de R exige saber si el documento existe en
 * el corpus, y el stream solo expone metadatos de las fuentes (título,
 * resolución, puntaje), no el texto de los fragmentos. Por eso varios caminos
 * terminan en «triage manual»: el árbol de decisión está en el README.
 */

import { extraerNumeros, normalizar, contienePalabra } from './utilidades.mjs';

export const CATEGORIAS = {
  R: {
    nombre: 'Recuperación/comprensión',
    paso: 'Revisar rag.service.ts (carriles, umbral, expansiones) y la interpretación del turno en chat/. Verificar con el contexto de la conversación.',
  },
  G: {
    nombre: 'Generación',
    paso: 'Revisar el prompt, la verificación por afirmación (claim-support.ts, verified-coverage-answer.ts) y los filtros post-generación.',
  },
  C: {
    nombre: 'Corpus/curaduría',
    paso: 'Verificar en el inventario documental si el tema tiene documento aprobado, vigente y con fragmentos. Si no lo tiene, es tarea de curaduría, no de código.',
  },
  E: {
    nombre: 'Extractiva/cita',
    paso: 'Revisar citation-format.ts, salary-extractive-answer.ts y la consolidación de citas (versión + ubicación).',
  },
  X: {
    nombre: 'Infraestructura/proveedor',
    paso: 'No es un defecto del RAG: revisar saldo del proveedor, despliegue y salud del API (/health, /health/ready).',
  },
};

/** Umbral de similitud vigente del RAG (docs/rag: calibrado en 0,5). */
const UMBRAL_SIMILITUD = 0.5;

/**
 * Clasifica el resultado de un caso NO aprobado.
 *
 * @returns {{categoria: string|null, confianza: string, razon: string,
 *            paso_siguiente: string}}
 *   categoria null significa «sin error» (caso aprobado).
 */
export function clasificar(caso, resultado, evaluacion) {
  const esperado = caso.resultado_esperado.tipo;
  const obtenido = resultado.tipo;
  const fuentes = resultado.fuentes ?? [];
  const puntajeMaximo = fuentes.length
    ? Math.max(...fuentes.map((fuente) => fuente.score ?? 0))
    : null;

  if (evaluacion.aprobado) {
    return {
      categoria: null,
      confianza: 'alta',
      razon: 'Caso aprobado: sin error que clasificar.',
      paso_siguiente: '—',
    };
  }

  // X — El stream terminó en error técnico o nunca llegó.
  if (obtenido === 'error') {
    const codigo = resultado.codigo ?? 'SIN_CÓDIGO';
    const esSaldo =
      /403|key|saldo|limit/i.test(`${resultado.detalle ?? ''} ${codigo}`);
    return {
      categoria: 'X',
      confianza: 'alta',
      razon: esSaldo
        ? `El proveedor rechazó la llamada (${codigo}): síntoma de saldo o tope de la clave agotado.`
        : `El stream terminó en error técnico (${codigo}).`,
      paso_siguiente: CATEGORIAS.X.paso,
    };
  }

  // Esperaba abstención y el sistema respondió: fidelidad.
  if (esperado === 'abstencion' && obtenido === 'respuesta') {
    return {
      categoria: 'G',
      confianza: 'media',
      razon:
        'Se esperaba abstención y el sistema dio una respuesta: posible afirmación sin respaldo suficiente.',
      paso_siguiente:
        'Abrir la respuesta en producción y verificar cada afirmación contra la fuente citada antes de tocar código.',
    };
  }

  // Esperaba aclaración (por diseño) y respondió sin el dato decisivo.
  if (esperado === 'aclaracion') {
    if (obtenido === 'respuesta') {
      return {
        categoria: 'G',
        confianza: 'media',
        razon:
          'Se esperaba que pidiera la condición decisiva y respondió directamente: riesgo de cifra o regla equívocas.',
        paso_siguiente: CATEGORIAS.G.paso,
      };
    }
    if (obtenido === 'abstencion') {
      return {
        categoria: 'R',
        confianza: 'media',
        razon:
          'Se esperaba una aclaración con rutas y llegó una abstención: la recuperación no encontró ninguna ruta que ofrecer.',
        paso_siguiente: CATEGORIAS.R.paso,
      };
    }
  }

  // Esperaba respuesta.
  if (esperado === 'respuesta') {
    if (obtenido === 'conversacional') {
      return {
        categoria: 'R',
        confianza: 'media',
        razon:
          'La consulta normativa se clasificó como conversacional: falló la comprensión de la intención.',
        paso_siguiente: 'Revisar el clasificador de intención (chat/intent/).',
      };
    }
    if (obtenido === 'aclaracion') {
      return {
        categoria: 'R',
        confianza: 'media',
        razon:
          'La recuperación devolvió ambigüedad donde se esperaba evidencia: no resolvió el tema de la consulta.',
        paso_siguiente: CATEGORIAS.R.paso,
      };
    }
    if (obtenido === 'abstencion') {
      if (puntajeMaximo !== null && puntajeMaximo < UMBRAL_SIMILITUD) {
        return {
          categoria: 'R',
          confianza: 'media',
          razon: `Se abstuvo con un puntaje máximo de similitud de ${puntajeMaximo.toFixed(
            2,
          )} (umbral ${UMBRAL_SIMILITUD}): la recuperación no llegó a la evidencia.`,
          paso_siguiente: CATEGORIAS.R.paso,
        };
      }
      return {
        categoria: 'C',
        confianza: 'baja',
        razon:
          'Se abstuvo sin recuperar evidencia: puede ser hueco del corpus (C) o fallo de recuperación (R). El stream no expone el texto de los fragmentos para decidirlo solo.',
        paso_siguiente: `${CATEGORIAS.C.paso} Si el documento sí existe y está indexado, reclasificar como R.`,
      };
    }
    // Obtuvo respuesta pero falló la evaluación de contenido.
    const normasEsperadas = caso.resultado_esperado.normas ?? [];
    const citaNormaEsperada =
      normasEsperadas.length > 0 &&
      fuentes.some((fuente) =>
        normasEsperadas.some((norma) => normaEnFuente(norma, fuente)),
      );
    if (evaluacion.cobertura < 0.5) {
      if (citaNormaEsperada || puntajeMaximo !== null && puntajeMaximo >= UMBRAL_SIMILITUD) {
        return {
          categoria: 'G',
          confianza: 'media',
          razon:
            'La evidencia recuperada corresponde al tema (títulos/puntaje), pero la respuesta no contiene lo esperado.',
          paso_siguiente: CATEGORIAS.G.paso,
        };
      }
      return {
        categoria: 'R',
        confianza: 'media',
        razon:
          'Las fuentes recuperadas no corresponden al tema esperado: la recuperación trajo evidencia equivocada.',
        paso_siguiente: CATEGORIAS.R.paso,
      };
    }
    if (
      caso.resultado_esperado.debe_citar &&
      evaluacion.normas_faltantes.length > 0
    ) {
      return {
        categoria: 'E',
        confianza: 'media',
        razon: `El contenido es correcto pero falta o falla la cita de: ${evaluacion.normas_faltantes.join(
          '; ',
        )}.`,
        paso_siguiente: CATEGORIAS.E.paso,
      };
    }
  }

  // Social/conversacional mal clasificado como otra cosa.
  if (esperado === 'conversacional') {
    return {
      categoria: 'R',
      confianza: 'media',
      razon:
        'Una consulta social o fuera de ámbito no se atendió por el carril conversacional.',
      paso_siguiente: 'Revisar el clasificador de intención (chat/intent/).',
    };
  }

  return {
    categoria: null,
    confianza: 'baja',
    razon:
      'Falla sin patrón claro: usar el árbol de decisión del README para el triage manual.',
    paso_siguiente: 'Triage manual con el árbol de decisión del README.',
  };
}

/** ¿La fuente (metadatos) parece contener la norma esperada? */
export function normaEnFuente(norma, fuente) {
  const numeros = extraerNumeros(norma);
  const identificador = normalizar(
    `${fuente.titulo ?? ''} ${fuente.resolucion ?? ''} ${
      fuente.tipo ?? ''
    } ${fuente.articulo ?? ''}`,
  );
  if (numeros.length) {
    return numeros.every((numero) =>
      contienePalabra(identificador, numero),
    );
  }
  // Sin dígitos: solape de palabras del título de la norma.
  const palabras = normalizar(norma)
    .split(/[^a-z0-9]+/u)
    .filter((palabra) => palabra.length >= 5);
  if (!palabras.length) return true;
  const aciertos = palabras.filter((palabra) =>
    identificador.includes(palabra),
  ).length;
  return aciertos / palabras.length >= 0.5;
}
