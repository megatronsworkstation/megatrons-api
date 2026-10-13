import express from 'express';
import { createApp } from './create-app.js';

/** Vercel entrypoint: the Express app runs as a single Vercel Function. */
const app: express.Express = createApp();

export { express };
export default app;
