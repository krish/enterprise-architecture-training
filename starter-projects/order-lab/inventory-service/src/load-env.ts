// Loads variables from .env (if the file exists) before anything else runs.
// Imported first in main.ts so config.ts sees the values.
try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: defaults in config.ts are used.
}
