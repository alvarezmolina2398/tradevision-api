import { pathToFileURL } from 'node:url';

import { buildMagaIndex, magaIndexDefaults } from '../src/services/magaPriceIndexBuilder.js';

const readOption = (name, fallback) => {
  const prefix = `--${name}=`;
  const value = process.argv.find((argument) => argument.startsWith(prefix));
  return value ? value.slice(prefix.length) : fallback;
};

const main = async () => {
  const startedAt = performance.now();
  const result = await buildMagaIndex({
    sourcePath: readOption('source', magaIndexDefaults.sourcePath),
    outputDirectory: readOption('output-dir', magaIndexDefaults.outputDirectory),
    onProgress: ({ processed, valid }) => {
      process.stderr.write(`MAGA: ${processed.toLocaleString()} procesados, ${valid.toLocaleString()} válidos.\n`);
    },
  });

  console.log(JSON.stringify({
    ...result,
    elapsedSeconds: Number(((performance.now() - startedAt) / 1000).toFixed(2)),
    rssBytes: process.memoryUsage().rss,
  }, null, 2));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('No se pudo construir el índice MAGA:', error);
    process.exitCode = 1;
  });
}
