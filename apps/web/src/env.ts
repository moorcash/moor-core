import { z } from 'zod';

const envSchema = z.object({
  VITE_API_BASE_URL: z.url().default('http://127.0.0.1:8787'),
});

/** Parsed once at startup so a misconfigured build fails loudly instead of rendering with bad settings. */
export const env = envSchema.parse(import.meta.env);
