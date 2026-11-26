import OpenAI from 'openai';

import { config } from '../config.js';

let client;

/**
 * Devuelve una instancia única (singleton) del cliente de OpenAI.
 * Se inicializa de forma perezosa para no fallar en el arranque si aún
 * no se ha configurado la API key.
 */
export const getOpenAIClient = () => {
  if (!config.openai.apiKey) {
    throw new Error(
      'Falta la variable de entorno OPENAI_API_KEY. Configúrala en tu archivo .env.'
    );
  }

  if (!client) {
    client = new OpenAI({ apiKey: config.openai.apiKey });
  }

  return client;
};

/**
 * Solicita una respuesta JSON con esquema estricto y la devuelve ya parseada.
 * @throws {Error} si el modelo no devuelve contenido.
 */
export const createStructuredCompletion = async ({ name, schema, messages, model, timeoutMs }) => {
  const completion = await getOpenAIClient().chat.completions.create(
    {
      model: model || config.openai.model,
      messages,
      response_format: {
        type: 'json_schema',
        json_schema: { name, strict: true, schema },
      },
    },
    timeoutMs ? { timeout: timeoutMs, maxRetries: 0 } : undefined
  );

  const content = completion.choices[0]?.message?.content;
  if (!content) throw new Error(`El modelo no devolvió una respuesta válida para ${name}.`);
  return JSON.parse(content);
};
