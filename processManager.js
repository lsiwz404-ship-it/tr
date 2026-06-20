const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const kill = require('tree-kill');

// runtime registry: botId -> { proc, status, startedAt, wantStop, restartHistory, timer }
const running = new Map();

const BOTS_DIR = path.join(__dirname, 'bots');
const MAX_RESTARTS_PER_HOUR = 20;

function botDir(botId) { return path.join(BOTS_DIR, botId); }
function logFile(botId) { return path.join(botDir(botId), 'run.log'); }

function appendLog(botId, line) {
  try {
    const stamp = new Date().toLocaleTimeString('en-GB');
    fs.appendFileSync(logFile(botId), `[${stamp}] ${line}\n`);
  } catch (e) {}
}

function getStatus(botId) {
  const entry = running.get(botId);
  return entry ? entry.status : 'stopped';
}
function getEntry(botId) { return running.get(botId); }

function readLogs(botId, lines = 300) {
  const file = logFile(botId);
  if (!fs.existsSync(file)) return '';
  const content = fs.readFileSync(file, 'utf8');
  const all = content.split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

function clearLogs(botId) {
  try { fs.writeFileSync(logFile(botId), ''); } catch (e) {}
}

// ---------- language detection ----------
function detectLanguage(dir, entryFile) {
  const ext = path.extname(entryFile).toLowerCase();
  if (ext === '.py') return 'python';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'node';
  if (fs.existsSync(path.join(dir, 'requirements.txt'))) return 'python';
  if (fs.existsSync(path.join(dir, 'package.json'))) return 'node';
  return 'node';
}

// ---------- Python discovery (robust, cross-platform) ----------
let _pyCache = null;

function tryRun(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { shell: false, encoding: 'utf8' });
    return r.status === 0;
  } catch (e) { return false; }
}

function findPython() {
  if (_pyCache) return _pyCache;
  const candidates = process.platform === 'win32'
    ? ['py', 'python', 'python3']
    : ['python3', 'python'];
  for (const c of candidates) {
    if (tryRun(c, ['--version'])) { _pyCache = c; return c; }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function pyArgs(extra) {
  // 'py' launcher needs '-3' to force python3 on windows
  const py = findPython();
  if (py === 'py') return ['-3', ...extra];
  return extra;
}

function downloadGetPip(destDir, cb) {
  const dest = path.join(destDir, 'get-pip.py');
  const file = fs.createWriteStream(dest);
  https.get('https://bootstrap.pypa.io/get-pip.py', (res) => {
    if (res.statusCode !== 200) return cb(new Error('download failed ' + res.statusCode));
    res.pipe(file);
    file.on('finish', () => file.close(() => cb(null, dest)));
  }).on('error', (e) => cb(e));
}

function ensurePip(botId, dir, cb) {
  const py = findPython();
  appendLog(botId, `🐍 فحص Python (${py})...`);

  // 1) try pip directly
  const check = spawnSync(py, pyArgs(['-m', 'pip', '--version']), { encoding: 'utf8' });
  if (check.status === 0) {
    appendLog(botId, '✅ pip متوفر: ' + (check.stdout || '').trim());
    return cb(null);
  }

  appendLog(botId, '⚠️ pip غير متوفر — جاري التهيئة التلقائية...');

  // 2) ensurepip
  const ensure = spawnSync(py, pyArgs(['-m', 'ensurepip', '--upgrade', '--default-pip']), { encoding: 'utf8' });
  if (ensure.status === 0) {
    appendLog(botId, '✅ تم تفعيل pip عبر ensurepip');
    return cb(null);
  }
  if (ensure.stderr) appendLog(botId, ensure.stderr.trim().split('\n').slice(-3).join('\n'));

  // 3) bootstrap via get-pip.py
  appendLog(botId, '⏬ تحميل get-pip.py من bootstrap.pypa.io ...');
  downloadGetPip(dir, (err, getPipPath) => {
    if (err) {
      appendLog(botId, '❌ فشل تحميل get-pip.py: ' + err.message);
      appendLog(botId, '💡 ثبّت Python من python.org مع تفعيل خيار "Add Python to PATH" و"pip"، ثم أعد المحاولة.');
      return cb(new Error('pip bootstrap failed'));
    }
    const boot = spawnSync(py, pyArgs([getPipPath, '--user']), { cwd: dir, encoding: 'utf8' });
    try { fs.unlinkSync(getPipPath); } catch (e) {}
    if (boot.status === 0) {
      appendLog(botId, '✅ تم تثبيت pip بنجاح');
      return cb(null);
    }
    if (boot.stderr) appendLog(botId, boot.stderr.trim().split('\n').slice(-5).join('\n'));
    appendLog(botId, '❌ تعذر تثبيت pip تلقائياً.');
    appendLog(botId, '💡 الحل: افتح CMD وشغّل:  python -m ensurepip --upgrade   ثم:  python -m pip install --upgrade pip');
    cb(new Error('pip bootstrap failed'));
  });
}

function installDeps(botId, dir, language, cb) {
  if (language === 'python') {
    const reqPath = path.join(dir, 'requirements.txt');
    if (!fs.existsSync(reqPath)) return cb(null);

    ensurePip(botId, dir, (err) => {
      if (err) return cb(err);
      const py = findPython();
      appendLog(botId, '⏳ تثبيت مكتبات Python (pip install -r requirements.txt)...');
      const install = spawn(py, pyArgs(['-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '-r', 'requirements.txt']), {
        cwd: dir,
        shell: false,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
      });
      let stderrBuf = '';
      install.stdout.on('data', (d) => appendLog(botId, d.toString().trim()));
      install.stderr.on('data', (d) => { const s = d.toString(); stderrBuf += s; appendLog(botId, s.trim()); });
      install.on('error', (e) => {
        appendLog(botId, '❌ تعذر تشغيل pip: ' + e.message);
        cb(e);
      });
      install.on('close', (code) => {
        if (code === 0) {
          appendLog(botId, '✅ تم تثبيت مكتبات Python بنجاح');
          return cb(null);
        }
        // Try --user as a fallback (permission issues on some systems)
        if (stderrBuf.includes('Permission') || stderrBuf.includes('access') || stderrBuf.includes('WinError')) {
          appendLog(botId, '🔁 إعادة المحاولة بـ --user ...');
          const retry = spawn(py, pyArgs(['-m', 'pip', 'install', '--user', '--no-cache-dir', '--disable-pip-version-check', '-r', 'requirements.txt']), {
            cwd: dir, shell: false
          });
          retry.stdout.on('data', (d) => appendLog(botId, d.toString().trim()));
          retry.stderr.on('data', (d) => appendLog(botId, d.toString().trim()));
          retry.on('close', (c2) => {
            if (c2 === 0) { appendLog(botId, '✅ تم التثبيت بنجاح (user)'); return cb(null); }
            appendLog(botId, '❌ فشل تثبيت المكتبات (كود ' + c2 + ')');
            cb(new Error('pip install failed'));
          });
          return;
        }
        appendLog(botId, '❌ فشل تثبيت مكتبات Python (كود ' + code + ')');
        cb(new Error('pip install failed'));
      });
    });
    return;
  }

  if (!fs.existsSync(path.join(dir, 'package.json'))) return cb(null);
  appendLog(botId, '⏳ تثبيت المكتبات (npm install)...');
  const install = spawn('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dir, shell: true });
  install.stdout.on('data', (d) => appendLog(botId, d.toString().trim()));
  install.stderr.on('data', (d) => appendLog(botId, d.toString().trim()));
  install.on('close', (code) => {
    if (code === 0) { appendLog(botId, '✅ تم تثبيت المكتبات بنجاح'); cb(null); }
    else { appendLog(botId, '❌ فشل تثبيت المكتبات (كود ' + code + ')'); cb(new Error('npm install failed')); }
  });
}

function spawnProcess(botId, entryFile, language, dir, onChange) {
  appendLog(botId, '🚀 تشغيل البوت...');
  const cmd = language === 'python' ? findPython() : 'node';
  const args = language === 'python' ? pyArgs([entryFile]) : [entryFile];
  const proc = spawn(cmd, args, {
    cwd: dir,
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    shell: false
  });

  const prev = running.get(botId) || {};
  running.set(botId, { ...prev, proc, status: 'running', startedAt: Date.now(), wantStop: false });
  if (onChange) onChange('running');

  proc.stdout.on('data', (d) => appendLog(botId, d.toString().trimEnd()));
  proc.stderr.on('data', (d) => appendLog(botId, '⚠️ ' + d.toString().trimEnd()));

  proc.on('error', (e) => {
    appendLog(botId, '❌ خطأ في تشغيل العملية: ' + e.message);
  });

  proc.on('exit', (code, signal) => {
    const entry = running.get(botId) || {};
    const manualStop = entry.wantStop === true;
    appendLog(botId, `⛔ توقف البوت (code: ${code}, signal: ${signal})`);

    if (manualStop) {
      running.set(botId, { ...entry, proc: null, status: 'stopped' });
      if (onChange) onChange('stopped');
      return;
    }

    const now = Date.now();
    const hourAgo = now - 60 * 60 * 1000;
    const history = (entry.restartHistory || []).filter((t) => t > hourAgo);

    if (history.length >= MAX_RESTARTS_PER_HOUR) {
      appendLog(botId, '🧯 تم تجاوز الحد الأقصى لإعادة التشغيل التلقائي (20/ساعة). افحص السجلات.');
      running.set(botId, { ...entry, proc: null, status: 'crashed', restartHistory: history });
      if (onChange) onChange('crashed');
      return;
    }

    running.set(botId, { ...entry, proc: null, status: 'restarting', restartHistory: [...history, now] });
    if (onChange) onChange('restarting');
    appendLog(botId, '♻️ إعادة تشغيل تلقائية بعد 3 ثواني (وضع 24/7)...');

    const timer = setTimeout(() => {
      const e2 = running.get(botId);
      if (!e2 || e2.wantStop) return;
      spawnProcess(botId, entryFile, language, dir, onChange);
    }, 3000);

    running.set(botId, { ...running.get(botId), timer });
  });
}

function startBot(botId, entryFile, onChange) {
  const current = running.get(botId);
  if (current && (current.status === 'running' || current.status === 'starting')) {
    return { ok: false, message: 'البوت يعمل بالفعل' };
  }
  const dir = botDir(botId);
  if (!fs.existsSync(dir)) return { ok: false, message: 'مجلد البوت غير موجود' };

  const language = detectLanguage(dir, entryFile);
  running.set(botId, { proc: null, status: 'starting', startedAt: Date.now(), wantStop: false, restartHistory: [] });
  if (onChange) onChange('starting');

  installDeps(botId, dir, language, (err) => {
    if (err) {
      running.set(botId, { ...running.get(botId), proc: null, status: 'crashed' });
      if (onChange) onChange('crashed');
      return;
    }
    spawnProcess(botId, entryFile, language, dir, onChange);
  });
  return { ok: true, language };
}

function stopBot(botId, cb) {
  const entry = running.get(botId);
  if (!entry || !entry.proc) {
    if (entry && entry.timer) clearTimeout(entry.timer);
    running.set(botId, { proc: null, status: 'stopped', startedAt: Date.now(), wantStop: true });
    return cb && cb(null);
  }
  running.set(botId, { ...entry, status: 'stopping', wantStop: true });
  appendLog(botId, '🛑 إيقاف البوت...');
  kill(entry.proc.pid, 'SIGTERM', (err) => { cb && cb(err); });
}

module.exports = {
  startBot, stopBot, getStatus, getEntry, readLogs, clearLogs,
  appendLog, botDir, detectLanguage, BOTS_DIR
};
