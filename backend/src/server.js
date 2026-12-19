import express from 'express';
import cors from 'cors';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { initSchema } from './db.js';
import { router } from './routes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3333;
// Só o nginx fala com o app (127.0.0.1); HOST=0.0.0.0 para abrir de propósito.
const HOST = process.env.HOST || '127.0.0.1';

initSchema();

// Behind a reverse proxy (nginx/PaaS) so req.protocol reflects HTTPS — this
// makes the generated image URLs use https in production.
// Só o nginx local fica na frente: confiar no X-Forwarded-For só dele, senão
// qualquer um troca o IP e escapa do limite de tentativas (19/12/2026).
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

app.use(cors());
app.use(express.json({ limit: '200kb' }));
// Cabeçalhos de segurança básicos (sem helmet para não trazer dependência).
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});
app.use((req, _res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});
app.use('/uploads', express.static(join(__dirname, '..', 'uploads')));
app.use('/admin', express.static(join(__dirname, '..', 'public')));

app.get('/', (_req, res) => res.redirect('/admin'));
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/api', router);

// Multer / generic error handler
app.use((err, _req, res, _next) => {
  console.error(err);
  const status = err.status || err.statusCode || 500;
  // Erro interno não mostra a mensagem do servidor para quem está de fora.
  res.status(status).json({ error: status < 500 ? (err.message || 'Pedido inválido.') : 'Erro interno.' });
});

app.listen(PORT, HOST, () => {
  console.log(`🦩 Pink Flamingo API rodando em http://${HOST}:${PORT}`);
});
