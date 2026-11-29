# lander

Startpage personal con un reloj flip inspirado en Fliqlo y la mecánica de
teclado de tilde. Vite + TypeScript, sin frameworks ni dependencias de runtime.

![lander: reloj flip y fecha sobre fondo negro](docs/screenshot.png)

> **Estado preliminar.** La versión pública está en construcción: el reloj, la
> paleta, los ajustes y el editor de marcadores ya funcionan, pero la API y los
> datos guardados pueden cambiar antes de la versión 1.0.

lander ocupa toda la ventana con un reloj flip grande y la fecha debajo. No hay
barra de direcciones ni menús visibles: al escribir se abre una paleta de
búsqueda que entiende URLs, dominios, atajos de marcadores e historial.

## Uso

- **Escribe** cualquier letra para abrir la paleta y buscar. También puedes
  pulsar `?` para ver el índice de marcadores.
- **`?`** abre el índice de atajos y categorías.
- **`~`** o **`Ctrl+,`** (`Cmd+,` en macOS) abren y cierran los ajustes.
- **Clic en el reloj** alterna la visibilidad de los segundos. El cambio se
  guarda en los ajustes.
- **En la paleta**: flechas o `Tab` para moverte, `Enter` para abrir, `Esc`
  para borrar la consulta y, si ya está vacía, cerrar. `Ctrl+N` / `Ctrl+P`
  también navegan por la lista.
- **En los ajustes**: `Tab` queda atrapado dentro del panel, `Esc` lo cierra y
  el foco vuelve al elemento desde el que se abrió.
- **Enlaces directos**: `https://tu-dominio/?q=react` resuelve la consulta y
  navega; si no se puede resolver, abre la paleta con el texto cargado. El
  descriptor OpenSearch de `public/opensearch.xml` permite añadir lander como
  buscador del navegador.

Sintaxis de la paleta:

| Entrada        | Resultado                                             |
| -------------- | ----------------------------------------------------- |
| `react`        | Busca en el motor configurado                         |
| `github.com`   | Abre la URL (añade `https://`)                        |
| `g`            | Abre el marcador con la tecla `g`                     |
| `g:react`      | Busca `react` dentro de ese marcador                  |
| `g/usuario/x`  | Abre una ruta dentro del host de ese marcador         |
| `?`            | Índice de marcadores                                  |

Las teclas distinguen mayúsculas: `s` es Steam y `S` es Spotify.

## Configuración

Los valores por defecto viven en `src/config.ts`:

- `DEFAULT_SETTINGS`: formato y opciones del reloj, motor de búsqueda,
  sugerencias, idioma y atenuación.
- `DEFAULT_LINKS`: marcadores de ejemplo, con `id`, `name`, `url`, `key`,
  `category`, `search` y `keywords`.
- `SEARCH_ENGINES`: motores disponibles (`google` y `duckduckgo`).
- `STORAGE_KEYS`: claves de `localStorage`.

Desde el panel de ajustes puedes cambiar el reloj, el aspecto, el idioma, los
marcadores y los datos. El editor permite añadir, editar, reordenar y borrar
marcadores, con validación de nombre, URL, tecla (1–3 caracteres, sin espacios
ni `: / ? ~ *`), categoría, búsqueda y palabras clave.

Los datos se guardan en `localStorage` con estas claves:

| Clave                 | Contenido                         |
| --------------------- | --------------------------------- |
| `lander.settings.v1`  | Ajustes del reloj y de la búsqueda |
| `lander.links.v1`     | Marcadores                        |
| `lander.history.v1`   | Historial de consultas            |

En **Marcadores** puedes exportar e importar solo marcadores; en **Datos**,
exportar e importar todo como JSON, borrar el historial y restablecer ajustes,
marcadores o todo. Las importaciones se validan antes de escribir nada: un JSON
inválido, una versión desconocida o un marcador incorrecto dejan los datos
actuales intactos. Si `localStorage` está bloqueado, la app sigue funcionando en
memoria durante la sesión.

## Privacidad

- Sin analítica, sin cookies de seguimiento, sin backend y sin fuentes ni
  assets externos.
- La única petición de red es la sugerencia de búsqueda de Google Suggest
  (JSONP), y solo cuando escribes al menos dos caracteres en la paleta. Se
  puede desactivar con `search.suggestions: false` en
  `DEFAULT_SETTINGS` (`src/config.ts`) o importando un JSON de ajustes con ese
  valor; el panel todavía no expone el interruptor.
- Los enlaces que añadas desde el panel se guardan solo en tu navegador. No se
  envían a ningún servidor ni forman parte del repositorio. Si publicas tu
  propia copia, no commitees tus enlaces personales: usa el panel o el
  import/export JSON de **Datos**.
- `index.html` incluye `noindex` para que los buscadores no indexen la página.

## Desarrollo

Requiere Node.js 24 o superior.

```bash
npm install
npm run dev
```

La app se sirve en `http://localhost:5173/lander/` porque `base` apunta a
`/lander/` para que coincida con GitHub Pages.

```bash
npm run typecheck  # TypeScript sin emitir
npm test           # node --test tests/*.test.ts
npm run build      # typecheck + build de producción en dist/
npm run preview    # sirve dist/ en local
```

La lógica pura (parser de consultas, validación, historial, formato del reloj,
sugerencias e i18n) está separada del DOM y se prueba con `node --test`.

### Captura

La captura de `docs/` se genera con el build de producción y Chrome headless:

```bash
npm run build
npm run preview -- --port 4173
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1440,900 --virtual-time-budget=3000 \
  --user-data-dir="$(mktemp -d)" \
  --screenshot=docs/screenshot.png \
  http://localhost:4173/lander/
```

La captura usa el perfil temporal vacío y no contiene datos personales.

## Despliegue

El workflow `.github/workflows/ci.yml` ejecuta `npm ci`, el typecheck, los tests
y el build en cada push y pull request. `.github/workflows/pages.yml` construye
y publica `dist/` en GitHub Pages en cada push a `master` (o manualmente desde
**Actions**), con permisos mínimos y concurrencia para no pisar despliegues.

Para publicar en tu propio repositorio:

1. Sube el proyecto a GitHub y, en **Settings → Pages**, elige **GitHub
   Actions** como origen.
2. Si el repositorio no se llama `lander`, cambia `base` en `vite.config.ts` y
   la URL de `public/opensearch.xml`.
3. Haz push a `master` y deja que el workflow `Deploy to GitHub Pages` publique
   la web en `https://<usuario>.github.io/lander/`.

## Créditos

- Inspirado en [tilde](https://github.com/xvvvyz/tilde), de Cade Scroggins.
- Reloj inspirado en [Fliqlo](https://fliqlo.com/), de Yuji Adachi. Sin
  afiliación ni código o assets originales.

Los detalles de atribución están en [NOTICE](NOTICE).

## Licencia

MIT. Consulta [LICENSE](LICENSE).
