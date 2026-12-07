import 'dotenv/config';

const numberFromEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const config = {
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '0.0.0.0',
  apiKey: process.env.API_KEY,
  persistence: {
    mongoUri: process.env.MONGODB_URI || '',
    database: process.env.MONGODB_DATABASE?.trim() || 'metaGQA',
    collection: 'genesis_estimator',
    maxPending: numberFromEnv('PERSISTENCE_MAX_PENDING', 20),
    timeoutMs: numberFromEnv('PERSISTENCE_TIMEOUT_MS', 5000),
    s3: {
      region: process.env.AWS_REGION || '',
      bucket: process.env.S3_BUCKET || '',
      accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    },
  },
  // Límites para la subida de imágenes
  upload: {
    maxFileSizeBytes: Number(process.env.MAX_FILE_SIZE) || 10 * 1024 * 1024, // 10 MB por imagen
    maxFiles: Number(process.env.MAX_FILES) || 10, // máximo de imágenes por petición
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  },
  // Configuración del servicio de OpenAI
  openai: {
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL || 'gpt-4o',
  },
  // Motor de análisis de cultivos: "v3" (agentes separados) o "v2" (rollback al prompt único).
  crop: {
    engine: process.env.CROP_ANALYSIS_ENGINE === 'v2' ? 'v2' : 'v3',
    visualModel: process.env.OPENAI_CROP_VISUAL_MODEL || undefined,
    textModel: process.env.OPENAI_CROP_TEXT_MODEL || undefined,
    agentTimeoutMs: numberFromEnv('CROP_AGENT_TIMEOUT_MS', 60_000),
    // Umbrales heurísticos de consenso estimador/auditor; no son reglas agronómicas.
    consensus: {
      expectedDifferenceReviewPercent: numberFromEnv('CROP_EXPECTED_DIFFERENCE_REVIEW_PERCENT', 15),
      spreadWarning: numberFromEnv('CROP_SPREAD_WARNING', 1.5),
      spreadReview: numberFromEnv('CROP_SPREAD_REVIEW', 2),
      spreadAnomalous: numberFromEnv('CROP_SPREAD_ANOMALOUS', 3),
      cycleDifferenceReviewPercent: numberFromEnv('CROP_CYCLE_DIFFERENCE_REVIEW_PERCENT', 30),
    },
  },
  // Motor del flujo tradicional: "v1" (prompt único, predeterminado) o "v2" (agentes separados).
  traditional: {
    engine: process.env.TRADITIONAL_ANALYSIS_ENGINE === 'v2' ? 'v2' : 'v1',
    projectionMode: process.env.TRADITIONAL_PROJECTION_MODE === 'single_stock'
      ? 'single_stock'
      : 'visible_mix_restock',
    // balanced: la reposición se descarta ante evidencia en contra o, sin auditor, si la demanda no es consistente.
    // strict exige aprobación y demanda consistente.
    validationPolicy: process.env.TRADITIONAL_VALIDATION_POLICY === 'strict' ? 'strict' : 'balanced',
    // La especificación permite como máximo una revisión comercial por solicitud.
    maxRevisions: process.env.TRADITIONAL_MAX_REVISIONS === '0' ? 0 : 1,
    visualModel: process.env.OPENAI_TRADITIONAL_VISUAL_MODEL || undefined,
    textModel: process.env.OPENAI_TRADITIONAL_TEXT_MODEL || undefined,
    agentTimeoutMs: numberFromEnv('TRADITIONAL_AGENT_TIMEOUT_MS', 60_000),
    // Disparadores de revisión configurables; no son estadísticas de mercado.
    alerts: {
      priceSpreadRatio: numberFromEnv('TRADITIONAL_PRICE_SPREAD_REVIEW_RATIO', 2),
      turnoverSpreadRatio: numberFromEnv('TRADITIONAL_TURNOVER_SPREAD_REVIEW_RATIO', 3),
      demandDeviationRatio: numberFromEnv('TRADITIONAL_DEMAND_DEVIATION_REVIEW_RATIO', 1.5),
      variableExpenseRate: numberFromEnv('TRADITIONAL_VARIABLE_EXPENSE_REVIEW_RATE', 0.3),
    },
  },
};
