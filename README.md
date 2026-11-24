# TradeVision API

API Fastify para analizar imágenes de establecimientos y cultivos.

## Requisitos

- Node.js y pnpm. Node.js 22.5 o superior se requiere para generar el índice MAGA opcional.
- pnpm.

## Desarrollo

1. Instala dependencias con `pnpm install`.
2. Copia `.env.example` a `.env` y configura las credenciales locales.
3. Inicia el servidor con `pnpm dev`.
4. Ejecuta las pruebas con `pnpm test`.

## Índice local de precios MAGA

El índice es opcional: si no existe o no encuentra una referencia compatible, la API continúa con la estimación habitual. El archivo fuente `src/data/preciosmaga.json` no se incluye en Git; colócalo localmente y genera el índice con:

```powershell
pnpm build:magaprice
```

La importación procesa el arreglo JSON en streaming y publica una base SQLite versionada bajo `src/data/generated/`. No se lee el archivo fuente durante las peticiones HTTP ni se envía al modelo. Para actualizar los precios, sustituye el archivo fuente y vuelve a ejecutar el comando. El importador también acepta `--source=RUTA` y `--output-dir=RUTA`. Si SQLite no está disponible en ejecución, la API continúa con la estimación de fallback.

El formato, filtros, requisitos de muestra, política de actores/unidades y comportamiento de fallback se describen en [docs/nuevo-flujo-cultivos.md](docs/nuevo-flujo-cultivos.md#referencias-historicas-de-precios-maga).
