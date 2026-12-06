# Calibración del juez RAG · S3

## Sintética sin saldo
1. Ejecuta node apps/api/test/rag-bank/judge.mjs --verify-calibration.
2. Revisa calibracion-sintetica.json: 24 casos, rúbrica 0–3 y coincidencia exacta. La referencia determinista es simulada y no acredita revisión independiente.
3. Si el acuerdo cae bajo el umbral de umbrales.json, examina los desacuerdos por indicador, corrige la rúbrica o las reglas y vuelve a ejecutar antes de integrar.

## Real, después de levantar TSK-0145
1. Con autorización y presupuesto del PO, configura la clave y dos IDs de modelo distintos: RAG_MODELO_PRINCIPAL y RAG_MODELO_JUEZ.
2. Ejecuta rag-eval-live.yml en modo capture. Guarda la evidencia live del artefacto rag-eval-live.
3. Dos revisores independientes (personas o IA de modelos distintos) adjudican 20–30 respuestas de esa evidencia. Incluye varias familias, respuestas con cita exacta o errónea, afirmaciones parciales, negaciones y abstenciones correctas e incorrectas.
4. Crea calibracion-revisores.json en el banco con sha256_evidencia, revisores (dos cadenas distintas con el nombre de cada revisor) y casos. Cada caso lleva id, evidencia del dictamen, fuentes con documento, version, pagina y extracto, y puntuaciones en el orden de afirmaciones_clave.
5. Cada objeto de puntuación tiene fidelidad, cita, completitud y abstencion, con enteros 0–3 o null si no aplica. Resuelve desacuerdos antes de guardar el dictamen común.
6. Ejecuta el workflow en modo calibrate con el ID de capture y ambas autorizaciones. El juez evalúa el primer intento de cada caso seleccionado sin recibir el dictamen de los revisores.
7. El umbral es el mayor entre el mínimo configurado y el acuerdo sintético menos la caída tolerada. Con 100 % sintético y tolerancia de 10 puntos, el mínimo live es 90 %.
8. Ante acuerdo bajo, conserva el artefacto, revisa las divergencias con el PO y vuelve a calibrar sobre la misma evidencia tras autorizar cualquier llamada adicional.
