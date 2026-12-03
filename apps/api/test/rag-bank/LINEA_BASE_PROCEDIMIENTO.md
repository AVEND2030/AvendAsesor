# Línea base RAG · S2

## Mock sin saldo

1. Desde el repositorio, ejecuta: node apps/api/test/rag-bank/validate.mjs
2. Ejecuta: node apps/api/test/rag-bank/runner.mjs --mock --repeat 3 --baseline --baseline-dir baseline-actual/ --evidence-dir evidence/
3. El JSON fechado registra SHA del banco, commit, versión del corredor y sus 13 familias del roadmap. Incluye también el desglose de todas las etiquetas del banco.
4. Ejecuta compare-baseline.mjs desde Node con la referencia y el JSON de la nueva corrida. El corredor evita sobrescribir una referencia del mismo día.

## Live después de TSK-0145

1. Completa la doble adjudicación. Cada respuesta requiere documento, versión y página.
2. Genera y publica una referencia mock del banco adjudicado. Si cambia una pregunta, su oráculo o el mapa de familias, actualiza la referencia antes de gastar saldo.
3. En GitHub Actions abre RAG evaluation live. Confirma autorización del PO y cierre de TSK-0145, y selecciona el archivo mock publicado.
4. El workflow exige OPENROUTER_API_KEY, RAG_LIVE_CHAT_URL y RAG_LIVE_CHAT_TOKEN. Guarda la evidencia y la línea base como artefactos.

## Comparación y respuesta

- Una regresión de calidad es una caída superior a delta_maximo. En el mismo modo también se detectan aumentos de coste o latencia. Entre mock y live ambos se muestran como diagnóstico.
- El denominador informa cuántos intentos son posibles. La estabilidad cuenta casos y exige tres repeticiones. N/D indica falta de datos aplicables. Perder una medición disponible en la referencia se marca como regresión.
- Si hay regresión, conserva los artefactos, identifica la familia y el indicador, corrige la causa y repite. Actualiza la referencia únicamente tras revisión del PO.
- La fidelidad de este corredor es léxica. La comparación entre modos proyecta la cohorte compartida y excluye los casos CD-SYN.
