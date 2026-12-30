// Express wiring. Mount BEFORE any JSON body parser for this path (the raw body is
// needed as text):
//
//   import express from 'express';
//   import { createTaloReceiver } from '@hevo/talo-receiver';
//   import { taloRoutes } from '@hevo/talo-receiver/express';
//   const talo = createTaloReceiver({ ... });
//   app.use(taloRoutes(express, talo));
//   // later, when an interview changes:  await talo.notifyTalo(ref, 'completed', { score: 7.5, maxScore: 10, verdict, reportUrl });
export function taloRoutes(express, receiver) {
  const router = express.Router();
  router.post('/api/v1/talo/candidates', express.text({ type: '*/*', limit: '8mb' }), async (req, res) => {
    const r = await receiver.handleCandidate({ method: req.method, headers: req.headers, rawBody: typeof req.body === 'string' ? req.body : '' });
    res.status(r.status).json(r.body);
  });
  return router;
}
