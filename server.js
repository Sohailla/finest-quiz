// Live quiz server: TV screen + phones. Run with: npm start
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const QUESTION_MS = Number(process.env.QUESTION_MS) || 15000;
const REVEAL_MS = Number(process.env.REVEAL_MS) || 7000;
const INTRO_MS = Number(process.env.INTRO_MS) || 15000;
const MAX_PLAYERS = 2000;
// Only the person with this key can start or reset the quiz.
const HOST_KEY = process.env.HOST_KEY || crypto.randomBytes(4).toString('hex');

const questions = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
const players = new Map(); // id -> { name, score, answer, gained }
const clients = new Set(); // { res, playerId, isHost }

let phase = 'lobby'; // lobby | intro | question | reveal | end
let index = 0;
let endsAt = 0;
let timer = null;

function lanAddress() {
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    list.filter(n => n.family === 'IPv4' && !n.internal).map(n => ({ name, address: n.address })));
  const real = all.find(n => !/vethernet|virtual|vmware|vbox|wsl|bluetooth|loopback/i.test(n.name));
  return (real || all[0] || { address: 'localhost' }).address;
}
const joinUrl = () => process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://${lanAddress()}:${PORT}`;

const ranking = () => [...players.values()].sort((a, b) => b.score - a.score);

function stateFor(client) {
  const s = { phase, index, total: questions.length, players: players.size, values: questions.map(q => q.value) };
  const q = questions[index];
  if (phase === 'question' || phase === 'reveal') {
    Object.assign(s, { value: q.value, question: q.question, options: q.options, definition: q.definition });
  }
  if (phase === 'question') {
    s.remainingMs = Math.max(0, endsAt - Date.now());
    s.durationMs = QUESTION_MS;
    s.answered = [...players.values()].filter(p => p.answer !== null).length;
  }
  if (phase === 'reveal') {
    s.correct = q.correct; // sent only after time is over
    s.counts = q.options.map((_, i) => [...players.values()].filter(p => p.answer === i).length);
  }
  if (phase === 'intro') {
    s.remainingMs = Math.max(0, endsAt - Date.now());
    s.durationMs = INTRO_MS;
  }
  if (client.isHost) {
    s.joinUrl = joinUrl();
    if (phase === 'end') s.top = ranking().slice(0, 5).map(p => ({ name: p.name, score: p.score }));
  }
  const me = players.get(client.playerId);
  if (client.playerId) {
    s.me = me ? { name: me.name, score: me.score, answer: me.answer, gained: me.gained, rank: ranking().indexOf(me) + 1 } : null;
  }
  return s;
}

const send = client => client.res.write(`data: ${JSON.stringify(stateFor(client))}\n\n`);
const broadcast = () => clients.forEach(send);

// Join and answer counts change often, so the TV is updated at most 4 times a second.
let hostUpdate = null;
function updateHosts() {
  hostUpdate ||= setTimeout(() => {
    hostUpdate = null;
    clients.forEach(c => c.isHost && send(c));
  }, 250);
}

function showQuestion(i) {
  clearTimeout(timer);
  index = i;
  phase = 'question';
  endsAt = Date.now() + QUESTION_MS;
  players.forEach(p => { p.answer = null; p.gained = 0; });
  timer = setTimeout(reveal, QUESTION_MS);
  broadcast();
}

// The six values are shown first, then the questions start on their own.
function showIntro() {
  clearTimeout(timer);
  phase = 'intro';
  endsAt = Date.now() + INTRO_MS;
  timer = setTimeout(() => showQuestion(0), INTRO_MS);
  broadcast();
}

function reveal() {
  phase = 'reveal';
  timer = setTimeout(() => {
    if (index + 1 < questions.length) return showQuestion(index + 1);
    phase = 'end';
    broadcast();
  }, REVEAL_MS);
  broadcast();
}

function reset() {
  clearTimeout(timer);
  phase = 'lobby';
  index = 0;
  players.forEach(p => { p.score = 0; p.answer = null; p.gained = 0; });
  broadcast();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 2000) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}') || {}); } catch (e) { reject(e); } });
  });
}

const reply = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml' };
const PAGES = { '/': 'play.html', '/screen': 'screen.html' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      const client = { res, playerId: url.searchParams.get('player'), isHost: url.searchParams.get('key') === HOST_KEY };
      clients.add(client);
      req.on('close', () => clients.delete(client));
      return send(client);
    }

    if (url.pathname === '/qr.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end(await QRCode.toString(joinUrl(), { type: 'svg', margin: 1 }));
    }

    if (req.method === 'POST') {
      const body = await readBody(req);

      if (url.pathname === '/join') {
        const name = String(body.name || '').trim().slice(0, 24);
        if (!name) return reply(res, 400, { error: 'Please type your name.' });
        if (players.size >= MAX_PLAYERS) return reply(res, 403, { error: 'The quiz is full.' });
        const id = crypto.randomUUID();
        players.set(id, { name, score: 0, answer: null, gained: 0 });
        updateHosts();
        return reply(res, 200, { id });
      }

      if (url.pathname === '/answer') {
        const p = players.get(body.id);
        const q = questions[index];
        const choice = body.choice;
        const left = endsAt - Date.now();
        if (!p || phase !== 'question' || body.index !== index || left <= 0 || p.answer !== null ||
            !Number.isInteger(choice) || choice < 0 || choice >= q.options.length) {
          return reply(res, 409, { error: 'Answer not accepted.' });
        }
        p.answer = choice;
        // Correct = 500 points, plus up to 500 more for speed.
        p.gained = choice === q.correct ? 500 + Math.round(500 * left / QUESTION_MS) : 0;
        p.score += p.gained;
        updateHosts();
        return reply(res, 200, { ok: true });
      }

      if (url.pathname === '/host') {
        if (body.key !== HOST_KEY) return reply(res, 403, { error: 'Wrong host key.' });
        if (body.action === 'start' && (phase === 'lobby' || phase === 'end')) { reset(); showIntro(); }
        else if (body.action === 'reset') reset();
        return reply(res, 200, { ok: true });
      }
    }

    const file = PAGES[url.pathname] || url.pathname.slice(1);
    const root = path.join(__dirname, 'public');
    const full = path.join(root, path.normalize(file));
    const type = TYPES[path.extname(full)];
    if (req.method !== 'GET' || !full.startsWith(root + path.sep) || !type) return reply(res, 404, { error: 'Not found' });
    fs.readFile(full, (err, data) => {
      if (err) return reply(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': type });
      res.end(data);
    });
  } catch {
    if (!res.headersSent) reply(res, 400, { error: 'Bad request' });
  }
});

server.listen(PORT, () => {
  console.log(`TV screen:  http://localhost:${PORT}/screen?key=${HOST_KEY}`);
  console.log(`Phones:     ${joinUrl()}`);
});
