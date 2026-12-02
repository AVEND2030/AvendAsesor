# Harness de evaluación del RAG — AVEND ASESOR

Banco de casos dorados + corredor automático para **medir la calidad del RAG antes y después de cada corrección**. Es la pieza que rompe el ciclo «parche → rezar → re-probar a mano»: con la suite en verde, una corrección se verifica en minutos y una regresión se detecta sola.

Alineado con las métricas que la propia documentación del RAG exige (fidelidad, cita correcta, completitud, abstención, estabilidad): **sin números no se declara una mejora**.

Sin dependencias externas: Node.js puro (ESM), mismo estilo que el resto de `scripts/`. No toca `apps/`: es herramienta de calidad, sin riesgo productivo.

---

## Mapa de archivos

| Archivo | Qué hace |
| --- | --- |
| `corredor.mjs` | Ejecuta los casos contra `POST /chat/stream` (SSE), puntúa, clasifica, reporta y compara con la línea base. |
| `casos-dorados/*.json` | El banco: cada caso es una pregunta real con su resultado esperado y puntos clave verificables. |
| `clasificacion.mjs` | Taxonomía de fallos R / G / C / E / X con confianza y paso siguiente. |
| `juez.mjs` | Juez LLM calibrado (OpenRouter, temperature 0) para paráfrasis, negaciones y citas. |
| `informe.mjs` | Informe Markdown por corrida + métricas agregadas + trinquete. |
| `linea-base.json` | El «trinquete»: mejor tasa registrada. Commiteado. |
| `env.ejemplo` | Variables de entorno documentadas (no se commitea). |
| `pruebas/mock-api.mjs` | API simulada del contrato SSE para probar todo sin saldo. |
| `reportes/` | Informes y JSON de cada corrida (ignorado por Git). |
| `plantillas/workflow-eval-calidad.yml` | Plantilla de la puerta de calidad en CI (ver activación abajo). |

---

## Inicio rápido

```bash
# 1. Validar el banco (sin llamar al API, costo cero):
node scripts/eval/corredor.mjs --verificar

# 2. Probar el corredor sin tocar el API real:
node scripts/eval/pruebas/mock-api.mjs --puerto 3100   # en otra terminal
node scripts/eval/corredor.mjs --api http://localhost:3100 --token mock

# 3. Corrida real en desarrollo (npm run dev:api en :3001):
#    exporte las variables de env.ejemplo y luego:
node scripts/eval/corredor.mjs --api http://localhost:3001

# 4. Con el juez LLM (consume saldo de OpenRouter):
node scripts/eval/corredor.mjs --con-juez

# 5. Tras validar casos y mejorar la tasa:
node scripts/eval/corredor.mjs --actualizar-linea-base
git add scripts/eval/linea-base.json   # commitear el trinquete
```

**Autenticación**: el API exige JWT con rol docente/admin/superadmin. Use `EVAL_TOKEN` (JWT de una sesión, dura ~1 h) o el login automático (`EVAL_SUPABASE_URL` + `EVAL_SUPABASE_ANON_KEY` + `EVAL_USUARIO` + `EVAL_CLAVE`). Se recomienda crear un **usuario de evaluación** dedicado con rol docente.

**Throttle**: el chat limita a 10 consultas/min; el corredor espacia los turnos 7 s (configurable) y reintenta un 429 una sola vez.

---

## El banco de casos dorados

Cada caso declara la pregunta y **el tipo de resultado esperado**, porque en este asistente la abstención y la aclaración son comportamientos correctos por diseño:

```json
{
  "id": "CD-003",
  "titulo": "…",
  "dominio": "licencias",
  "estado": "borrador",              // "borrador" | "lista"
  "pregunta": "…",                   // o "turnos": ["…", "…"] (máx. 5)
  "resultado_esperado": {
    "tipo": "respuesta",             // respuesta | aclaracion | abstencion | conversacional
    "puntos_clave": ["…"],           // frases verificables
    "normas": ["Ley 29944"],         // normas que deben aparecer en las fuentes
    "debe_citar": true               // ¿la respuesta debe traer cita [n]?
  },
  "notas_validacion": "…"
}
```

| Tipo esperado | Cuándo es el comportamiento correcto |
| --- | --- |
| `respuesta` | La evidencia existe y basta para responder con cita. |
| `aclaracion` | Falta un dato decisivo (jornada, sector, trámite) y el sistema lo pide en vez de adivinar. |
| `abstencion` | No hay respaldo suficiente y el sistema se abstiene **de forma específica**. |
| `conversacional` | Charla social o consulta fuera de ámbito: reorienta sin activar el RAG. |

### Estados: `borrador` → `lista`

- **borrador**: se ejecuta y reporta, pero **no cuenta** para la tasa ni para el trinquete. Es el estado de siembra: nadie ha validado todavía los puntos clave.
- **lista**: alguien confirmó que los puntos clave son los correctos contra la fuente real. Solo estos cuentan.

### Protocolo de validación (~1 h para los primeros 5 casos)

1. Ejecute la corrida y lea el informe del caso (extracto de la respuesta).
2. Abra la respuesta en el entorno real y verifique cada punto contra la fuente citada.
3. Ajuste los puntos clave hasta que sean verificables y estables; añada `normas` reales.
4. Cambie `"estado": "lista"`, commitee el JSON.

**Regla del producto**: ningún punto clave fija un importe salarial sin validación firmada de Remuneraciones. Los casos de sueldo siembran la *estructura* de la respuesta correcta (tabla, cita, condición); el monto exacto lo valida el área.

---

## Puntuación

| Componente | Peso | Cómo se mide |
| --- | --- | --- |
| Tipo de resultado correcto | 40 | ¿El tipo obtenido coincide con el esperado? |
| Cobertura de puntos clave | 40 | Fracción de puntos presentes (heurística léxica o juez). |
| Citas | 20 | `debe_citar`: hay `[n]`, hay fuentes y las normas esperadas están entre ellas. |

Un caso aprueba con `puntuación ≥ umbral` (70 por defecto). La heurística mide solape de palabras de contenido; **los puntos negativos** («no repite el monto», «no da indicaciones culinarias») quedan reservados al juez o al revisor, porque el solape léxico no detecta negaciones.

---

## Clasificación de fallos: R / G / C / E / X

| Letra | Categoría | Qué revisar primero |
| --- | --- | --- |
| **R** | Recuperación/comprensión | `rag.service.ts` (carriles, umbral, expansiones) e `chat/intent/`. |
| **G** | Generación | Prompt, `claim-support.ts`, `verified-coverage-answer.ts`, filtros post-generación. |
| **C** | Corpus/curaduría | Inventario documental: ¿el documento existe, está vigente y con fragmentos? |
| **E** | Extractiva/cita | `citation-format.ts`, `salary-extractive-answer.ts`, consolidación de citas. |
| **X** | Infraestructura/proveedor | Saldo del proveedor, despliegue, `/health`. No es defecto del RAG. |

Árbol de decisión para el triage manual (la clasificación automática es una **hipótesis** con confianza declarada; distinguir C de R exige saber si el documento existe, y el stream solo expone metadatos de fuentes):

1. ¿El stream terminó en error? → **X**.
2. ¿Se abstuvo? Abra el catálogo: ¿existe documento aprobado para el tema?
   - No existe → **C** (cola de curaduría, no de código).
   - Existe y está indexado → **R** (no se recuperó).
3. ¿Respondió con fuentes del tema pero el contenido falla? → **G**.
4. ¿Contenido correcto pero cita/norma equivocada o ausente? → **E**.

Agrupe los fallos por **categoría y tema** antes de tocar código: los de una misma familia suelen compartir causa raíz y se corrigen de una vez (esa es la diferencia entre corregir casos y corregir categorías).

---

## Línea base y trinquete

`linea-base.json` guarda la mejor tasa aprobada sobre casos `lista`. La corrida **falla (exit 1)** si la tasa cae por debajo (tolerancia 0 por defecto) o si el banco validado se redujo. Así una corrección nueva no puede romper silenciosamente lo ya arreglado.

- Actualizar: `--actualizar-linea-base` (solo si la corrida fue exitosa) y commitear el archivo.
- CI nunca reescribe la línea base: compara contra la commiteada.

---

## Juez LLM (opcional)

`--con-juez` evalúa con OpenRouter los casos **fallidos** (`--juez-todos` para todos). Calibración: temperature 0, rúbrica cerrada, JSON puro y lectura defensiva; si la clave falta o el proveedor falla, la corrida degrada a heurística sin abortar. Costo acotado: solo fallos, `max_tokens` 700.

El juez NO reemplaza la validación humana de remuneraciones.

---

## CI: puerta de calidad

El workflow vive como plantilla en `plantillas/workflow-eval-calidad.yml` (la integración que creó la rama no puede escribir en `.github/workflows/**`). Activación única:

```bash
copy scripts\eval\plantillas\workflow-eval-calidad.yml .github\workflows\eval-calidad.yml
git add .github/workflows/eval-calidad.yml
git commit -m "ci(eval): activar puerta de calidad del banco de casos dorados"
git push
```

Una vez activo:

- **En cada PR que toque `scripts/eval/**`**: verificación de sintaxis y esquema del banco (costo cero, sin llamar al API).
- **Manual (`workflow_dispatch`)**: corrida completa contra el API configurada y comparación con el trinquete. Requiere la variable `EVAL_API_URL` y el token o el cuarteto de login como secretos (ver cabecera de la plantilla).

---

## Camino de adopción sugerido

1. **Semana 1**: validar 5 casos (1 h) → `--actualizar-linea-base` → commitear. La puerta queda activa.
2. **Semana 2**: validar hasta 10-12 casos cubriendo los dominios con más tráfico; activar `--con-juez` en las corridas semanales.
3. **Cada corrección RAG a partir de aquí**: clasificar el fallo → corregir la categoría → correr la suite → comparar con el trinquete → actualizar línea base solo si mejoró.
4. **Corrida post-despliegue** obligatoria antes de declarar DONE cualquier cambio del RAG (encaja con el ciclo de cambio auditado del repositorio).

## Limitaciones conocidas

- La heurística léxica no entiende paráfrasis ni negaciones: para eso está el juez (y el revisor).
- C vs R automáticos son hipótesis de confianza baja: el stream no expone el texto de los fragmentos.
- `EVAL_TOKEN` dura ~1 h: para corridas largas use el login por contraseña.
- Los fallos **X** (saldo del proveedor) bloquean toda medición: atiéndalos primero — hoy mismo es el bloqueo vigente del proyecto.
