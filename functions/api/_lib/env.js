const KNOWN_ENVIRONMENTS = new Set(['production', 'preview', 'staging', 'development', 'local']);

function hasBinding(env, key) {
  return Boolean(env && typeof env === 'object' && env[key] !== undefined && env[key] !== null);
}

export function inspectEnvironment(env = {}) {
  const rawEnv = typeof env?.APP_ENV === 'string' ? env.APP_ENV.trim().toLowerCase() : '';
  const environment = KNOWN_ENVIRONMENTS.has(rawEnv) ? rawEnv : 'unspecified';

  const allowedOriginConfigured = Boolean(
    typeof env?.ALLOWED_ORIGIN === 'string' && env.ALLOWED_ORIGIN.trim().length > 0
  );

  return {
    environment,
    configuration: {
      allowedOriginConfigured
    },
    bindings: {
      assets: hasBinding(env, 'ASSETS'),
      // Optional future infrastructure bindings (presence-only boolean check; unused in Step 2.2)
      r2Bucket: hasBinding(env, 'VAULT_BUCKET'),
      d1Database: hasBinding(env, 'VAULT_DB')
    }
  };
}
