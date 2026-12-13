/// <reference types="node" />
import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  datasource: {
    // DIRECT_URL wins when set, so db push skips the pooler; otherwise DATABASE_URL is used.
    url: process.env.DIRECT_URL || process.env.DATABASE_URL,
  },
});