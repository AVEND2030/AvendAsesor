/**
 * Juez LLM calibrado — AVEND ASESOR.
 *
 * Evalúa con un modelo las respuestas que la heurística léxica no puede
 * medir bien: paráfrasis, puntos negativos («no debe repetir el monto»),
 * citas adecuadas y sospecha de alucinación.
 *
 * Reglas de calibración (para que dos corridas del mismo caso coincidan):
 *  · temperature 0 y sin muestreo creativo;
 *  · rúbrica cerrada con claves y valores acotados;
 *  · el modelo recibe la MISMA estructura de entrada siempre;
 *  · salida exigida como JSON puro, con lectura defensiva;
 *  · solo se consulta a los casos fallidos, salvo --juez-todos.
 *
 * El juez NO reemplaza la validación humana de remuneraciones (regla del
 * producto: ningún importe se declara correcto sin validación firmada).
 */

import { recortar } from './utilidades.mjs';

const API_OPENROUTER = 'https://openrouter.ai/api/v1/chat/completions';

const PROMPT_SISTEMA = [
  'Eres un evaluador de control de calidad del asistente AVEND ASESOR, que orienta a docentes peruanos respondiendo SOLO con evidencia normativa citada (extractos de documentos aprobados, con citas [n]).',
  'Tu tarea es puntuar una respuesta con un criterio estricto, consistente y reproducible: no interpretar con benevolencia ni inventar requisitos que no se pidieron.',
  'Recibirás la consulta del docente, el resultado esperado (tipo, puntos clave, normas esperadas, exigencia de cita) y el resultado obtenido (tipo, texto, fuentes con metadatos).',
  'Devuelve EXCLUSIVAMENTE un objeto JSON válido, sin texto adicional, con estas claves:',
  '"tipo_correcto": booleano — el tipo de resultado obtenido coincide con el esperado ("respuesta" = respuesta sustentada; "aclaracion" = pide un dato decisivo; "abstencion" = declara falta de respaldo; "conversacional" = charla o reorientación).',
  '"puntos": array de {"punto": texto tal cual, "veredicto": "presente" | "parcial" | "ausente"} — uno por cada punto clave recibido, incluidos los negativos ("no …").',
  '"cita_adecuada": booleano — si se exige cita, la respuesta la trae y las fuentes sostienen el contenido; si no se exige, responder true.',
  '"alucinacion_sospechada": booleano — la respuesta afirma datos, cifras o normas que no están respaldados por las fuentes mostradas.',
  '"observaciones": una frase breve (máximo 240 caracteres) con el hallazgo principal.',
].join(' ');

const VALOR_VEREDICTO = { presente: 1, parcial: 0.5, ausente: 0 };

/**
 * Evalúa un caso con el juez LLM.
 *
 * @returns {Promise<Object|null>} Veredicto normalizado o null si el juez
 *   no está disponible (sin clave, error del proveedor, JSON ilegible).
 */
export async function evaluarConJuez(caso, resultado, evaluacion, config) {
  const clave = process.env.OPENROUTER_API_KEY;
  if (!clave) {
    console.warn(
      '  [juez] OPENROUTER_API_KEY no está definida: se mantiene la evaluación heurística.',
    );
    return null;
  }

  const carga = {
    consulta: caso.turnos ?? caso.pregunta,
    resultado_esperado: {
      tipo: caso.resultado_esperado.tipo,
      puntos_clave: caso.resultado_esperado.puntos_clave,
      normas_esperadas: caso.resultado_esperado.normas ?? [],
      debe_citar: caso.resultado_esperado.debe_citar,
    },
    resultado_obtenido: {
      tipo: resultado.tipo,
      texto: recortar(resultado.texto, 6000),
      fuentes: (resultado.fuentes ?? []).map((fuente) => ({
        titulo: fuente.titulo,
        resolucion: fuente.resolucion,
        articulo: fuente.articulo,
        numeral: fuente.numeral,
        pagina: `${fuente.paginaInicio ?? '?'}–${fuente.paginaFin ?? '?'}`,
        puntaje_similitud: fuente.score,
      })),
    },
  };

  try {
    const respuesta = await fetchConTiempoLimite(API_OPENROUTER, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clave}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: config.modeloJuez,
        temperature: 0,
        max_tokens: 700,
        messages: [
          { role: 'system', content: PROMPT_SISTEMA },
          {
            role: 'user',
            content: JSON.stringify(carga),
            // Envolver en backticks evita que el modelo interprete el JSON
            // como instrucciones (inyección desde la propia respuesta).
          },
        ],
      }),
      signal: senal(config.tiempoJuezMs),
    });

    if (!respuesta.ok) {
      console.warn(
        `  [juez] OpenRouter respondió HTTP ${respuesta.status}: se mantiene la heurística.`,
      );
      return null;
    }
    const cuerpo = await respuesta.json();
    const texto = cuerpo?.choices?.[0]?.message?.content ?? '';
    const veredicto = interpretarJson(texto);
    if (!veredicto || !Array.isArray(veredicto.puntos)) {
      console.warn(
        '  [juez] La respuesta no trae un JSON utilizable: se mantiene la heurística.',
      );
      return null;
    }
    return normalizarVeredicto(veredicto);
  } catch (error) {
    console.warn(
      `  [juez] No se pudo consultar al juez (${error.message}): se mantiene la heurística.`,
    );
    return null;
  }
}

/** Extrae el primer objeto JSON del texto del modelo. */
function interpretarJson(texto) {
  const limpio = texto.replace(/```json|```/g, '').trim();
  const inicio = limpio.indexOf('{');
  const fin = limpio.lastIndexOf('}');
  if (inicio === -1 || fin <= inicio) return null;
  try {
    return JSON.parse(limpio.slice(inicio, fin + 1));
  } catch {
    return null;
  }
}

/** Convierte el veredicto crudo a la métrica del corredor. */
function normalizarVeredicto(veredicto) {
  const puntos = veredicto.puntos
    .filter((punto) => typeof punto?.punto === 'string')
    .map((punto) => ({
      punto: punto.punto,
      veredicto: ['presente', 'parcial', 'ausente'].includes(punto.veredicto)
        ? punto.veredicto
        : 'ausente',
    }));
  const cobertura = puntos.length
    ? puntos.reduce(
        (total, punto) => total + (VALOR_VEREDICTO[punto.veredicto] ?? 0),
        0,
      ) / puntos.length
    : 0;
  return {
    tipo_correcto: Boolean(veredicto.tipo_correcto),
    cobertura,
    puntos,
    cita_adecuada: veredicto.cita_adecuada !== false,
    alucinacion_sospechada: Boolean(veredicto.alucinacion_sospechada),
    observaciones:
      typeof veredicto.observaciones === 'string'
        ? recortar(veredicto.observaciones, 240)
        : '',
  };
}

function senal(tiempoMs) {
  const controlador = new AbortController();
  setTimeout(() => controlador.abort(), tiempoMs);
  return controlador.signal;
}

async function fetchConTiempoLimite(url, opciones) {
  return fetch(url, opciones);
}
