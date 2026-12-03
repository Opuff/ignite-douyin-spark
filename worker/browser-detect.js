const fs = require('fs');
const path = require('path');

function detectBrowsers() {
  const candidates = [
    {
      id: 'edge',
      name: 'Microsoft Edge',
      channel: 'msedge',
      paths: [
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ],
    },
    {
      id: 'chrome',
      name: 'Google Chrome',
      channel: 'chrome',
      paths: [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ],
    },
  ];

  const found = [];
  for (const c of candidates) {
    const exe = c.paths.find((p) => p && fs.existsSync(p));
    if (exe) {
      found.push({ id: c.id, name: c.name, channel: c.channel, executablePath: exe });
    }
  }
  return found;
}

function resolveBrowser(preferred = 'edge') {
  const available = detectBrowsers();
  if (!available.length) {
    throw new Error('未检测到 Microsoft Edge 或 Google Chrome，请先安装其中任意一款浏览器。');
  }
  const norm = String(preferred || 'edge').toLowerCase();
  const exact = available.find((b) => b.id === norm || b.channel === norm);
  return exact || available[0];
}

if (require.main === module) {
  console.log(JSON.stringify(detectBrowsers(), null, 2));
}

module.exports = { detectBrowsers, resolveBrowser };

