const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { S3Client, ListObjectsV2Command, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const CONFIG_PATH = path.join(__dirname, 'data', 'config.json');

// ── Helpers ──────────────────────────────────────────────────────────────────
function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}
function getS3Client(s3cfg) {
  return new S3Client({
    region: s3cfg.region || 'ewr1',
    endpoint: s3cfg.endpoint,
    credentials: {
      accessKeyId: s3cfg.accessKey,
      secretAccessKey: s3cfg.secretKey,
    },
    forcePathStyle: true,
  });
}

// Format seconds -> M:SS
function fmtDuration(secs) {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

// Parse FreePBX filename: direction-src-dst-YYYYMMDD-HHMMSS-unixts.ext.wav
function parseFilename(filename) {
  const base = filename.replace(/\.wav$/i, '');
  const parts = base.split('-');
  if (parts.length >= 6) {
    const direction = parts[0];
    const source = parts[1];
    const destination = parts[2];
    const datePart = parts[3]; // YYYYMMDD
    const timePart = parts[4]; // HHMMSS
    const date = datePart
      ? `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)}`
      : '';
    const time = timePart
      ? `${timePart.slice(0, 2)}:${timePart.slice(2, 4)}:${timePart.slice(4, 6)}`
      : '';
    return { direction, source, destination, date, time };
  }
  return { direction: '—', source: '—', destination: '—', date: '', time: '' };
}

// ── Middleware ────────────────────────────────────────────────────────────────
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || 'nimbus-call-records-secret-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 8 * 60 * 60 * 1000 }, // 8 hours
}));

function requireUser(req, res, next) {
  if (req.session.userId) return next();
  res.redirect('/login');
}
function requireAdmin(req, res, next) {
  if (req.session.isAdmin) return next();
  res.redirect('/admin/login');
}

// ── Auth Routes ───────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  if (req.session.userId) return res.redirect('/records');
  res.redirect('/login');
});

app.get('/login', (req, res) => {
  res.render('login', { error: null });
});

app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.username === username);
  if (!user) return res.render('login', { error: 'Invalid username or password.' });
  const match = await bcrypt.compare(password, user.password);
  if (!match) return res.render('login', { error: 'Invalid username or password.' });
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.displayName = user.displayName;
  res.redirect('/records');
});

app.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/login');
});

// ── Records Routes ────────────────────────────────────────────────────────────
app.get('/records', requireUser, async (req, res) => {
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.render('error', { message: 'No S3 configuration found for your account. Please contact the administrator.' });

  try {
    const client = getS3Client(user.s3);
    const prefix = user.s3.prefix ? user.s3.prefix.replace(/\/?$/, '/') : '';
    const cmd = new ListObjectsV2Command({
      Bucket: user.s3.bucket,
      Delimiter: '/',
      Prefix: prefix,
    });
    const data = await client.send(cmd);
    const years = (data.CommonPrefixes || [])
      .map(p => p.Prefix.replace(prefix, '').replace('/', ''))
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a));

    res.render('years', { years, displayName: user.displayName, search: req.query.q || '' });
  } catch (err) {
    console.error(err);
    res.render('error', { message: 'Failed to connect to storage: ' + err.message });
  }
});

app.get('/records/search', requireUser, async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  if (!q) return res.redirect('/records');
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.render('error', { message: 'No S3 configuration.' });

  try {
    const client = getS3Client(user.s3);
    const prefix = user.s3.prefix ? user.s3.prefix.replace(/\/?$/, '/') : '';
    let results = [];
    let ct;
    do {
      const cmd = new ListObjectsV2Command({
        Bucket: user.s3.bucket,
        Prefix: prefix,
        ContinuationToken: ct,
        MaxKeys: 1000,
      });
      const data = await client.send(cmd);
      const matches = (data.Contents || []).filter(obj => {
        const name = obj.Key.split('/').pop();
        return name && name.endsWith('.wav') && name.toLowerCase().includes(q);
      }).map(obj => ({ key: obj.Key, name: obj.Key.split('/').pop(), size: obj.Size }));
      results = results.concat(matches);
      ct = data.IsTruncated ? data.NextContinuationToken : null;
    } while (ct && results.length < 200);

    const files = results.map(r => {
      const parts = r.key.replace(prefix, '').split('/');
      return { ...r, parsed: parseFilename(r.name), pathParts: parts };
    });
    res.render('search', { files, query: req.query.q, displayName: user.displayName });
  } catch (err) {
    res.render('error', { message: 'Search failed: ' + err.message });
  }
});

app.get('/records/:year', requireUser, async (req, res) => {
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.render('error', { message: 'No S3 configuration.' });

  try {
    const client = getS3Client(user.s3);
    const prefix = user.s3.prefix ? user.s3.prefix.replace(/\/?$/, '/') : '';
    const yearPrefix = `${prefix}${req.params.year}/`;
    const cmd = new ListObjectsV2Command({
      Bucket: user.s3.bucket,
      Delimiter: '/',
      Prefix: yearPrefix,
    });
    const data = await client.send(cmd);
    const months = (data.CommonPrefixes || [])
      .map(p => p.Prefix.replace(yearPrefix, '').replace('/', ''))
      .filter(Boolean)
      .sort();
    res.render('months', { months, year: req.params.year, displayName: user.displayName });
  } catch (err) {
    res.render('error', { message: 'Failed to load months: ' + err.message });
  }
});

app.get('/records/:year/:month', requireUser, async (req, res) => {
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.render('error', { message: 'No S3 configuration.' });

  try {
    const client = getS3Client(user.s3);
    const prefix = user.s3.prefix ? user.s3.prefix.replace(/\/?$/, '/') : '';
    const monthPrefix = `${prefix}${req.params.year}/${req.params.month}/`;
    const cmd = new ListObjectsV2Command({
      Bucket: user.s3.bucket,
      Delimiter: '/',
      Prefix: monthPrefix,
    });
    const data = await client.send(cmd);
    const days = (data.CommonPrefixes || [])
      .map(p => p.Prefix.replace(monthPrefix, '').replace('/', ''))
      .filter(Boolean)
      .sort();
    res.render('days', { days, year: req.params.year, month: req.params.month, displayName: user.displayName });
  } catch (err) {
    res.render('error', { message: 'Failed to load days: ' + err.message });
  }
});

app.get('/records/:year/:month/:day', requireUser, async (req, res) => {
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.render('error', { message: 'No S3 configuration.' });

  try {
    const client = getS3Client(user.s3);
    const prefix = user.s3.prefix ? user.s3.prefix.replace(/\/?$/, '/') : '';
    const dayPrefix = `${prefix}${req.params.year}/${req.params.month}/${req.params.day}/`;
    const cmd = new ListObjectsV2Command({
      Bucket: user.s3.bucket,
      Prefix: dayPrefix,
    });
    const data = await client.send(cmd);
    const files = (data.Contents || [])
      .filter(obj => {
        const name = obj.Key.split('/').pop();
        return name && name.toLowerCase().endsWith('.wav');
      })
      .map(obj => ({ key: obj.Key, name: obj.Key.split('/').pop(), size: obj.Size, parsed: parseFilename(obj.Key.split('/').pop()) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.render('files', {
      files,
      year: req.params.year,
      month: req.params.month,
      day: req.params.day,
      displayName: user.displayName,
    });
  } catch (err) {
    res.render('error', { message: 'Failed to load recordings: ' + err.message });
  }
});

// ── Stream / Download ─────────────────────────────────────────────────────────
app.get('/stream', requireUser, async (req, res) => {
  const key = req.query.key;
  if (!key) return res.status(400).send('Missing key');
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.status(403).send('No S3 config');

  try {
    const client = getS3Client(user.s3);
    const command = new GetObjectCommand({ Bucket: user.s3.bucket, Key: key });

    // Support range requests for audio seeking
    if (req.headers.range) {
      command.input.Range = req.headers.range;
    }

    const s3res = await client.send(command);
    const headers = {
      'Content-Type': s3res.ContentType || 'audio/wav',
      'Accept-Ranges': 'bytes',
    };
    if (s3res.ContentLength) headers['Content-Length'] = s3res.ContentLength;
    if (s3res.ContentRange) headers['Content-Range'] = s3res.ContentRange;

    res.writeHead(s3res.ContentRange ? 206 : 200, headers);
    s3res.Body.pipe(res);
  } catch (err) {
    console.error('Stream error:', err);
    res.status(500).send('Stream error: ' + err.message);
  }
});

app.get('/download', requireUser, async (req, res) => {
  const key = req.query.key;
  if (!key) return res.status(400).send('Missing key');
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.session.userId);
  if (!user || !user.s3) return res.status(403).send('No S3 config');

  try {
    const client = getS3Client(user.s3);
    const filename = key.split('/').pop();
    const command = new GetObjectCommand({ Bucket: user.s3.bucket, Key: key });
    const s3res = await client.send(command);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'audio/wav');
    if (s3res.ContentLength) res.setHeader('Content-Length', s3res.ContentLength);
    s3res.Body.pipe(res);
  } catch (err) {
    res.status(500).send('Download error: ' + err.message);
  }
});

// ── Admin Routes ──────────────────────────────────────────────────────────────
app.get('/admin/login', (req, res) => {
  res.render('admin-login', { error: null });
});

app.post('/admin/login', async (req, res) => {
  const { username, password } = req.body;
  const cfg = loadConfig();
  if (username !== cfg.adminUsername) return res.render('admin-login', { error: 'Invalid credentials.' });
  const match = await bcrypt.compare(password, cfg.adminPassword);
  if (!match) return res.render('admin-login', { error: 'Invalid credentials.' });
  req.session.isAdmin = true;
  res.redirect('/admin');
});

app.get('/admin/logout', (req, res) => {
  req.session.isAdmin = false;
  res.redirect('/admin/login');
});

app.get('/admin', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  // Don't send passwords to template
  const users = cfg.users.map(u => ({ ...u, password: undefined }));
  res.render('admin', { users, message: req.query.msg || null });
});

app.post('/admin/users/add', requireAdmin, async (req, res) => {
  const { username, password, displayName, endpoint, bucket, accessKey, secretKey, region, prefix } = req.body;
  if (!username || !password) return res.redirect('/admin?msg=Username+and+password+required');
  const cfg = loadConfig();
  if (cfg.users.find(u => u.username === username)) return res.redirect('/admin?msg=Username+already+exists');
  const hashed = await bcrypt.hash(password, 10);
  cfg.users.push({
    id: uuidv4(),
    username,
    password: hashed,
    displayName: displayName || username,
    s3: { endpoint, bucket, accessKey, secretKey, region: region || 'ewr1', prefix: prefix || '' },
  });
  saveConfig(cfg);
  res.redirect('/admin?msg=User+added+successfully');
});

app.post('/admin/users/:id/edit', requireAdmin, async (req, res) => {
  const { password, displayName, endpoint, bucket, accessKey, secretKey, region, prefix } = req.body;
  const cfg = loadConfig();
  const user = cfg.users.find(u => u.id === req.params.id);
  if (!user) return res.redirect('/admin?msg=User+not+found');

  user.displayName = displayName || user.displayName;
  user.s3 = { endpoint, bucket, accessKey, secretKey: secretKey || user.s3.secretKey, region: region || 'ewr1', prefix: prefix || '' };
  if (password) user.password = await bcrypt.hash(password, 10);
  saveConfig(cfg);
  res.redirect('/admin?msg=User+updated+successfully');
});

app.post('/admin/users/:id/delete', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  cfg.users = cfg.users.filter(u => u.id !== req.params.id);
  saveConfig(cfg);
  res.redirect('/admin?msg=User+deleted');
});

app.post('/admin/password', requireAdmin, async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) return res.redirect('/admin?msg=Password+must+be+at+least+8+characters');
  const cfg = loadConfig();
  cfg.adminPassword = await bcrypt.hash(newPassword, 10);
  saveConfig(cfg);
  res.redirect('/admin?msg=Admin+password+updated');
});

// ── 404 / Error ───────────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).render('error', { message: 'Page not found.' }));

app.listen(PORT, () => {
  console.log(`\n✅ Call Records server running at http://localhost:${PORT}`);
  console.log(`   Admin panel: http://localhost:${PORT}/admin/login`);
  console.log(`   Default admin login: admin / changeme\n`);
});
