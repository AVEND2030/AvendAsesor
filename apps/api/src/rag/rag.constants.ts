export const RAG_NO_EVIDENCE_MESSAGE =
  'Por ahora no encontré información suficiente para orientarte bien sobre esto. Cuéntame el trámite, tu cargo y qué necesitas resolver para buscar una respuesta más precisa.';

/** Primera consulta sin tema: se pide el trámite antes de buscar (puntos 5 y 12). */
export const RAG_TOPIC_CLARIFICATION_MESSAGE =
  'Para orientarte con precisión, cuéntame sobre qué trámite o situación es tu consulta: por ejemplo, una reasignación, una licencia, un destaque o una remuneración.';

export const RAG_AMBIGUITY_MESSAGE =
  'Encontré información relacionada con más de un tema y quiero orientarte con precisión.';

export const MAX_RAG_ANSWER_CHARS = 20_000;
/** Nota fija cuando la respuesta se corta por su extensión (tope de tokens o de caracteres). */
export const RAG_TRUNCATION_NOTE =
  '(La respuesta se acortó por su extensión. Si necesitas más detalle, pregúntame por un punto específico).';
/**
 * Tope de tokens de salida del proveedor: acota coste/latencia y mantiene la
 * respuesta por debajo de MAX_RAG_ANSWER_CHARS.
 *
 * La campaña F1/F2 del 2026-11-30 midió cortes con `finish_reason = 'length'`
 * en 2 de 9 respuestas con 1500 tokens, aunque el texto visible ocupaba
 * ~420-520 tokens: el resto del presupuesto no llegó como contenido emitido.
 * 3000 deja holgura sobre ese consumo oculto (~1340) sin acercarse al tope de
 * 20 000 caracteres. Ver `truncated-answer.ts` para el cierre limpio.
 */
export const MAX_RAG_ANSWER_TOKENS = 3_000;
/** Orientación general (modo asesor): breve y acotada. */
export const MAX_RAG_ADVISORY_TOKENS = 600;
export const MAX_RAG_ADVISORY_CHARS = 4_000;
/** Resumen de la conversación: solo repite lo hablado, sin añadir hechos. */
export const MAX_RAG_SUMMARY_TOKENS = 700;
export const MAX_RAG_SUMMARY_CHARS = 8_000;
/** Presupuesto del historial completo que recibe el modo resumen. */
export const MAX_SUMMARY_CONTEXT_CHARS = 24_000;
export const MAX_SUMMARY_MESSAGE_CHARS = 2_000;
/**
 * El modelo abre con esta marca una respuesta amable a un pedido ajeno al
 * ámbito o que busca información interna; el texto que sigue se muestra.
 */
export const RAG_ADVISORY_OUT_OF_SCOPE_MARKER = '[[FUERA_DE_AMBITO]]';
export const MAX_EVIDENCE_CHARS_PER_CHUNK = 6_000;
export const MAX_CHAT_CONTEXT_CHARS = 10_000;
export const MAX_CHAT_CONTEXT_MESSAGES = 12;
export const MAX_CONTEXT_MESSAGE_CHARS = 2_000;
export const RAG_TOPIC_SWITCH_SCORE_MARGIN = 0.08;
/**
 * Solo las fuentes a esta distancia del mejor puntaje deciden el módulo. Con el
 * corpus real, una fuente de cola de otro módulo (0.52 frente a 0.665) bastaba
 * para pedir una aclaración innecesaria en un seguimiento («¿y el plazo?»).
 */
export const RAG_ROUTING_SCORE_MARGIN = 0.08;
/**
 * Banda de relevancia de las fuentes que se entregan al modelo y al usuario: las
 * que quedan muy por debajo de la mejor no sustentan la respuesta y confunden la
 * tabla de referencias. Con el corpus real, 0.12 conserva las fuentes pertinentes
 * (0.575–0.493 en «bonificaciones») y excluye la cola ajena (0.52 frente a 0.665).
 */
export const RAG_SOURCE_SCORE_MARGIN = 0.12;
/**
 * Banda exclusiva de la reserva en preguntas comparativas (CD-07). En la traza
 * congelada, la segunda norma estaba a 0,181 del mejor score y el margen general
 * de 0,12 la dejaba fuera. No sustituye al margen general: solo decide qué
 * candidatos pueden ocupar la plaza reservada de la otra intención comparada.
 */
export const RAG_COMPARISON_SCORE_MARGIN = 0.2;
/**
 * Una aclaración solo cita fragmentos como «orientación inicial» si superan el
 * umbral por este margen (0.57 con el umbral de 0.5: el piso de las consultas
 * con sustento en el corpus real). Con coincidencias débiles se pide precisar
 * sin citar documentos que no vienen al caso.
 */
export const RAG_ORIENTATION_SCORE_MARGIN = 0.07;
/** Tope de texto que acepta la RPC de búsqueda (`p_query_text`, 1..8000). */
export const RAG_QUERY_TEXT_MAX_CHARS = 8_000;
/**
 * Umbral de similitud coseno por defecto, calibrado con el corpus real de
 * producción (2026-09-23, text-embedding-3-small): las consultas con sustento
 * puntuaron 0.57–0.76 y las que no tienen documento (destaque, reasignación,
 * inasistencia de auxiliar, reemplazo del director) 0.33–0.45. Con el valor
 * anterior (0.70) casi toda consulta real caía en «sin evidencia». Los falsos
 * positivos por encima del umbral los contiene la marca de «sin sustento» que
 * emite el modelo. Se ajusta con `RAG_MATCH_THRESHOLD` sin desplegar código.
 */
export const RAG_DEFAULT_MATCH_THRESHOLD = 0.5;
/**
 * Piso de similitud para buscar el cronograma de un tema cuando ningún
 * documento ya admitido lo contiene. Una tabla de fechas apenas repite el tema
 * y puntúa por debajo del umbral general (0.465–0.488 en el corpus real para la
 * tabla del destaque 2026), así que solo se acepta con al menos tres fechas,
 * dentro del módulo de la consulta y mencionando su tema.
 */
export const RAG_SCHEDULE_SEMANTIC_FLOOR = 0.4;
/** Fragmentos de fechas que se leen por versión al completar un cronograma. */
export const RAG_SCHEDULE_CHUNKS_PER_VERSION = 30;
/**
 * Fragmentos que puede sumar el cronograma a la evidencia del turno. La tabla
 * más larga medida (contratación docente 2026) ocupa cuatro fragmentos.
 */
export const RAG_MAX_SCHEDULE_ADDITIONS = 4;
/** Tope de fuentes que acepta una respuesta guardada (`complete_chat_turn`). */
export const RAG_MAX_DELIVERED_SOURCES = 10;
