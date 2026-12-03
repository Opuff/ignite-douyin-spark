/**
 * IGNITE // Douyin Invisible Warm-Session Engine v2 (Powered by Z1e)
 * - Only QR Login shows a visible browser window.
 * - Sync, Burst, and Console Quick-Reply run 100% INVISIBLY (--headless=new):
 *   Zero popup windows, zero mouse/keyboard interference, safe while gaming!
 * - Warm Session Pool: keeps one invisible IM page ready for ~1s instant Console replies,
 *   then auto-sleeps after 3 minutes of inactivity to drop RAM back to ~20MB.
 */

const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { resolveBrowser, detectBrowsers } = require('./browser-detect');
const selectors = require('./selectors.json');

// Fresh writable profile dir (avoids Error code 5 ACL issues from moved C: folders)
const DEFAULT_PROFILE_DIR = process.env.IGNITE_PROFILE_DIR || path.join(__dirname, 'profile-data');
const IDLE_SLEEP_MS = 3 * 60 * 1000; // Auto-close invisible browser after 3 min idle
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Warm invisible session state
let warm = {
  context: null,
  page: null,
  browser: 'edge',
  ready: false,
  idleTimer: null,
};

function randomDelaySec(minSec, maxSec) {
  const lo = Math.min(minSec, maxSec);
  const hi = Math.max(minSec, maxSec);
  return lo + Math.random() * (hi - lo);
}

function formatLaunchError(err) {
  const msg = String(err && err.message ? err.message : err);
  if (/ProcessSingleton|Error code: 5|Lock file/i.test(msg)) {
    return '浏览器配置目录被占用或无写入权限 (Error 5)：请关闭残留的 Edge 进程，或删除旧的 profile 目录后重试。';
  }
  return msg.split('\n')[0].slice(0, 180);
}

function cleanStaleLocks(dir) {
  for (const f of ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    const p = path.join(dir, f);
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
  }
}

function classifyConversation(name, lines) {
  const rest = lines.slice(1);
  let sparkDays = null;
  let sparkStatus = null;
  let unread = 0;

  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (/^重燃中\s*\d+\/\d+$/.test(t)) {
      sparkStatus = t;
    } else if (i === 0 && /^\d{1,5}$/.test(t)) {
      sparkDays = parseInt(t, 10);
    }
  }

  const last = rest[rest.length - 1];
  if (rest.length >= 2 && /^\d{1,3}\+?$/.test(last)) {
    unread = parseInt(last, 10) || 0;
  }

  const preview = rest.join(' · ').slice(0, 90);
  const hasGroupTitle = /(粉丝群|群聊|分部|改枪\d+|交流群|水友群|情报局|\d+群|[①②③④⑤⑥⑦⑧⑨⑩]$|AI分身)/.test(name);
  const hasGroupMsg = rest.some((t) => /(加入了群聊|创建了群聊|^AI分身$)/.test(t));
  const hasSenderPrefix = rest.some((t) => /^[^：:]{1,24}[：:](?!\d{2})/.test(t) && !/^分享\[/.test(t));
  const isGroup = !sparkDays && !sparkStatus && (hasGroupTitle || hasGroupMsg || hasSenderPrefix);

  return {
    sparkDays,
    sparkStatus,
    hasSpark: Boolean(sparkDays || sparkStatus),
    unread,
    isGroup,
    preview,
  };
}

function hasSavedProfile(profileDir = DEFAULT_PROFILE_DIR) {
  return fs.existsSync(path.join(profileDir, 'Default', 'Network', 'Cookies'))
    || fs.existsSync(path.join(profileDir, 'Default', 'Cookies'));
}

async function sleepWarmSession(onEvent = () => {}) {
  clearTimeout(warm.idleTimer);
  warm.idleTimer = null;
  if (warm.context) {
    const ctx = warm.context;
    warm.context = null;
    warm.page = null;
    warm.ready = false;
    try { await ctx.close(); } catch (_) {}
    onEvent('SYS', '后台引擎已休眠。');
  }
}

function touchIdleTimer(onEvent = () => {}) {
  clearTimeout(warm.idleTimer);
  warm.idleTimer = setTimeout(() => {
    sleepWarmSession(onEvent);
  }, IDLE_SLEEP_MS);
}

async function launchContext({ browser = 'edge', visible = false, profileDir = DEFAULT_PROFILE_DIR, onEvent = () => {} } = {}) {
  const browserInfo = resolveBrowser(browser);
  fs.mkdirSync(profileDir, { recursive: true });
  cleanStaleLocks(profileDir);

  const launchArgs = [
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
  ];

  // Off-screen real browser window: genuine browser fingerprint (avoids Douyin headless captcha)
  // while remaining completely invisible off-screen with zero mouse/keyboard interference.
  if (!visible) {
    launchArgs.push('--window-position=-32000,-32000', '--window-size=1280,820', '--mute-audio');
  }

  if (visible) {
    onEvent('SYS', `正在打开 ${browserInfo.name} 登录窗口...`);
  }

  try {
    const context = await chromium.launchPersistentContext(profileDir, {
      executablePath: browserInfo.executablePath,
      headless: false,
      viewport: { width: 1280, height: 820 },
      args: launchArgs,
    });
    const page = context.pages()[0] || (await context.newPage());
    return { context, page, browserInfo };
  } catch (err) {
    throw new Error(formatLaunchError(err));
  }
}

async function isLoggedIn(context) {
  try {
    const cookies = await context.cookies(['https://www.douyin.com', 'https://sso.douyin.com']);
    const authNames = new Set(selectors.authCookieNames || ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']);
    return Boolean(cookies.find((c) => authNames.has(c.name) && c.value && c.value.length > 6));
  } catch (_) {
    return false;
  }
}

async function checkCaptcha(page) {
  for (const sel of selectors.captchaIndicators) {
    try {
      if (await page.locator(sel).first().isVisible({ timeout: 200 })) return true;
    } catch (_) {}
  }
  return false;
}

async function openChatPanel(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors.chatEntrySelectors) {
      try {
        const loc = page.locator(sel).first();
        if (await loc.isVisible({ timeout: 300 })) {
          await loc.click();
          await sleep(1000);
          return true;
        }
      } catch (_) {}
    }
    await sleep(500);
  }
  return false;
}

/**
 * Ensures one invisible Douyin IM session is warm and ready.
 * Subsequent replies / syncs reuse this page directly (~1s response, zero relaunch!).
 */
async function ensureWarmSession({ browser = 'edge', onEvent = () => {} } = {}) {
  if (warm.context && warm.page && !warm.page.isClosed() && warm.browser === browser && warm.ready) {
    touchIdleTimer(onEvent);
    return { context: warm.context, page: warm.page, reused: true };
  }

  await sleepWarmSession();

  const { context, page } = await launchContext({ browser, visible: false, onEvent });
  context.on('close', () => {
    warm.context = null;
    warm.page = null;
    warm.ready = false;
  });

  await page.goto(selectors.baseUrl, { waitUntil: 'domcontentloaded' });
  await sleep(1600);

  if (await checkCaptcha(page)) {
    await context.close().catch(() => {});
    onEvent('WARN', '检测到抖音安全验证，请点击「扫码登录」完成验证后重试。');
    return { captcha: true };
  }

  if (!(await isLoggedIn(context))) {
    await context.close().catch(() => {});
    onEvent('WARN', '当前未登录抖音，请先点击「扫码登录」');
    return { loggedIn: false };
  }

  const opened = await openChatPanel(page, 15000);
  if (!opened) {
    await context.close().catch(() => {});
    onEvent('WARN', '未能打开私信列表，请重试。');
    return { loggedIn: true, failed: true };
  }

  warm.context = context;
  warm.page = page;
  warm.browser = browser;
  warm.ready = true;
  touchIdleTimer(onEvent);

  return { context, page, reused: false, loggedIn: true };
}

async function readConversations(page, maxScrollPages = 4) {
  const collected = new Map();

  const collectVisible = async () => {
    const frames = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
    for (const frame of frames) {
      try {
        const res = await frame.evaluate(() => {
          document.querySelectorAll('[data-ignite-conv]').forEach((el) => el.removeAttribute('data-ignite-conv'));
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 820;

          const candidates = [];
          const all = Array.from(document.querySelectorAll('div, li'));
          for (const el of all) {
            const r = el.getBoundingClientRect();
            if (r.width < 170 || r.width > 560 || r.height < 46 || r.height > 115) continue;
            if (r.top < 40 || r.bottom > vh + 80 || r.left < vw * 0.25) continue;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;

            const imgs = Array.from(el.querySelectorAll('img'));
            const hasAvatar = imgs.some((img) => {
              const ir = img.getBoundingClientRect();
              return ir.width >= 26 && ir.width <= 68 && Math.abs(ir.width - ir.height) <= 10;
            });
            if (!hasAvatar) continue;

            const text = (el.innerText || '').trim();
            if (!text || text.length > 240) continue;
            candidates.push({ el, r, text });
          }

          const groups = new Map();
          for (const c of candidates) {
            const parent = c.el.parentElement;
            if (!parent) continue;
            if (!groups.has(parent)) groups.set(parent, []);
            groups.get(parent).push(c);
          }

          let best = [];
          let bestParent = null;
          for (const [parent, arr] of groups.entries()) {
            const unique = arr.filter((a) => !arr.some((b) => b !== a && b.el.contains(a.el)));
            if (unique.length > best.length) {
              best = unique;
              bestParent = parent;
            }
          }

          best.sort((a, b) => a.r.top - b.r.top);

          let scrollContainer = bestParent;
          while (scrollContainer && scrollContainer !== document.body) {
            const st = window.getComputedStyle(scrollContainer);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && scrollContainer.scrollHeight > scrollContainer.clientHeight + 20) {
              scrollContainer.setAttribute('data-ignite-scroll', '1');
              break;
            }
            scrollContainer = scrollContainer.parentElement;
          }

          return best.map((item, i) => {
            item.el.setAttribute('data-ignite-conv', String(i));
            const lines = item.text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            return {
              name: lines[0] || '(未知)',
              lines,
              selector: `[data-ignite-conv='${i}']`,
            };
          });
        });

        if (res && res.length) {
          for (const row of res) {
            if (!collected.has(row.name)) {
              const meta = classifyConversation(row.name, row.lines);
              collected.set(row.name, {
                idx: collected.size + 1,
                name: row.name,
                ...meta,
                selector: row.selector,
              });
            }
          }
          return true;
        }
      } catch (_) {}
    }
    return false;
  };

  for (let attempt = 0; attempt < 10; attempt++) {
    const ok = await collectVisible();
    if (ok && collected.size > 0) break;
    await sleep(800);
  }

  for (let p = 1; p < maxScrollPages; p++) {
    const moved = await page.evaluate(() => {
      const sc = document.querySelector('[data-ignite-scroll="1"]');
      if (!sc) return false;
      const before = sc.scrollTop;
      sc.scrollTop = before + Math.max(320, sc.clientHeight * 0.8);
      return sc.scrollTop > before + 5;
    }).catch(() => false);
    if (!moved) break;
    await sleep(650);
    await collectVisible();
  }

  await page.evaluate(() => {
    const sc = document.querySelector('[data-ignite-scroll="1"]');
    if (sc) sc.scrollTop = 0;
  }).catch(() => {});
  await sleep(250);

  return Array.from(collected.values());
}

async function clickConversationByName(page, nameQuery, maxScrollPages = 6) {
  await page.evaluate(() => {
    const sc = document.querySelector('[data-ignite-scroll="1"]');
    if (sc) sc.scrollTop = 0;
  }).catch(() => {});
  await sleep(300);

  for (let p = 0; p < maxScrollPages; p++) {
    const hit = await page.evaluate((query) => {
      document.querySelectorAll('[data-ignite-target]').forEach((el) => el.removeAttribute('data-ignite-target'));
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 820;

      const all = Array.from(document.querySelectorAll('div, li'));
      for (const el of all) {
        const r = el.getBoundingClientRect();
        if (r.width < 170 || r.width > 560 || r.height < 46 || r.height > 115) continue;
        if (r.top < 40 || r.bottom > vh + 40 || r.left < vw * 0.25) continue;
        const imgs = Array.from(el.querySelectorAll('img'));
        const hasAvatar = imgs.some((img) => {
          const ir = img.getBoundingClientRect();
          return ir.width >= 26 && ir.width <= 68 && Math.abs(ir.width - ir.height) <= 10;
        });
        if (!hasAvatar) continue;

        const text = (el.innerText || '').trim();
        const firstLine = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
        if (firstLine && firstLine.includes(query)) {
          el.setAttribute('data-ignite-target', '1');
          return { name: firstLine };
        }
      }
      return null;
    }, nameQuery);

    if (hit) {
      await page.locator('[data-ignite-target="1"]').first().click();
      return hit.name;
    }

    const moved = await page.evaluate(() => {
      const sc = document.querySelector('[data-ignite-scroll="1"]');
      if (!sc) return false;
      const before = sc.scrollTop;
      sc.scrollTop = before + Math.max(320, sc.clientHeight * 0.8);
      return sc.scrollTop > before + 5;
    }).catch(() => false);
    if (!moved) break;
    await sleep(550);
  }
  return null;
}

async function findInputBox(page, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors.messageInputSelectors) {
      try {
        const loc = page.locator(sel).last();
        if (await loc.isVisible({ timeout: 220 })) {
          return { loc, sel };
        }
      } catch (_) {}
    }
    try {
      const found = await page.evaluate(() => {
        document.querySelectorAll('[data-ignite-input]').forEach((el) => el.removeAttribute('data-ignite-input'));
        const els = Array.from(document.querySelectorAll('[contenteditable="true"], textarea'));
        const visible = els
          .map((el) => ({ el, r: el.getBoundingClientRect() }))
          .filter(({ r }) => r.width >= 120 && r.height >= 20 && r.bottom > 200)
          .sort((a, b) => b.r.bottom - a.r.bottom);
        if (!visible.length) return false;
        visible[0].el.setAttribute('data-ignite-input', '1');
        return true;
      });
      if (found) {
        return { loc: page.locator('[data-ignite-input="1"]').first(), sel: '[data-ignite-input="1"]' };
      }
    } catch (_) {}
    await sleep(250);
  }
  return null;
}

async function returnToConversationList(page, onEvent = () => {}) {
  const isChatOpen = async () => Boolean(await findInputBox(page, 350));
  if (!(await isChatOpen())) return true;

  const clickedBack = await page.evaluate(() => {
    document.querySelectorAll('[data-ignite-back]').forEach((el) => el.removeAttribute('data-ignite-back'));
    const inputs = Array.from(document.querySelectorAll("div[contenteditable='true'], [contenteditable='true'][role='textbox'], textarea"))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 100 && r.height >= 16;
      });
    if (!inputs.length) return { ok: false };

    const inputEl = inputs[inputs.length - 1];
    let panel = inputEl.parentElement;
    while (panel && panel !== document.body) {
      const r = panel.getBoundingClientRect();
      if (r.width >= 240 && r.width <= 760 && r.height >= 320 && r.height <= 900) {
        const pr = panel.parentElement ? panel.parentElement.getBoundingClientRect() : null;
        if (!pr || pr.width > r.width + 80 || pr.height > r.height + 80) break;
      }
      panel = panel.parentElement;
    }
    if (!panel || panel === document.body) return { ok: false };

    const pr = panel.getBoundingClientRect();
    const headerIcons = Array.from(panel.querySelectorAll('svg, button, [role="button"]'))
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) =>
        r.width >= 8 && r.width <= 48 &&
        r.height >= 8 && r.height <= 48 &&
        r.top >= pr.top - 4 && r.top <= pr.top + 72 &&
        r.left >= pr.left - 4 && r.left <= pr.left + 120
      )
      .sort((a, b) => a.r.left - b.r.left);

    if (headerIcons.length) {
      const target = headerIcons[0].el.closest('button, [role="button"], span, div') || headerIcons[0].el;
      target.setAttribute('data-ignite-back', '1');
      return { ok: true };
    }
    return { ok: false };
  });

  if (clickedBack && clickedBack.ok) {
    try {
      await page.locator('[data-ignite-back="1"]').first().click({ timeout: 2000, force: true });
      await sleep(600);
    } catch (_) {}
  }

  if (!(await isChatOpen())) {
    await readConversations(page, 1);
    return true;
  }

  await page.keyboard.press('Escape').catch(() => {});
  await sleep(450);
  if (!(await isChatOpen())) {
    await readConversations(page, 1);
    return true;
  }

  onEvent('SYS', '刷新私信列表视图...');
  await openChatPanel(page, 5000);
  await sleep(400);
  await openChatPanel(page, 5000);
  await sleep(600);
  await readConversations(page, 1);
  return true;
}

// =========================================================
// PUBLIC API
// =========================================================

async function runLogin({ browser = 'edge', onEvent = () => {} } = {}) {
  // Always close any warm invisible session first so profile dir is 100% unlocked!
  await sleepWarmSession();

  const { context, page } = await launchContext({ browser, visible: true, onEvent });
  let closed = false;
  context.on('close', () => { closed = true; });

  await page.goto(selectors.baseUrl, { waitUntil: 'domcontentloaded' });
  await sleep(1200);

  if (await isLoggedIn(context)) {
    onEvent('OK', '已有有效登录态，无需重新扫码。');
    await sleep(1000);
    if (!closed) await context.close();
    return { loggedIn: true };
  }

  onEvent('SYS', '请在浏览器中扫码登录，完成后窗口将自动关闭。');
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline && !closed) {
    if (await isLoggedIn(context)) {
      onEvent('OK', '扫码登录成功，正在保存会话...');
      await sleep(2500);
      if (!closed) await context.close();
      onEvent('OK', '登录成功，会话已保存。');
      return { loggedIn: true };
    }
    await sleep(1500);
  }
  if (!closed) await context.close();
  onEvent('WARN', '登录未完成或窗口已关闭。');
  return { loggedIn: false };
}

async function verifySession({ browser = 'edge', onEvent = () => {} } = {}) {
  const session = await ensureWarmSession({ browser, onEvent });
  if (session.loggedIn) {
    onEvent('OK', '抖音登录态正常。');
    return { loggedIn: true };
  }
  return { loggedIn: false };
}

async function syncContacts({ browser = 'edge', pages = 4, onEvent = () => {} } = {}) {
  const session = await ensureWarmSession({ browser, onEvent });
  if (!session.page) return { loggedIn: Boolean(session.loggedIn), contacts: [] };

  await returnToConversationList(session.page, onEvent);
  const contacts = await readConversations(session.page, pages);
  const sparksCount = contacts.filter((c) => c.hasSpark).length;
  const dmCount = contacts.filter((c) => !c.isGroup).length;
  onEvent('OK', `同步完成：共 ${contacts.length} 条会话（私信 ${dmCount} 人，火花 ${sparksCount} 人）`);
  touchIdleTimer(onEvent);
  return { loggedIn: true, contacts };
}

async function sendBatch({
  targets = [],
  phrases = ['来续火花啦'],
  minDelay = 1.5,
  maxDelay = 3.0,
  dryRun = true,
  browser = 'edge',
  keepWarm = true,
  onEvent = () => {},
  onProgress = () => {},
  shouldAbort = () => false,
} = {}) {
  if (!targets.length) {
    onEvent('WARN', '没有待发送的目标好友。');
    return { sent: [] };
  }

  const session = await ensureWarmSession({ browser, onEvent });
  if (!session.page) return { loggedIn: Boolean(session.loggedIn), sent: [] };

  const { page } = session;
  const sent = [];

  try {
    await returnToConversationList(page, onEvent);
    await readConversations(page, 2);
    if (targets.length > 1) {
      onEvent('SYS', `正在补火 (${targets.length} 人 · 间隔 ${minDelay}s~${maxDelay}s)`);
    }

    for (let i = 0; i < targets.length; i++) {
      if (shouldAbort()) {
        onEvent('WARN', '收到停止信号，任务已安全中止。');
        break;
      }

      if (await checkCaptcha(page)) {
        onEvent('WARN', '检测到安全验证，已自动暂停任务！');
        break;
      }

      const nameQuery = targets[i];
      // For single quick Console reply, skip long delay; for multi-target burst, apply human jitter
      if (targets.length > 1 || minDelay >= 1) {
        const waitSec = randomDelaySec(minDelay, maxDelay);
        onProgress({ current: i, total: targets.length, pct: Math.round(((i + 0.25) / targets.length) * 100), label: `节流 ${waitSec.toFixed(1)}s · 目标 ${nameQuery}` });
        if (targets.length > 1) onEvent('RUN', `等待 ${waitSec.toFixed(1)}s -> ${nameQuery}`);
        await sleep(Math.round(waitSec * 1000));
        if (shouldAbort()) break;
      }

      const matchedName = await clickConversationByName(page, nameQuery, 6);
      if (!matchedName) {
        onEvent('WARN', `未找到联系人 "${nameQuery}"，已跳过。`);
        continue;
      }

      const foundInput = await findInputBox(page, 4500);
      if (!foundInput) {
        onEvent('WARN', `打开 ${matchedName} 后未找到输入框，已跳过。`);
        await returnToConversationList(page, onEvent);
        continue;
      }

      const msg = phrases.length ? phrases[Math.floor(Math.random() * phrases.length)] : '来续火花啦';

      await foundInput.loc.click();
      await page.keyboard.type(msg, { delay: 38 + Math.floor(Math.random() * 38) });
      await sleep(180);
      await page.keyboard.press('Enter');
      onEvent('OK', `已送达 ${matchedName} <- "${msg}"`);

      sent.push({ name: matchedName, msg });
      onProgress({ current: i + 1, total: targets.length, pct: Math.round(((i + 1) / targets.length) * 100), label: `已完成 ${matchedName} (${i + 1}/${targets.length})` });

      await sleep(380);
      await returnToConversationList(page, onEvent);

      if ((i + 1) % 10 === 0 && i + 1 < targets.length) {
        const rest = randomDelaySec(8, 14);
        onEvent('SYS', `批量保护：已完成 ${i + 1} 人，冷却 ${rest.toFixed(1)}s...`);
        await sleep(Math.round(rest * 1000));
      }
    }

    if (targets.length > 1) {
      onEvent('OK', `补火完成 (${sent.length}/${targets.length})`);
    }
    return { loggedIn: true, sent };
  } finally {
    if (keepWarm) touchIdleTimer(onEvent);
    else await sleepWarmSession(onEvent);
  }
}

module.exports = {
  detectBrowsers,
  hasSavedProfile,
  sleepWarmSession,
  runLogin,
  verifySession,
  syncContacts,
  sendBatch,
};

