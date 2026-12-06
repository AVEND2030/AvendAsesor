# Banco dorado RAG v1

Ejecuta `node apps/api/test/rag-bank/validate.mjs` desde la raíz. Cada JSON contiene una pregunta literal y las expectativas de la Tabla 5. En un seguimiento, historial conserva las preguntas previas en orden. pregunta contiene la consulta que se evalúa.

Las 12 semillas iniciales están en borrador. Dos revisores independientes (personas o IA de modelos distintos) registran por separado su dictamen, su tipo y la evidencia. Cada fuente aprobada debe identificar documento, versión, vigencia y ubicación. Un elemento con version en null expresa el criterio de fuente aún pendiente de identificación exacta. Un arreglo vacío en una respuesta expresa que falta seleccionar la fuente. En una aclaración, abstención o salida conversacional puede significar que la decisión no necesita cita. Resolver discrepancias y registrar la adjudicación antes de incorporar un caso a una línea base.

En Remuneraciones, cualquier importe que se use como oráculo requiere respaldo vigente y validación firmada. El humo usa fuentes ficticias para comprobar decisiones y el contrato de citas. Los dictámenes de las fuentes y la calidad real de las respuestas se verifican aparte.

## Regla de SYN-03

ChatService aplica la guarda de respaldo por afirmación antes de guardar o emitir.
Si una afirmación sustantiva no tiene anclaje textual en su fuente citada, el chat se abstiene y guarda solo la abstención.
CD-SYN03 registra esa contraprueba. El humo de API conserva el hecho citado de SYN-01, la paráfrasis válida y la abstención cooperativa.
