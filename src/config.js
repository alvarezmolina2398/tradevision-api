import 'dotenv/config';

const numberFromEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const config = {
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '0.0.0.0',
  apiKey: process.env.API_KEY,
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
};
