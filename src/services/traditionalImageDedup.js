import { createHash } from 'node:crypto';

/**
 * Elimina duplicados exactos (mismos bytes) antes de enviar imágenes al modelo.
 * Conserva el ID de la primera aparición y la lista de IDs originales agrupados.
 * No detecta recortes, reencodificaciones ni cambios de ángulo.
 */
export const deduplicateImages = (images) => {
  const byHash = new Map();
  for (const [index, image] of images.entries()) {
    const hash = createHash('sha256').update(image.buffer).digest('hex');
    const id = `img-${index + 1}`;
    if (byHash.has(hash)) {
      byHash.get(hash).sourceImageIds.push(id);
    } else {
      byHash.set(hash, { ...image, id, hash, sourceImageIds: [id] });
    }
  }
  return [...byHash.values()];
};
