import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Loads .env files before anything else reads process.env (Node 22 built-in, no dotenv needed).
// Works from src/ (yarn dev) and dist/ (yarn start). Values already set in the shell win.
const candidates = [
  resolve(__dirname, '../.env'), // apps/core-api/.env
  resolve(__dirname, '../../../.env'), // repo root .env
];

for (const file of candidates) {
  if (existsSync(file)) {
    process.loadEnvFile(file);
  }
}
