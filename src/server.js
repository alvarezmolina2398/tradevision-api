import { buildApp } from './app.js';
import { config } from './config.js';

const start = async () => {
  try {
    const app = await buildApp();
    await app.listen({ port: config.port, host: config.host });
    const shutdown = async () => {
      try {
        await app.close();
      } catch (err) {
        app.log.error(err, 'No se pudo cerrar el servidor correctamente.');
        process.exitCode = 1;
      }
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

start();
