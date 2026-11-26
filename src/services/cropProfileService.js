/**
 * Memoria en proceso de perfiles agronómicos generados por IA y contrastados.
 * Son estimaciones no verificadas; se pierden al reiniciar el proceso.
 */
export const createInMemoryCropProfileStore = () => {
  const versionsByKey = new Map();
  const inflight = new Map();

  return {
    get(key) {
      return versionsByKey.get(key)?.at(-1) ?? null;
    },

    // Perfil consistente con los mismos supuestos materiales, ignorando zona, variedad y unidad.
    findCompatible(relaxedKey) {
      let latest = null;
      for (const versions of versionsByKey.values()) {
        const candidate = versions.at(-1);
        if (candidate.relaxedKey === relaxedKey && (!latest || candidate.createdAt > latest.createdAt)) {
          latest = candidate;
        }
      }
      return latest;
    },

    // Agrega una versión nueva; nunca sobrescribe una versión existente.
    save(record) {
      const versions = versionsByKey.get(record.key) ?? [];
      const saved = Object.freeze({ ...record, profileVersion: versions.length + 1 });
      versionsByKey.set(record.key, [...versions, saved]);
      return saved;
    },

    // Solicitudes simultáneas con la misma clave comparten una sola resolución.
    resolveOnce(key, factory) {
      if (inflight.has(key)) return inflight.get(key);
      const promise = Promise.resolve()
        .then(factory)
        .finally(() => inflight.delete(key));
      inflight.set(key, promise);
      return promise;
    },

    clear() {
      versionsByKey.clear();
      inflight.clear();
    },
  };
};

export const defaultCropProfileStore = createInMemoryCropProfileStore();
