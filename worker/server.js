/**
 * IGNITE // Local Daemon, Real Daily Auto-Spark Scheduler & UI Bridge (Powered by Z1e)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const engine = require('./douyin-engine');

const PORT = parseInt(process.env.IGNITE_PORT || '17420', 10);
const HOST = '127.0.0.1';
const ROOT_DIR = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT_DIR, 'index.html');
const CONFIG_PATH = path.join(__dirname, 'ignite-config.json');
const EXE_PATH = path.join(ROOT_DIR, 'IGNITE.exe');
const REG_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

const DEFAULT_CONFIG = {
  browser: 'edge',
  dryRun: false,
  delayMin: 1.5,
  delayMax: 3.0,
  pollMin: 20,
  startMin: 19 * 60,      // 19:00
  endMin: 22 * 60 + 30,   // 22:30
  autoSyncBeforeBurst: true,
  skipChattedToday: true,
  ignoreGroups: true,
  lastAutoRunDate: null,
  modules: {
    scheduler: true,
    throttle: true,
    reply: false,
  },
  replyMode: 'manual',
  api: { provider: 'deepseek', url: 'https://api.deepseek.com/v1', key: '', model: 'deepseek-chat' },
  phrases: [{ id: 1, text: '来续火花啦', active: true }],
  whitelist: [],
  discoveredContacts: [],
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        modules: { ...DEFAULT_CONFIG.modules, ...(parsed.modules || {}) },
        api: { ...DEFAULT_CONFIG.api, ...(parsed.api || {}) },
      };
    }
  } catch (_) {}
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  } catch (_) {}
}

function todayStr(dateObj = new Date()) {
  const d = dateObj;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtHHMM(dateObj) {
  return `${String(dateObj.getHours()).padStart(2, '0')}:${String(dateObj.getMinutes()).padStart(2, '0')}`;
}

// Windows Startup Registry helper (HKCU\...\Run\IGNITE)
function getAutoStartEnabled() {
  try {
    execFileSync('reg', ['query', REG_RUN_KEY, '/v', 'IGNITE'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

function setAutoStartEnabled(enabled) {
  try {
    if (enabled) {
      const cmd = `"${EXE_PATH}" --minimized`;
      execFileSync('reg', ['add', REG_RUN_KEY, '/v', 'IGNITE', '/t', 'REG_SZ', '/d', cmd, '/f'], { stdio: 'ignore' });
    } else {
      execFileSync('reg', ['delete', REG_RUN_KEY, '/v', 'IGNITE', '/f'], { stdio: 'ignore' });
    }
    return { ok: true, enabled: getAutoStartEnabled() };
  } catch (err) {
    return { ok: false, error: err.message, enabled: getAutoStartEnabled() };
  }
}

let config = loadConfig();
let busy = false;
let abortFlag = false;
const sseClients = new Set();
const lastPreviews = new Map();

// =========================================================
// REAL DAILY AUTO-SPARK SCHEDULER
// =========================================================
let scheduledRunMs = null;
let scheduledForDate = null;

function computeNextScheduledRun(forceRecompute = false) {
  const now = new Date();
  const today = todayStr(now);

  if (!config.modules.scheduler) {
    scheduledRunMs = null;
    scheduledForDate = null;
    return;
  }

  // Keep existing valid future schedule unless forced or date rolled over
  if (!forceRecompute && scheduledRunMs && scheduledForDate === today && scheduledRunMs > now.getTime() - 60_000 && config.lastAutoRunDate !== today) {
    return;
  }

  const startMin = Math.max(0, Math.min(1439, Number(config.startMin ?? 19 * 60)));
  const endMin = Math.max(0, Math.min(1439, Number(config.endMin ?? 22 * 60 + 30)));
  const durationMin = startMin <= endMin
    ? Math.max(1, endMin - startMin)
    : Math.max(1, (1440 - startMin) + endMin);

  const buildWindowStart = (dayOffset) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, Math.floor(startMin / 60), startMin % 60, 0, 0);
    return d.getTime();
  };

  // Already auto-ran today -> schedule inside tomorrow's window
  if (config.lastAutoRunDate === today) {
    const winStart = buildWindowStart(1);
    const randOffsetMs = Math.floor(Math.random() * durationMin * 60_000);
    scheduledRunMs = winStart + randOffsetMs;
    scheduledForDate = todayStr(new Date(winStart));
    return;
  }

  // Check if today's window is still active or upcoming
  const todayWinStart = buildWindowStart(0);
  const todayWinEnd = todayWinStart + durationMin * 60_000;
  const nowMs = now.getTime();

  if (nowMs < todayWinStart) {
    // Upcoming today: pick a random minute inside today's window
    const randOffsetMs = Math.floor(Math.random() * durationMin * 60_000);
    scheduledRunMs = todayWinStart + randOffsetMs;
    scheduledForDate = today;
  } else if (nowMs <= todayWinEnd) {
    // Already inside today's window and hasn't run yet!
    // Pick a random time between 45s from now and end of window (capped at 15 min so user sees timely catch-up)
    const remainingMs = Math.max(45_000, todayWinEnd - nowMs);
    const waitMs = Math.min(remainingMs, 45_000 + Math.floor(Math.random() * Math.min(remainingMs, 10 * 60_000)));
    scheduledRunMs = nowMs + waitMs;
    scheduledForDate = today;
  } else {
    // Today's window already passed -> schedule for tomorrow
    const tomWinStart = buildWindowStart(1);
    const randOffsetMs = Math.floor(Math.random() * durationMin * 60_000);
    scheduledRunMs = tomWinStart + randOffsetMs;
    scheduledForDate = todayStr(new Date(tomWinStart));
  }
}

function getSchedulerInfo() {
  computeNextScheduledRun(false);
  if (!config.modules.scheduler || !scheduledRunMs) {
    return { enabled: false, nextTriggerMs: null, nextPlanText: '已关闭' };
  }
  const d = new Date(scheduledRunMs);
  const isToday = todayStr(d) === todayStr();
  const label = `${isToday ? '今日' : '明日'} ${fmtHHMM(d)}`;
  return {
    enabled: true,
    nextTriggerMs: scheduledRunMs,
    nextPlanText: label,
    lastAutoRunDate: config.lastAutoRunDate,
  };
}

function broadcast(type, payload) {
  const line = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(line); } catch (_) { sseClients.delete(res); }
  }
}

function emitLog(level, message) {
  broadcast('log', { time: new Date().toTimeString().slice(0, 8), level, message });
}

function emitState() {
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  broadcast('state', {
    busy,
    rssMb,
    hasProfile: engine.hasSavedProfile(),
    autoStart: getAutoStartEnabled(),
    browsers: engine.detectBrowsers(),
    today: todayStr(),
    scheduler: getSchedulerInfo(),
    config,
  });
}

async function mergeSyncIntoConfig(contacts, pushInbox = false) {
  const personal = contacts.filter((c) => !c.isGroup);
  config.discoveredContacts = personal.map((c) => ({
    name: c.name,
    sparkDays: c.sparkDays,
    sparkStatus: c.sparkStatus,
    hasSpark: c.hasSpark,
    unread: c.unread,
    preview: c.preview,
  }));

  for (const c of personal) {
    const existing = config.whitelist.find((w) => w.name === c.name);
    if (existing) {
      if (c.sparkDays) existing.streak = c.sparkDays;
      existing.sparkStatus = c.sparkStatus;
      existing.hasSpark = c.hasSpark;
      existing.preview = c.preview;
    } else if (c.hasSpark) {
      config.whitelist.push({
        name: c.name,
        streak: c.sparkDays || 0,
        sparkStatus: c.sparkStatus || null,
        hasSpark: true,
        sparkEnabled: true,
        doneDate: null,
        preview: c.preview,
      });
    }

    const prev = lastPreviews.get(c.name);
    if (pushInbox || (prev && prev !== c.preview)) {
      if (c.preview) {
        broadcast('dm', { name: c.name, text: c.preview, unread: c.unread, hasSpark: c.hasSpark });
      }
    }
    lastPreviews.set(c.name, c.preview);
  }
  saveConfig();
}

async function executeScheduledAutoSpark() {
  if (busy) return;
  if (!engine.hasSavedProfile()) {
    emitLog('WARN', '定时续火跳过：尚未扫码登录抖音。');
    config.lastAutoRunDate = todayStr();
    saveConfig();
    computeNextScheduledRun(true);
    emitState();
    return;
  }

  const today = todayStr();
  busy = true;
  abortFlag = false;
  emitState();
  emitLog('SYS', '到达定时窗口，开始自动检查并续火花...');

  try {
    if (config.autoSyncBeforeBurst) {
      const { loggedIn, contacts } = await engine.syncContacts({
        browser: config.browser,
        pages: 4,
        onEvent: emitLog,
      });
      if (!loggedIn) return;
      if (contacts.length) await mergeSyncIntoConfig(contacts, false);
    }

    const targetNames = config.whitelist
      .filter((w) => w.sparkEnabled && (!config.skipChattedToday || w.doneDate !== today))
      .map((w) => w.name);

    if (!targetNames.length) {
      emitLog('OK', '定时检查完成：所有火花好友今日均已续火。');
    } else {
      const activePhrases = (config.phrases || []).filter((p) => p.active).map((p) => p.text);
      const phrases = activePhrases.length ? activePhrases : ['来续火花啦'];
      const result = await engine.sendBatch({
        targets: targetNames,
        phrases,
        minDelay: config.delayMin,
        maxDelay: config.delayMax,
        dryRun: false,
        browser: config.browser,
        keepWarm: false, // Scheduled run closes browser immediately when done!
        onEvent: emitLog,
        onProgress: (p) => broadcast('progress', p),
        shouldAbort: () => abortFlag,
      });

      if (result.sent.length) {
        for (const item of result.sent) {
          const w = config.whitelist.find((x) => x.name === item.name || item.name.includes(x.name));
          if (w) {
            w.doneDate = today;
            if (w.streak) w.streak += 1;
          }
        }
      }
    }

    config.lastAutoRunDate = today;
    saveConfig();
  } catch (err) {
    emitLog('WARN', '定时续火异常: ' + err.message);
  } finally {
    busy = false;
    abortFlag = false;
    broadcast('progress', { done: true });
    computeNextScheduledRun(true);
    emitState();
  }
}

async function generateAiReply(senderName, incomingText) {
  const baseUrl = String(config.api?.url || '').trim().replace(/\/+$/, '');
  const apiKey = String(config.api?.key || '').trim();
  const model = String(config.api?.model || '').trim();
  if (!baseUrl || !apiKey || !model) return null;

  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'system',
            content: '你是用户的日常聊天助手，替用户在抖音私信里简短自然地回复朋友。语气轻松口语化，像真人发微信/抖音一样，每次回复控制在 20 字以内，不要使用敬语、列表或客服腔。',
          },
          {
            role: 'user',
            content: `好友「${senderName}」发来消息：${incomingText}\n请直接输出一句简短回复：`,
          },
        ],
        max_tokens: 60,
        temperature: 0.75,
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    const text = (data?.choices?.[0]?.message?.content || '').trim().replace(/^["'「]|["'」]$/g, '');
    return text ? text.slice(0, 80) : null;
  } catch (_) {
    return null;
  }
}

let lastPollMs = Date.now();

async function executeScheduledInboxPoll() {
  if (busy || !config.modules.reply || !engine.hasSavedProfile()) return;
  busy = true;
  abortFlag = false;
  emitState();

  try {
    const { loggedIn, contacts } = await engine.syncContacts({
      browser: config.browser,
      pages: 2,
      onEvent: emitLog,
    });
    if (!loggedIn || !contacts.length) return;

    const personal = contacts.filter((c) => !c.isGroup);
    const newlyArrived = [];

    for (const c of personal) {
      const prev = lastPreviews.get(c.name);
      if (prev !== undefined && prev !== c.preview && c.preview) {
        newlyArrived.push(c);
      }
      lastPreviews.set(c.name, c.preview);
    }

    await mergeSyncIntoConfig(contacts, false);

    // Auto-reply if user enabled 'pool' or 'api' mode and new unread personal DMs arrived
    if (newlyArrived.length && (config.replyMode === 'pool' || config.replyMode === 'api')) {
      const activePhrases = (config.phrases || []).filter((p) => p.active).map((p) => p.text);
      for (const dm of newlyArrived.slice(0, 5)) {
        if (abortFlag) break;
        let replyText = null;
        if (config.replyMode === 'api') {
          replyText = await generateAiReply(dm.name, dm.preview);
        }
        if (!replyText && config.replyMode === 'pool') {
          replyText = activePhrases.length ? activePhrases[Math.floor(Math.random() * activePhrases.length)] : '来续火花啦';
        }
        if (replyText) {
          await engine.sendBatch({
            targets: [dm.name],
            phrases: [replyText],
            minDelay: 1.0,
            maxDelay: 2.0,
            dryRun: false,
            browser: config.browser,
            keepWarm: true,
            onEvent: emitLog,
            shouldAbort: () => abortFlag,
          });
        }
      }
    }
  } catch (err) {
    emitLog('WARN', '私信巡检异常: ' + err.message);
  } finally {
    lastPollMs = Date.now();
    busy = false;
    abortFlag = false;
    emitState();
  }
}

// Check scheduler & inbox poll every 15 seconds (also handles midnight 00:00 rollover!)
let lastKnownDate = todayStr();
setInterval(() => {
  const now = Date.now();
  const curDate = todayStr();
  if (curDate !== lastKnownDate) {
    lastKnownDate = curDate;
    computeNextScheduledRun(true);
    emitLog('SYS', `新的一天 (${curDate})，已重置今日续火状态并排期。`);
    emitState();
  }

  if (config.modules.scheduler && scheduledRunMs && !busy && config.lastAutoRunDate !== curDate) {
    if (now >= scheduledRunMs) {
      executeScheduledAutoSpark();
      return;
    }
  }

  if (config.modules.reply && !busy) {
    const pollIntervalMs = Math.max(5, Number(config.pollMin || 20)) * 60_000;
    if (now - lastPollMs >= pollIntervalMs) {
      executeScheduledInboxPoll();
    }
  }
}, 15_000);

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 2_000_000) req.destroy(); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (_) { resolve({}); }
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

setInterval(() => {
  if (!sseClients.size) return;
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  broadcast('telemetry', { rssMb, busy });
}, 2000);

computeNextScheduledRun(true);

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(INDEX_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (err) {
      res.writeHead(500);
      res.end('Failed to load index.html: ' + err.message);
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 2000\n\n');
    sseClients.add(res);
    emitState();
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
    return sendJson(res, 200, {
      ok: true,
      busy,
      rssMb,
      hasProfile: engine.hasSavedProfile(),
      autoStart: getAutoStartEnabled(),
      browsers: engine.detectBrowsers(),
      today: todayStr(),
      scheduler: getSchedulerInfo(),
      config,
    });
  }

  if (req.method === 'POST' && pathname === '/api/autostart') {
    const body = await readBody(req);
    const result = setAutoStartEnabled(Boolean(body.enabled));
    emitLog(result.ok ? 'OK' : 'WARN', result.ok
      ? `开机静默自启 -> ${result.enabled ? '已开启' : '已关闭'}`
      : `设置开机自启失败: ${result.error}`);
    emitState();
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && pathname === '/api/test-api') {
    const body = await readBody(req);
    const baseUrl = String(body.url || config.api.url || '').trim().replace(/\/+$/, '');
    const apiKey = String(body.key || config.api.key || '').trim();
    const model = String(body.model || config.api.model || '').trim();

    if (!baseUrl || !apiKey || !model) {
      return sendJson(res, 400, { ok: false, error: '请先填写 API Key（以及所需模型/地址）' });
    }

    const t0 = Date.now();
    try {
      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: '回复OK两个字即可' }],
          max_tokens: 12,
        }),
      });
      const ms = Date.now() - t0;
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const errMsg = data?.error?.message || `HTTP ${resp.status}`;
        emitLog('WARN', `AI 接口测试失败: ${errMsg}`);
        return sendJson(res, 200, { ok: false, error: errMsg, ms });
      }
      const reply = (data?.choices?.[0]?.message?.content || 'OK').trim();
      emitLog('OK', `AI 接口连通成功 (${model} · ${ms}ms · 回复: "${reply}")`);
      return sendJson(res, 200, { ok: true, ms, reply });
    } catch (err) {
      emitLog('WARN', `AI 接口连接异常: ${err.message}`);
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/config') {
    const patch = await readBody(req);
    const timeChanged = (patch.startMin !== undefined && patch.startMin !== config.startMin)
      || (patch.endMin !== undefined && patch.endMin !== config.endMin)
      || (patch.modules && patch.modules.scheduler !== undefined && patch.modules.scheduler !== config.modules.scheduler);

    config = {
      ...config,
      ...patch,
      modules: { ...config.modules, ...(patch.modules || {}) },
      api: { ...config.api, ...(patch.api || {}) },
    };
    saveConfig();

    if (timeChanged) {
      computeNextScheduledRun(true);
      const info = getSchedulerInfo();
      emitLog('SYS', info.enabled ? `定时排期已更新 -> ${info.nextPlanText}` : '定时自动续火已关闭');
    }

    emitState();
    return sendJson(res, 200, { ok: true, config, scheduler: getSchedulerInfo() });
  }

  if (req.method === 'POST' && pathname === '/api/abort') {
    if (busy) {
      abortFlag = true;
      emitLog('WARN', '收到停止请求，正在安全中止...');
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/sleep') {
    await engine.sleepWarmSession(emitLog);
    emitState();
    return sendJson(res, 200, { ok: true });
  }

  // Clean shutdown invoked by IGNITE.exe on full exit (closes warm browser cleanly!)
  if (req.method === 'POST' && pathname === '/api/shutdown') {
    sendJson(res, 200, { ok: true });
    await engine.sleepWarmSession();
    process.exit(0);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/login') {
    if (busy) return sendJson(res, 409, { ok: false, error: '当前有任务正在执行，请稍候。' });
    busy = true;
    emitState();
    sendJson(res, 200, { ok: true, started: true });
    try {
      await engine.runLogin({ browser: config.browser, onEvent: emitLog });
    } catch (err) {
      emitLog('WARN', '登录出错: ' + err.message);
    } finally {
      busy = false;
      emitState();
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/verify') {
    if (busy) return sendJson(res, 409, { ok: false, error: '当前有任务正在执行，请稍候。' });
    busy = true;
    emitState();
    sendJson(res, 200, { ok: true, started: true });
    try {
      await engine.verifySession({ browser: config.browser, onEvent: emitLog });
    } catch (err) {
      emitLog('WARN', '检测失败: ' + err.message);
    } finally {
      busy = false;
      emitState();
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/sync') {
    if (busy) return sendJson(res, 409, { ok: false, error: '当前有任务正在执行，请稍候。' });
    const body = await readBody(req);
    const pages = parseInt(body.pages || '4', 10);
    const pushInbox = Boolean(body.pushInbox);

    busy = true;
    emitState();
    sendJson(res, 200, { ok: true, started: true });

    try {
      const { loggedIn, contacts } = await engine.syncContacts({
        browser: config.browser,
        pages,
        onEvent: emitLog,
      });

      if (loggedIn && contacts.length) {
        await mergeSyncIntoConfig(contacts, pushInbox);
        broadcast('contacts_synced', {
          whitelist: config.whitelist,
          discoveredContacts: config.discoveredContacts,
        });
      }
    } catch (err) {
      emitLog('WARN', '同步失败: ' + err.message);
    } finally {
      busy = false;
      emitState();
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/burst') {
    if (busy) return sendJson(res, 409, { ok: false, error: '当前有任务正在执行，请稍候。' });
    const body = await readBody(req);
    const today = todayStr();
    const forceAll = Boolean(body.forceAll);
    const customTargets = Array.isArray(body.targets) ? body.targets : null;

    const targetNames = customTargets || config.whitelist
      .filter((w) => w.sparkEnabled && (forceAll || !config.skipChattedToday || w.doneDate !== today))
      .map((w) => w.name);

    if (!targetNames.length) {
      emitLog('OK', '白名单中所有开启续火的好友今日已完成，无需重复发送。');
      return sendJson(res, 200, { ok: true, skipped: true });
    }

    const activePhrases = (config.phrases || []).filter((p) => p.active).map((p) => p.text);
    const phrases = activePhrases.length ? activePhrases : ['来续火花啦'];

    busy = true;
    abortFlag = false;
    emitState();
    sendJson(res, 200, { ok: true, started: true, count: targetNames.length });

    try {
      const result = await engine.sendBatch({
        targets: targetNames,
        phrases,
        minDelay: config.delayMin,
        maxDelay: config.delayMax,
        dryRun: false,
        browser: config.browser,
        keepWarm: true,
        onEvent: emitLog,
        onProgress: (p) => broadcast('progress', p),
        shouldAbort: () => abortFlag,
      });

      if (result.sent.length) {
        for (const item of result.sent) {
          const w = config.whitelist.find((x) => x.name === item.name || item.name.includes(x.name));
          if (w) {
            w.doneDate = today;
            if (w.streak) w.streak += 1;
          }
        }
        saveConfig();
      }
    } catch (err) {
      emitLog('WARN', '补火执行异常: ' + err.message);
    } finally {
      busy = false;
      abortFlag = false;
      broadcast('progress', { done: true });
      emitState();
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reply') {
    if (busy) return sendJson(res, 409, { ok: false, error: '当前有任务正在执行，请稍候。' });
    const body = await readBody(req);
    const to = (body.to || '').trim();
    const message = (body.message || '').trim();
    if (!to || !message) return sendJson(res, 400, { ok: false, error: '缺少目标或消息内容' });

    busy = true;
    abortFlag = false;
    emitState();
    sendJson(res, 200, { ok: true, started: true });

    try {
      const result = await engine.sendBatch({
        targets: [to],
        phrases: [message],
        minDelay: 0,
        maxDelay: 0,
        dryRun: false,
        browser: config.browser,
        keepWarm: true,
        onEvent: emitLog,
        shouldAbort: () => abortFlag,
      });
      if (result.sent.length) {
        broadcast('reply_done', { name: result.sent[0].name, message, dryRun: config.dryRun });
      }
    } catch (err) {
      emitLog('WARN', '回复发送失败: ' + err.message);
    } finally {
      busy = false;
      emitState();
    }
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

process.on('SIGINT', async () => {
  await engine.sleepWarmSession();
  process.exit(0);
});

server.listen(PORT, HOST, () => {
  const info = getSchedulerInfo();
  console.log(`IGNITE Daemon Server listening on http://${HOST}:${PORT} | Next auto-spark: ${info.nextPlanText}`);
});
