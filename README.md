# TradeVision API

API Fastify para analizar imágenes de establecimientos y cultivos.

## Flujos de análisis

- [Resumen del proyecto y sus funcionalidades](docs/resumen-proyecto.md)
- [Guía de integración de la API (producción)](docs/guia-integracion-api.md)
- [Flujo tradicional: comercios y servicios](docs/flujo-tradicional.md)
- [Flujo de producción agrícola](docs/nuevo-flujo-cultivos.md)

## Requisitos

- Node.js y pnpm. Node.js 22.5 o superior se requiere para generar el índice MAGA opcional.
- pnpm.

## Desarrollo

1. Instala dependencias con `pnpm install`.
2. Copia `.env.example` a `.env` y configura las credenciales locales.
3. Inicia el servidor con `pnpm dev`.
4. Ejecuta las pruebas con `pnpm test`.

## Historial de analisis e imagenes

Configura `MONGODB_URI` en `.env` para guardar cada solicitud a `POST /analyze`
en la colección `genesis_estimator`, incluidos los errores HTTP.
`MONGODB_DATABASE` selecciona la base de datos (por defecto, `metaGQA`). El documento contiene
`requestId`, fechas de recepcion/finalizacion, `durationMs`,
`request.productType`, `request.specialObservations`, `request.images` y
`response` (`statusCode` y `body`, tal como se serializa al cliente).
No se guardan encabezados de autenticacion ni credenciales.

Para almacenar las imagenes, completa `AWS_REGION`, `S3_BUCKET`,
`AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`. El bucket debe existir y las
credenciales necesitan permiso `s3:PutObject` sobre `genesis_estimator/*`.
No se solicitan ACL publicas. MongoDB conserva nombre, tipo, tamano, bucket,
key y estado de cada imagen (`pending`, `uploaded`, `failed` o `not_configured`),
no el binario ni URLs publicas. Sin configurar S3 se guardan solo metadatos;
las imagenes anteriores no se recuperan al configurarlo despues.

La escritura se programa despues de enviar la respuesta HTTP y reutiliza los
clientes MongoDB/S3. Primero se inserta el historial, luego se suben las imagenes
y se actualizan sus estados. Si MongoDB falla, no se suben imagenes.
`PERSISTENCE_MAX_PENDING` limita las solicitudes retenidas en memoria (20 por
defecto, incluida la activa); `PERSISTENCE_TIMEOUT_MS` limita cada operacion
externa (5000 ms por defecto). El procesamiento es secuencial para limitar la
carga. La cola tambien limita a 128 MiB los buffers de imagenes retenidos.
Los fallos y descartes por cola llena se registran sin alterar la
respuesta del analisis; no hay reintentos de aplicacion ni cola durable.
Un cierre con `app.close()` (incluidos SIGINT/SIGTERM) espera los trabajos pendientes y cierra los clientes;
una terminacion abrupta puede perder trabajos o dejar imagenes en `pending`.
Sin `MONGODB_URI` se deshabilita el historial con una advertencia.

## Índice local de precios MAGA

El índice es opcional: si no existe o no encuentra una referencia compatible, la API continúa con la estimación habitual. El archivo fuente `src/data/preciosmaga.json` no se incluye en Git; colócalo localmente y genera el índice con:

```powershell
pnpm build:magaprice
```

La importación procesa el arreglo JSON en streaming y publica una base SQLite versionada bajo `src/data/generated/`. No se lee el archivo fuente durante las peticiones HTTP ni se envía al modelo. Para actualizar los precios, sustituye el archivo fuente y vuelve a ejecutar el comando. El importador también acepta `--source=RUTA` y `--output-dir=RUTA`. Si SQLite no está disponible en ejecución, la API continúa con la estimación de fallback.

El formato, filtros, requisitos de muestra, política de actores/unidades y comportamiento de fallback se describen en [docs/nuevo-flujo-cultivos.md](docs/nuevo-flujo-cultivos.md#referencias-historicas-de-precios-maga).
