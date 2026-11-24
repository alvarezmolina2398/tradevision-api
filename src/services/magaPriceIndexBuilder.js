import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  isValidMagaDate,
  normalizeMagaText,
  parseMagaPrice,
  parseMagaUnitKg,
} from './magaPriceUtils.js';

const BATCH_SIZE = 10_000;
const DEFAULT_SOURCE_PATH = fileURLToPath(new URL('../data/preciosmaga.json', import.meta.url));
const DEFAULT_OUTPUT_DIRECTORY = fileURLToPath(new URL('../data/generated/', import.meta.url));

async function* readJsonArrayObjects(sourcePath, onChunk) {
  const stream = createReadStream(sourcePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 });
  let arrayOpened = false;
  let arrayClosed = false;
  let objectDepth = 0;
  let inString = false;
  let escaped = false;
  let objectText = '';

  for await (const chunk of stream) {
    onChunk(chunk);

    for (const character of chunk) {
      if (!arrayOpened) {
        if (/\s/.test(character)) continue;
        if (character !== '[') throw new Error('El archivo MAGA debe contener un arreglo JSON.');
        arrayOpened = true;
        continue;
      }

      if (arrayClosed) {
        if (!/\s/.test(character)) throw new Error('Se encontraron datos después del arreglo JSON MAGA.');
        continue;
      }

      if (objectDepth === 0) {
        if (character === ']') {
          arrayClosed = true;
        } else if (character === '{') {
          objectDepth = 1;
          objectText = '{';
        } else if (character !== ',' && !/\s/.test(character)) {
          throw new Error('El arreglo MAGA contiene un registro que no es un objeto.');
        }
        continue;
      }

      objectText += character;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') inString = false;
        continue;
      }

      if (character === '"') inString = true;
      else if (character === '{') objectDepth += 1;
      else if (character === '}') {
        objectDepth -= 1;
        if (objectDepth === 0) {
          yield objectText;
          objectText = '';
        }
      }
    }
  }

  if (!arrayOpened || !arrayClosed || objectDepth !== 0 || inString) {
    throw new Error('El archivo MAGA termina antes de completar el arreglo JSON.');
  }
}

const createSchema = (database) => {
  database.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = OFF;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE prices (
      id INTEGER PRIMARY KEY,
      product TEXT NOT NULL,
      product_normalized TEXT NOT NULL,
      actor TEXT NOT NULL,
      actor_normalized TEXT NOT NULL,
      market TEXT NOT NULL,
      market_normalized TEXT NOT NULL,
      measure TEXT NOT NULL,
      measure_normalized TEXT NOT NULL,
      date TEXT NOT NULL,
      currency TEXT NOT NULL,
      price_gtq REAL NOT NULL,
      unit_kg REAL
    );
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
};

const normalizeRecord = (record) => {
  if (
    record.Moneda !== 'GTQ' ||
    !isValidMagaDate(record.Fecha) ||
    typeof record.Producto !== 'string' ||
    typeof record.Actor !== 'string' ||
    typeof record.Mercado !== 'string' ||
    typeof record.Medida !== 'string'
  ) {
    return null;
  }

  const price = parseMagaPrice(record.Precio);
  if (price === null || price <= 0) return null;

  return {
    product: record.Producto.trim(),
    productNormalized: normalizeMagaText(record.Producto),
    actor: record.Actor.trim(),
    actorNormalized: normalizeMagaText(record.Actor),
    market: record.Mercado.trim(),
    marketNormalized: normalizeMagaText(record.Mercado),
    measure: record.Medida.trim(),
    measureNormalized: normalizeMagaText(record.Medida),
    date: record.Fecha,
    price,
    unitKg: parseMagaUnitKg(record.Medida),
  };
};

const writeMetadata = (database, entries) => {
  const insertMetadata = database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(entries)) {
    insertMetadata.run(key, JSON.stringify(value));
  }
};

export const buildMagaIndex = async ({
  sourcePath = DEFAULT_SOURCE_PATH,
  outputDirectory = DEFAULT_OUTPUT_DIRECTORY,
  batchSize = BATCH_SIZE,
  onProgress = () => {},
} = {}) => {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('El tamaño de lote de indexación debe ser un entero positivo.');
  }

  const sourceStats = await stat(sourcePath);
  await mkdir(outputDirectory, { recursive: true });

  const temporaryPath = path.join(
    outputDirectory,
    `preciosmaga-${process.pid}-${randomUUID()}.tmp.sqlite`
  );
  const database = new DatabaseSync(temporaryPath);
  const hash = createHash('sha256');
  const discardReasons = { invalidFields: 0, invalidPrice: 0, invalidCurrency: 0 };
  let processed = 0;
  let valid = 0;
  let pending = 0;

  const commitBatch = () => {
    database.exec('COMMIT');
    pending = 0;
  };

  try {
    createSchema(database);
    const insertPrice = database.prepare(`
      INSERT INTO prices (
        product, product_normalized, actor, actor_normalized, market, market_normalized,
        measure, measure_normalized, date, currency, price_gtq, unit_kg
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'GTQ', ?, ?)
    `);

    database.exec('BEGIN IMMEDIATE');
    for await (const objectText of readJsonArrayObjects(sourcePath, (chunk) => {
      hash.update(chunk);
    })) {
      processed += 1;
      let record;
      try {
        record = JSON.parse(objectText);
      } catch {
        discardReasons.invalidFields += 1;
        continue;
      }

      if (record.Moneda !== 'GTQ') {
        discardReasons.invalidCurrency += 1;
        continue;
      }
      if (!isValidMagaDate(record.Fecha) || typeof record.Producto !== 'string' ||
        typeof record.Actor !== 'string' || typeof record.Mercado !== 'string' ||
        typeof record.Medida !== 'string') {
        discardReasons.invalidFields += 1;
        continue;
      }
      const price = parseMagaPrice(record.Precio);
      if (price === null || price <= 0) {
        discardReasons.invalidPrice += 1;
        continue;
      }

      const normalized = normalizeRecord(record);
      insertPrice.run(
        normalized.product,
        normalized.productNormalized,
        normalized.actor,
        normalized.actorNormalized,
        normalized.market,
        normalized.marketNormalized,
        normalized.measure,
        normalized.measureNormalized,
        normalized.date,
        normalized.price,
        normalized.unitKg
      );
      valid += 1;
      pending += 1;

      if (pending >= batchSize) {
        commitBatch();
        database.exec('BEGIN IMMEDIATE');
      }

      if (processed % 100_000 === 0) onProgress({ processed, valid });
    }

    if (pending > 0) commitBatch();
    else database.exec('COMMIT');

    database.exec(`
      DELETE FROM prices
      WHERE id NOT IN (
        SELECT MIN(id)
        FROM prices
        GROUP BY product_normalized, actor_normalized, market_normalized,
          measure_normalized, date, price_gtq
      );
      CREATE UNIQUE INDEX idx_prices_deduplicate
      ON prices (
        product_normalized, actor_normalized, market_normalized,
        measure_normalized, date, price_gtq
      );
      CREATE INDEX idx_prices_product_actor_market_measure_date
      ON prices (
        product_normalized, actor_normalized, market_normalized, measure_normalized, date
      );
      CREATE INDEX idx_prices_actor_market_date
      ON prices (actor_normalized, market_normalized, date);
      CREATE TABLE product_catalog (
        product_normalized TEXT PRIMARY KEY,
        product TEXT NOT NULL
      );
      INSERT INTO product_catalog (product_normalized, product)
      SELECT product_normalized, MIN(product)
      FROM prices
      GROUP BY product_normalized;
      DROP INDEX idx_prices_deduplicate;
    `);

    const deduplicated = database.prepare('SELECT COUNT(*) AS count FROM prices').get().count;
    const sourceHash = hash.digest('hex');
    const finishedStats = await stat(sourcePath);
    if (finishedStats.size !== sourceStats.size || finishedStats.mtimeMs !== sourceStats.mtimeMs) {
      throw new Error('El archivo fuente MAGA cambió durante la indexación; no se publicó el índice.');
    }

    writeMetadata(database, {
      schemaVersion: 1,
      sourceHash,
      sourceSize: sourceStats.size,
      sourceMtimeMs: sourceStats.mtimeMs,
      processed,
      valid,
      deduplicated,
      discarded: discardReasons,
      builtAt: new Date().toISOString(),
    });

    database.exec('PRAGMA optimize');
    database.close();

    const databaseFile = `preciosmaga-${sourceHash}-${randomUUID()}.sqlite`;
    const publishedDatabasePath = path.join(outputDirectory, databaseFile);
    await rename(temporaryPath, publishedDatabasePath);

    const pointer = {
      schemaVersion: 1,
      databaseFile,
      sourceFile: path.resolve(sourcePath),
      sourceSize: sourceStats.size,
      sourceMtimeMs: sourceStats.mtimeMs,
      sourceHash,
      builtAt: new Date().toISOString(),
      processed,
      valid,
      deduplicated,
      discarded: discardReasons,
    };
    const pointerPath = path.join(outputDirectory, 'preciosmaga-index.json');
    const temporaryPointerPath = `${pointerPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPointerPath, JSON.stringify(pointer, null, 2), 'utf8');
    try {
      await rename(temporaryPointerPath, pointerPath);
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await rm(pointerPath, { force: true });
      await rename(temporaryPointerPath, pointerPath);
    }

    return {
      ...pointer,
      databasePath: publishedDatabasePath,
      databaseBytes: (await stat(publishedDatabasePath)).size,
    };
  } catch (error) {
    try {
      database.close();
    } catch {
      // The database may already have been closed before a publication error.
    }
    await rm(temporaryPath, { force: true });
    throw error;
  }
};

export const magaIndexDefaults = Object.freeze({
  sourcePath: DEFAULT_SOURCE_PATH,
  outputDirectory: DEFAULT_OUTPUT_DIRECTORY,
});
