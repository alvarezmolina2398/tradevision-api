import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { config } from '../config.js';

const errorCode = (error) => String(error.code || error.name || 'PersistenceError');
const MAX_RETAINED_IMAGE_BYTES = 128 * 1024 * 1024;

export const createAnalysisPersistence = ({
  logger,
  settings = config.persistence,
  mongoClient,
  s3Client,
}) => {
  if (!settings.mongoUri) {
    logger.warn('MONGODB_URI no configurada; persistencia de analisis deshabilitada.');
    return { enqueue() {}, async close() {} };
  }

  const mongo = mongoClient || new MongoClient(settings.mongoUri, {
    serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs,
    socketTimeoutMS: settings.timeoutMs,
    retryWrites: false,
    maxPoolSize: 2,
  });
  const collection = mongo.db(settings.database).collection(settings.collection);
  const s3Configured = Boolean(settings.s3.region && settings.s3.bucket &&
    settings.s3.accessKeyId && settings.s3.secretAccessKey);
  const s3 = s3Configured ? s3Client || new S3Client({
    region: settings.s3.region,
    credentials: {
      accessKeyId: settings.s3.accessKeyId,
      secretAccessKey: settings.s3.secretAccessKey,
    },
    maxAttempts: 1,
    requestHandler: {
      connectionTimeout: settings.timeoutMs,
      requestTimeout: settings.timeoutMs,
    },
  }) : null;

  if (!s3) {
    logger.warn('S3 no configurado; solo se guardaran metadatos de imagenes en MongoDB.');
  }

  const queue = [];
  let running = false;
  let closing = false;
  let scheduled = false;
  let finishDrain;
  let retainedBytes = 0;

  const persist = async ({ requestId, receivedAt, completedAt, request, statusCode, payload }) => {
    const id = randomUUID();
    const images = request.images.map((image, index) => ({
      filename: image.filename,
      mimetype: image.mimetype,
      size: image.buffer.length,
      status: s3 ? 'pending' : 'not_configured',
      ...(s3 ? {
        bucket: settings.s3.bucket,
        key: `genesis_estimator/${id}/${index}`,
      } : {}),
    }));

    // Save the response first so a failed upload cannot erase the analysis record.
    await collection.insertOne({
      _id: id,
      requestId,
      receivedAt,
      completedAt,
      durationMs: completedAt - receivedAt,
      request: {
        productType: request.productType,
        specialObservations: request.specialObservations,
        images,
      },
      response: { statusCode, body: JSON.parse(payload) },
    }, { signal: AbortSignal.timeout(settings.timeoutMs) });

    if (!s3 || images.length === 0) return;

    for (const [index, image] of request.images.entries()) {
      try {
        await s3.send(new PutObjectCommand({
          Bucket: images[index].bucket,
          Key: images[index].key,
          Body: image.buffer,
          ContentType: image.mimetype,
        }), { abortSignal: AbortSignal.timeout(settings.timeoutMs) });
        images[index].status = 'uploaded';
      } catch (error) {
        images[index].status = 'failed';
        images[index].errorCode = errorCode(error);
        logger.error({ requestId, imageIndex: index, errorCode: errorCode(error) },
          'No se pudo guardar una imagen en S3.');
      }
    }

    await collection.updateOne({ _id: id }, { $set: { 'request.images': images } },
      { signal: AbortSignal.timeout(settings.timeoutMs) });
  };

  const drain = async () => {
    scheduled = false;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        try {
          await persist(job);
        } catch (error) {
          // Do not log driver errors verbatim: they may contain connection credentials.
          logger.error({ requestId: job.requestId, errorCode: errorCode(error) },
            'No se pudo guardar el analisis en MongoDB.');
        } finally {
          retainedBytes -= job.request.images.reduce((total, image) => total + image.buffer.length, 0);
        }
      }
    } finally {
      running = false;
      if (finishDrain) finishDrain();
    }
  };

  return {
    enqueue(job) {
      const imageBytes = job.request.images.reduce((total, image) => total + image.buffer.length, 0);
      if (closing || queue.length + Number(running) >= settings.maxPending ||
        retainedBytes + imageBytes > MAX_RETAINED_IMAGE_BYTES) {
        logger.error({ requestId: job.requestId },
          'Analisis no persistido: cola llena, limite de memoria o servicio cerrando.');
        return;
      }
      retainedBytes += imageBytes;
      queue.push(job);
      if (!running && !scheduled) {
        scheduled = true;
        setImmediate(drain);
      }
    },
    async close() {
      closing = true;
      if (running || scheduled) {
        await new Promise((resolve) => { finishDrain = resolve; });
      }
      try {
        await mongo.close();
      } finally {
        s3?.destroy();
      }
    },
  };
};
