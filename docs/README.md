# AVEND ASESOR — Documentación técnica

| Campo | Valor |
| --- | --- |
| Edición | 19 de diciembre de 2026 |
| Repositorio | `AVEND2030/AvendAsesor` (público) |
| Estado documentado | `main@bd32af2` |
| Idioma | Español |
| Ámbito | Arquitectura, instalación, despliegue, respaldo/recuperación, inventario de librerías, servicios, licencias y costos |

Esta carpeta es la documentación de referencia del producto. Está pensada para que
otra persona (desarrollador, DevOps o responsable del cliente) pueda entender,
instalar, desplegar y operar **AVEND ASESOR** sin depender de conocimiento oral.

> **Regla de oro sobre secretos:** en estos documentos solo aparecen **nombres de
> variables** y marcadores. Ninguna clave, token, contraseña ni cadena de
> conexión real debe escribirse en `docs/`, en Git ni en un informe. Los valores
> reales viven únicamente en el panel del proveedor y en los `.env` locales
> ignorados por Git.

---

## 1. Qué es AVEND ASESOR

Plataforma web (SaaS) de **orientación administrativa** para docentes, directivos
y auxiliares de educación del sistema educativo peruano.

- El usuario pregunta en lenguaje natural, con sus propias palabras.
- El sistema responde **solo con extractos de normas oficiales cargadas y
  aprobadas**, indicando documento, versión y página o sección.
- Cuando no hay evidencia suficiente, **se abstiene** en lugar de inventar.
- Cada respuesta deja rastro: historial, fuente descargable y, si corresponde,
  un caso de consulta para revisión humana.

Principio rector: **solo evidencia**. La calidad de la respuesta está acotada por
la calidad del corpus normativo y de su curaduría, no solo por el modelo de IA.

---

## 2. Mapa de la documentación

| Documento | Qué responde |
| --- | --- |
| [guia/01_ARQUITECTURA.md](guia/01_ARQUITECTURA.md) | Cómo está construido: stack, capas, módulos, datos, motor RAG, autenticación y roles. |
| [guia/02_INSTALACION.md](guia/02_INSTALACION.md) | Cómo levantar el proyecto en local desde cero: requisitos, Supabase local, variables, comandos y pruebas. |
| [guia/03_DESPLIEGUE.md](guia/03_DESPLIEGUE.md) | Cómo se publica en Supabase, Render y Vercel; CI/CD, verificación, rollback y cambio de dominio. |
| [guia/04_RESPALDO_Y_RECUPERACION.md](guia/04_RESPALDO_Y_RECUPERACION.md) | Cómo se respalda, verifica y restaura la base de datos y el Storage; brechas conocidas. |
| [guia/05_INVENTARIO_LIBRERIAS_SERVICIOS_LICENCIAS_COSTOS.md](guia/05_INVENTARIO_LIBRERIAS_SERVICIOS_LICENCIAS_COSTOS.md) | Qué librerías se usan, con qué licencia; qué servicios externos hay; cuánto cuestan y cuánto podrían costar. |

Documentos históricos y de trabajo (auditorías, campañas RAG, transferencia al
cliente, planes) viven también en `docs/` pero **no forman parte de esta guía**:
son evidencia de proceso con fechas propias y pueden estar desactualizados.

---

## 3. Estado verificado en esta edición

Comprobaciones hechas contra el sistema real el 19 de diciembre de 2026:

| Comprobación | Resultado |
| --- | --- |
| Web pública `https://avend-asesor.vercel.app` | Responde `200` |
| API pública `https://avend-asesor-api-bjge.onrender.com/health` | Responde `200` con `{"service":"avend-asesor-api","status":"ok"}` |
| Repositorio local | `main` limpio en `bd32af2`, sincronizado con `origin/main` |
| Migraciones versionadas | 86 archivos en `supabase/migrations/` (la última: `20261122000000_current_user_access_context.sql`) |
| Suites pgTAP | 39 archivos en `supabase/tests/database/` |
| Pruebas automatizadas | 165 archivos `*.spec.ts` en `apps/api`, 118 en `apps/web` |
| Paquetes de terceros en `package-lock.json` | 1.295 (1.291 con licencia declarada) |

URLs anteriores (`https://avend-asesor-web.vercel.app` y
`https://avend-asesor-api.onrender.com/health`) **también responden 200**: son los
despliegues del proyecto de origen. Confirmar si deben desmantelarse; ver
[03_DESPLIEGUE.md](guia/03_DESPLIEGUE.md).

### Convenciones de este documento

- **Verificado** = comprobado en el código, en los archivos del repositorio o
  contra el sistema en ejecución en la fecha de corte.
- **Por confirmar** = depende del panel de un proveedor o de credenciales que no
  se usan en una revisión documental. Se indica explícitamente y no debe tratarse
  como compromiso.
- Las cifras de planes y precios de servicios externos provienen de las páginas
  públicas de cada proveedor consultadas el 19/12/2026. Cambian con frecuencia:
  valen como referencia, no como contrato.

---

## 4. Resumen del sistema en una página

```
Navegador
   │  sesión Supabase (cookies httpOnly gestionadas por el servidor)
   ▼
Next.js 16 (Vercel, región pdx1)  ── apps/web
   │  · interfaz docente y panel administrativo
   │  · BFF server-only en /api/*  (nunca expone service-role)
   │  · descarga de PDF grandes: el navegador sube directo al API
   ▼
NestJS 11 (Render, plan gratuito)  ── apps/api
   │  · valida JWT y permisos por módulo y ámbito
   │  · RAG: recuperación vectorial + generación con citas
   │  · ingesta documental: extracción, OCR, fragmentación, embeddings
   ▼
Supabase (PostgreSQL 17 + pgvector + Auth + Storage privado)
   │
   └──► OpenRouter (gateway compatible OpenAI) ── embeddings y respuestas
```

- **Monorepo** npm workspaces (`apps/web`, `apps/api`, `packages/shared`), Node
  `>=24.22.2 <25`, TypeScript 5.9.3.
- **Datos**: 31 tablas de dominio en `public`, RLS activo en todas, 86
  migraciones versionadas, vectores de 1536 dimensiones (fijas).
- **Roles**: docente, administrador delegado, administrador,
  superadministrador y auditor; permisos por módulo y por ámbito.
- **Producción** (proyecto del cliente): Supabase `qwdjcuhbfbrpyqsglyrv`
  (`sa-east-1`, PostgreSQL 17.12), web `avend-asesor.vercel.app`, API
  `avend-asesor-api-bjge.onrender.com`.
- **Origen**: Supabase `blxrdotroysitfyehmqw` (`us-west-2`), web
  `avend-asesor-web.vercel.app`, API `avend-asesor-api.onrender.com`.

---

## 5. Puesta en marcha rápida (para orientarse)

```bash
# 1. Requisitos: Node 24.22.2, npm 11.16+, Docker (Supabase CLI), Git
npm ci

# 2. Base de datos local
supabase start
supabase db reset

# 3. Variables: copiar .env.example de cada app y completar (ver 02_INSTALACION.md)
#    apps/api/.env  y  apps/web/.env.local

# 4. En dos terminales
npm run dev:api   # http://localhost:3001
npm run dev:web   # http://localhost:3000
```

Detalle completo, incluidos certificados, puertos y solución de problemas, en
[guia/02_INSTALACION.md](guia/02_INSTALACION.md).

---

## 6. Advertencia sobre el estado operativo

Según la documentación de transferencia del 15/12/2026, la plataforma, el
registro, el catálogo, el historial y la administración funcionan, pero el chat
muestra el aviso de **límite de uso de IA**; la transferencia no se declaró
cerrada porque faltan la validación de una sesión con rol docente y la entrega
de correo con SMTP propio. Ese estado puede haber cambiado después de la fecha de
corte: verificar antes de asumirlo en una incidencia.
