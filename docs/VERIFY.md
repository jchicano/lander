# Verification guide

Guía de verificación de lander. Si algo no aplica, escribe `Not applicable` y el motivo.

## How to run it
- App entry point: `index.html` (Vite + TypeScript, sin frameworks ni dependencias de runtime).
- Setup: `npm ci` (dependencias ya instaladas en `node_modules`).
- Dev server: `npm run dev -- --port 5174` — usa un puerto libre que no choque con el checkout
  principal y abre la URL que imprime Vite.
- Build y preview: `npm run build` y `npm run preview -- --port 4173`.

## Fast inner loop
- Typecheck: `npm run typecheck`
- Tests: `npm test` (`node --test tests/*.test.ts`)
- Un test concreto: `node --test tests/history.test.ts`
- Build: `npm run build`
- Gate completo antes de registrar un intento o abrir PR: `make check`
- Tiempo típico de `make check` en local: ~2,5 s; objetivo mantenerlo por debajo de 10 s. Si un
  cambio de tests o tooling lo empeora, mide antes/después.

## User journeys or feature map
| Journey or feature | Steps to exercise it | What good looks like |
|---|---|---|
| Reloj y paleta | Abre la app; escribe una letra para abrir la paleta; busca URL, dominio, marcador o historial; flechas/Tab/Enter/Esc | Sugerencias en vivo con coincidencia resaltada, apertura correcta y cierre con Esc |
| Índice de marcadores | Pulsa `?`; recorre marcadores y categorías; abre «All bookmarks» desde Main bookmarks | Índice completo, buscable y navegable con teclado y táctil |
| Main bookmarks | Baja con scroll, con `↓` o abre `/#bookmarks` | Solo marcadores destacados; scroll y deep link funcionan |
| Ajustes | `~` o `Ctrl+,` / `Cmd+,`; cambia opciones de apariencia, reloj, clima y marcadores | Persisten tras recargar; foco atrapado en el panel y Esc devuelve el foco |
| Clima en la cabecera | Activa el preview en Ajustes, configúralo y haz scroll arriba en la página | Muestra clima y comparación con ayer/mañana; se oculta con scroll/Esc/panel |
| Import/export y bookmarks | Importa/exporta marcadores y prueba configuraciones inválidas | Datos conservados y errores controlados sin romper la app |
| Idle y táctil | Deja pasar el tiempo de inactividad; prueba en viewport móvil | Los controles se desvanecen y vuelven con puntero/tecla; sin scroll horizontal |

## Browser QA (UI projects)
- Servidor: `npm run dev -- --port <puerto-libre>` para probar cambios, o `npm run build` +
  `npm run preview -- --port 4173`.
- Flujos críticos antes del PR: paleta/búsqueda, índice de marcadores, ajustes, bookmarks y
  responsive móvil.
- Helper existente: `npm run screenshots` (Chrome headless por CDP contra `preview` en
  `http://localhost:4173/lander/`; regenera las capturas del README).
- Guarda capturas o grabaciones de la evidencia en `.factory/work/<ID>/` y enlázalas en el PR.

## What must never break
- El reloj flip y la mecánica de teclado de la paleta.
- La persistencia de ajustes y el import/export de marcadores.
- La búsqueda y apertura de URLs, dominios, marcadores e historial.
- El layout responsive sin scroll horizontal y la accesibilidad por teclado.

## Evidence to capture
- Comandos ejecutados y salida clave (`make check`, `node --test ...`), capturas o grabación para
  cambios de UI, y respuestas de API o fragmentos de log que demuestren el comportamiento real.
  Guarda la evidencia en `.factory/work/<ID>/` y referénciala en el PR.
