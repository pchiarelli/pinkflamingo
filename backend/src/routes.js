import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { extname, join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { db, tx, bumpVersion, currentVersion, getSetting, setSetting } from './db.js';
import {
  requireAdmin,
  startSession,
  endSession,
  maxAdminSessions,
} from './auth.js';
import { buildPixPayload } from './pix.js';
import { estourou, quantos, zerar } from './limite.js';

// Recebedor Pix: salvo no banco (editável pelo painel), com fallback p/ env.
function pixConfig() {
  return {
    key: getSetting('pix_key', process.env.PIX_KEY || ''),
    name: getSetting('pix_name', process.env.PIX_NAME || 'Pink Flamingo'),
    city: getSetting('pix_city', process.env.PIX_CITY || 'Sao Paulo'),
  };
}

const __dirname = dirname(fileURLToPath(import.meta.url));
export const router = Router();

// ---- Image upload (multer → disk) -----------------------------------------
const EXT_IMAGEM = {
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  '.jpg': '.jpg', '.jpeg': '.jpg', '.png': '.png', '.webp': '.webp', '.gif': '.gif',
};
const extDe = (nome) => (extname(String(nome || '')).toLowerCase());
const storage = multer.diskStorage({
  destination: join(__dirname, '..', 'uploads'),
  // Nome gerado aqui, com extensão fixa pelo tipo: o nome enviado não decide
  // como o arquivo é servido (revisão de segurança 19/12/2026).
  filename: (_req, file, cb) => {
    const ext = EXT_IMAGEM[file.mimetype] || EXT_IMAGEM[extDe(file.originalname)] || '.jpg';
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    // Accept by mimetype, but also fall back to the file extension: some
    // clients send images as application/octet-stream when they don't set
    // an explicit content type, and we don't want to silently drop those.
    // Extensão de imagem SEMPRE; o tipo pode vir genérico (octet-stream) do app.
    const okMime = /^image\/(jpe?g|png|webp|gif)$/.test(file.mimetype) || file.mimetype === 'application/octet-stream';
    const okExt = /\.(jpe?g|png|webp|gif)$/i.test(file.originalname);
    cb(null, okMime && okExt);
  },
});

function imageUrl(req, filename) {
  return `${req.protocol}://${req.get('host')}/uploads/${filename}`;
}

// ---- Auth ------------------------------------------------------------------
function senhaFraca(s) {
  s = String(s || '');
  if (s.length < 10) return 'A nova senha deve ter ao menos 10 caracteres.';
  if (/^(pinkflamingo|admin|123456)/i.test(s)) return 'Escolha uma senha diferente da padrão.';
  return null;
}

// Limite de senha errada: 5 por IP e 10 por usuário em 15 min → 429 por 15 min.
const JANELA_LOGIN = 15 * 60e3;
router.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const kIp = `login-ip:${req.ip}`;
  const kUser = `login-user:${String(username || '').trim().toLowerCase()}`;
  if (quantos(kIp, JANELA_LOGIN) >= 5 || quantos(kUser, JANELA_LOGIN) >= 10) {
    console.warn(`[login] bloqueado ip=${req.ip}`);
    return res.status(429).json({ error: 'Muitas tentativas. Tente de novo em 15 minutos.' });
  }
  const admin = db
    .prepare('SELECT * FROM admins WHERE username = ?')
    .get(username || '');
  if (!admin || !bcrypt.compareSync(String(password || ''), admin.password_hash)) {
    estourou(kIp, 5, JANELA_LOGIN); estourou(kUser, 10, JANELA_LOGIN);
    console.warn(`[login] senha errada ip=${req.ip}`);
    return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
  }
  zerar(kIp);
  // Origem do login: campo explícito do cliente, senão deduz pelo User-Agent.
  // O app Flutter usa o http do Dart (UA "Dart/... (dart:io)"); o painel roda
  // no navegador. Assim funciona sem precisar recompilar o app.
  const ua = req.get('user-agent') || '';
  const client =
    (req.body && req.body.client) ||
    (/dart|flutter/i.test(ua) ? 'app' : 'web');
  res.json({ token: startSession(admin, client), username: admin.username });
});

router.post('/auth/logout', requireAdmin, (req, res) => {
  endSession(req.admin.jti);
  res.json({ ok: true });
});

router.post('/auth/change-password', requireAdmin, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const erroSenha = senhaFraca(newPassword);
  if (erroSenha) return res.status(400).json({ error: erroSenha });
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  if (!admin || !bcrypt.compareSync(currentPassword || '', admin.password_hash)) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hash, admin.id);
  res.json({ ok: true });
});

// Atualiza a conta admin (usuário e/ou senha). Exige a senha atual.
// Há sempre UMA conta admin — não existe rota para criar outras.
router.put('/auth/account', requireAdmin, (req, res) => {
  const { currentPassword, username, newPassword } = req.body || {};
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  if (!admin || !bcrypt.compareSync(currentPassword || '', admin.password_hash)) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  let user = admin.username;
  if (username && username.trim() && username.trim() !== admin.username) {
    user = username.trim();
    const exists = db
      .prepare('SELECT 1 FROM admins WHERE username = ? AND id <> ?')
      .get(user, admin.id);
    if (exists) return res.status(409).json({ error: 'Esse usuário já existe.' });
  }
  let hash = admin.password_hash;
  if (newPassword) {
    const erroSenha = senhaFraca(newPassword);
    if (erroSenha) return res.status(400).json({ error: erroSenha });
    hash = bcrypt.hashSync(newPassword, 10);
  }
  db.prepare('UPDATE admins SET username = ?, password_hash = ? WHERE id = ?')
    .run(user, hash, admin.id);

  // Optional: max simultaneous admin sessions.
  if (req.body.maxSessions != null) {
    const n = Math.max(1, parseInt(req.body.maxSessions, 10) || 1);
    setSetting('admin_max_sessions', n);
    // Lowering the limit kicks the oldest sessions (keep newest n).
    const rows = db
      .prepare('SELECT id FROM admin_sessions WHERE admin_id = ? ORDER BY rowid DESC')
      .all(admin.id);
    if (rows.length > n) {
      const keep = rows.slice(0, n).map((r) => r.id);
      const ph = keep.map(() => '?').join(',');
      db.prepare(
        `DELETE FROM admin_sessions WHERE admin_id = ? AND id NOT IN (${ph})`,
      ).run(admin.id, ...keep);
    }
  }
  res.json({ ok: true, username: user });
});

// Quem é o admin logado + config de sessões (para o formulário de conta).
router.get('/auth/me', requireAdmin, (req, res) => {
  const admin = db.prepare('SELECT username FROM admins WHERE id = ?').get(req.admin.id);
  const active = db
    .prepare('SELECT COUNT(*) AS n FROM admin_sessions WHERE admin_id = ?')
    .get(req.admin.id).n;
  res.json({
    username: admin ? admin.username : null,
    maxSessions: maxAdminSessions(),
    activeSessions: active,
  });
});

// ---- Configuração do Pix (admin) -------------------------------------------
router.get('/pix-config', requireAdmin, (_req, res) => {
  res.json(pixConfig());
});

router.put('/pix-config', requireAdmin, (req, res) => {
  const { key, name, city } = req.body || {};
  if (key != null) setSetting('pix_key', String(key).trim());
  if (name != null) setSetting('pix_name', String(name).trim());
  if (city != null) setSetting('pix_city', String(city).trim());
  res.json(pixConfig());
});

// ---- Categories ------------------------------------------------------------
router.get('/categories', (_req, res) => {
  const rows = db
    .prepare(
      `SELECT c.name, c.description,
              (SELECT COUNT(*) FROM products p
                WHERE p.category = c.name AND p.deleted_at IS NULL) AS count
       FROM categories c ORDER BY c.name`,
    )
    .all();
  res.json(rows);
});

// ---- Products --------------------------------------------------------------
router.get('/products', (req, res) => {
  const { category, q } = req.query;
  const where = ['deleted_at IS NULL'];
  const params = {};
  if (category) {
    where.push('category = @category');
    params.category = category;
  }
  if (q) {
    where.push('(LOWER(name) LIKE @q OR LOWER(category) LIKE @q)');
    params.q = `%${String(q).toLowerCase()}%`;
  }
  const sql =
    'SELECT id, name, price, category, image_url FROM products' +
    ` WHERE ${where.join(' AND ')}` +
    ' ORDER BY name';
  res.json(db.prepare(sql).all(params));
});

// Cheapest possible check: the central catalog version. The app compares this
// single integer to the one it already has to decide whether to sync.
router.get('/version', (_req, res) => {
  res.json({ version: currentVersion() });
});

// Delta sync: only products changed (or deleted) since the given version.
// `since` omitted → full snapshot (first load). Always returns the current
// central `version` so the client can store it as its new cursor.
router.get('/sync', (req, res) => {
  const since = req.query.since;
  const version = currentVersion();
  let rows;
  if (since != null && since !== '') {
    rows = db
      .prepare(
        `SELECT id, name, price, category, image_url, deleted_at
           FROM products WHERE rev > ?`,
      )
      .all(Number(since));
  } else {
    rows = db
      .prepare(
        `SELECT id, name, price, category, image_url, deleted_at
           FROM products WHERE deleted_at IS NULL`,
      )
      .all();
  }
  const products = rows.map((r) => ({
    id: r.id,
    name: r.name,
    price: r.price,
    category: r.category,
    image_url: r.image_url,
    deleted: r.deleted_at != null,
  }));
  res.json({ version, products });
});

router.get('/products/:id', (req, res) => {
  const row = db
    .prepare(
      'SELECT id, name, price, category, image_url FROM products WHERE id = ? AND deleted_at IS NULL',
    )
    .get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Produto não encontrado.' });
  res.json(row);
});

router.post('/products', requireAdmin, upload.single('image'), (req, res) => {
  const { name, price, category } = req.body;
  if (!name || !category) {
    return res.status(400).json({ error: 'name e category são obrigatórios.' });
  }
  const url = req.file ? imageUrl(req, req.file.filename) : null;
  const id = tx(() => {
    const version = bumpVersion();
    const info = db
      .prepare(
        'INSERT INTO products (name, price, category, image_url, rev) VALUES (?, ?, ?, ?, ?)',
      )
      .run(name, Math.max(0, Number(price) || 0), category, url, version);
    return info.lastInsertRowid;
  });
  res.status(201).json(
    db.prepare('SELECT id, name, price, category, image_url FROM products WHERE id = ?').get(id),
  );
});

router.put('/products/:id', requireAdmin, upload.single('image'), (req, res) => {
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Produto não encontrado.' });
  const name = req.body.name ?? existing.name;
  const price = req.body.price != null ? Math.max(0, Number(req.body.price) || 0) : existing.price;
  const category = req.body.category ?? existing.category;
  const url = req.file ? imageUrl(req, req.file.filename) : existing.image_url;
  tx(() => {
    const version = bumpVersion();
    db.prepare('UPDATE products SET name=?, price=?, category=?, image_url=?, rev=? WHERE id=?')
      .run(name, price, category, url, version, req.params.id);
  });
  res.json(
    db.prepare('SELECT id, name, price, category, image_url FROM products WHERE id = ?')
      .get(req.params.id),
  );
});

// Soft-delete so the change propagates through /sync (bumps the version).
router.delete('/products/:id', requireAdmin, (req, res) => {
  tx(() => {
    const version = bumpVersion();
    db.prepare("UPDATE products SET deleted_at=datetime('now'), rev=? WHERE id=?")
      .run(version, req.params.id);
  });
  res.status(204).end();
});

// ---- Kits ------------------------------------------------------------------
router.get('/kits', (_req, res) => {
  res.json(db.prepare('SELECT id, name, image_url FROM kits ORDER BY name').all());
});

router.post('/kits', requireAdmin, upload.single('image'), (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name é obrigatório.' });
  const url = req.file ? imageUrl(req, req.file.filename) : null;
  const info = db
    .prepare('INSERT INTO kits (name, image_url) VALUES (?, ?)')
    .run(name, url);
  res.status(201).json(
    db.prepare('SELECT id, name, image_url FROM kits WHERE id = ?').get(info.lastInsertRowid),
  );
});

router.delete('/kits/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM kits WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---- Orders ----------------------------------------------------------------
// Customers can create an order (public). Listing/managing is admin-only.
// Pedido público (app do cliente): só produto do catálogo, quantidade inteira
// de 1 a 999, até 50 itens, e no máximo 20 pedidos por IP por hora
// (revisão de segurança 19/12/2026: aceitava preço e quantidade negativos).
router.post('/orders', (req, res) => {
  const { customerName = '', eventDate = null, items = [] } = req.body || {};
  if (estourou(`pedido-ip:${req.ip}`, 20, 3600e3)) {
    return res.status(429).json({ error: 'Muitos pedidos. Tente mais tarde.' });
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return res.status(400).json({ error: 'O pedido precisa ter de 1 a 50 itens.' });
  }
  if (String(customerName).length > 120) return res.status(400).json({ error: 'Nome muito longo.' });
  if (eventDate != null && eventDate !== '' && !/^\d{4}-\d{2}-\d{2}/.test(String(eventDate))) {
    return res.status(400).json({ error: 'Data do evento inválida.' });
  }
  const findProduct = db.prepare(
    'SELECT name, price FROM products WHERE id = ? AND deleted_at IS NULL',
  );
  const linhas = [];
  for (const it of items) {
    const current = it && it.productId != null ? findProduct.get(it.productId) : null;
    const qtd = Number(it && it.quantity);
    if (!current) return res.status(400).json({ error: 'Produto não encontrado no catálogo.' });
    if (!Number.isInteger(qtd) || qtd < 1 || qtd > 999) {
      return res.status(400).json({ error: 'Quantidade deve ser de 1 a 999.' });
    }
    // Preço e nome SEMPRE do banco, nunca do app.
    linhas.push([it.productId, current.name, current.price, qtd]);
  }
  const id = tx(() => {
    const info = db
      .prepare('INSERT INTO orders (customer_name, event_date) VALUES (?, ?)')
      .run(String(customerName).trim(), eventDate || null);
    const orderId = info.lastInsertRowid;
    const insItem = db.prepare(
      `INSERT INTO order_items (order_id, product_id, name, price, quantity)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const [pid, name, price, qtd] of linhas) insItem.run(orderId, pid, name, price, qtd);
    return orderId;
  });
  res.status(201).json(getOrder(id));
});

router.get('/orders', requireAdmin, (_req, res) => {
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
  res.json(orders.map((o) => withItems(o)));
});

router.get('/orders/:id', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Pedido não encontrado.' });
  res.json(order);
});

router.patch('/orders/:id', requireAdmin, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const done = req.body.done != null ? (req.body.done ? 1 : 0) : order.done;
  const paid = req.body.paid != null ? (req.body.paid ? 1 : 0) : order.paid;
  const customerName = req.body.customerName ?? order.customer_name;
  const eventDate = req.body.eventDate ?? order.event_date;
  db.prepare('UPDATE orders SET done=?, paid=?, customer_name=?, event_date=? WHERE id=?')
    .run(done, paid, customerName, eventDate, req.params.id);
  res.json(getOrder(req.params.id));
});

router.delete('/orders/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM orders WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

function withItems(order) {
  const items = db
    .prepare('SELECT id, product_id, name, price, quantity FROM order_items WHERE order_id = ?')
    .all(order.id);
  const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
  return {
    id: order.id,
    customerName: order.customer_name,
    eventDate: order.event_date,
    done: !!order.done,
    paid: !!order.paid,
    createdAt: order.created_at,
    items,
    total,
    // Código Pix "copia e cola" já com o valor do pedido (preço autoritativo).
    pix: pixCode(total, order.id),
  };
}

/// Monta o código Pix se houver chave configurada e valor > 0.
function pixCode(amount, orderId) {
  const cfg = pixConfig();
  if (!cfg.key || amount <= 0) return null;
  return buildPixPayload({ ...cfg, amount, txid: String(orderId) });
}

function getOrder(id) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  return order ? withItems(order) : null;
}
