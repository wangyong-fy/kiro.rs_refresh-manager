#!/usr/bin/env node

/**
 * 通过 Admin API 批量刷新 kiro-rs 账号的本地网页界面。
 *
 * 启动：
 *   node server.js --port 8787
 *
 * 然后打开：
 *   http://127.0.0.1:8787
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_SETTINGS = {
  baseUrl: '',
  adminKey: '',
  concurrency: 2,
  timeoutMs: 60000,
};

const appState = {
  logs: [],
  schedule: {
    enabled: false,
    intervalMs: 0,
    nextAt: null,
    settings: null,
    timer: null,
    running: false,
    runId: 0,
    cancelRequested: false,
    abortController: null,
  },
};

function addServerLog(message) {
  appState.logs.push({ ts: new Date().toISOString(), message });
  if (appState.logs.length > 500) {
    appState.logs.splice(0, appState.logs.length - 500);
  }
}

function parseArgs(argv) {
  const args = {
    listenHost: '127.0.0.1',
    listenPort: 8787,
    settings: path.join(__dirname, 'settings.json'),
  };

  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} 需要一个参数值`);
      return argv[i];
    };

    if (arg === '--host') args.listenHost = next();
    else if (arg === '--port') args.listenPort = positiveInt(next(), '--port');
    else if (arg === '--settings') args.settings = next();
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return args;
}

function positiveInt(value, name) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} 必须是正整数`);
  }
  return parsed;
}

function printHelp() {
  console.log(`用法：
  node server.js [选项]

选项：
  --host <地址>      界面监听地址，默认：127.0.0.1
  --port <端口>      界面监听端口，默认：8787
  --settings <路径>  本项目配置保存路径，默认：当前目录/settings.json
  --help             显示帮助信息
`);
}

function readSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) return { ...DEFAULT_SETTINGS };
  const raw = fs.readFileSync(settingsPath, 'utf8').trim();
  if (!raw) return { ...DEFAULT_SETTINGS };
  return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
}

function normalizeSettings(input) {
  return {
    baseUrl: String(input.baseUrl || '').trim().replace(/\/+$/, ''),
    adminKey: String(input.adminKey || '').trim(),
    concurrency: positiveInt(input.concurrency || DEFAULT_SETTINGS.concurrency, 'concurrency'),
    timeoutMs: positiveInt(input.timeoutMs || DEFAULT_SETTINGS.timeoutMs, 'timeoutMs'),
  };
}

function saveSettings(settingsPath, settings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

async function fetchJson(url, options, timeoutMs) {
  const externalSignal = options && options.signal;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!response.ok) {
      const message = typeof body === 'string' ? body : JSON.stringify(body);
      throw new Error(`HTTP ${response.status}: ${message}`);
    }
    return body;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

function adminHeaders(adminKey) {
  return { 'x-api-key': adminKey };
}

function normalizeBaseUrl(baseUrl) {
  const normalized = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(normalized)) {
    throw new Error('服务地址必须以 http:// 或 https:// 开头');
  }
  return normalized;
}

function writeEvent(res, event) {
  if (event.message) addServerLog(event.message);
  res.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function writeSummaryEvent(res, event) {
  const parts = [];
  if (typeof event.total === 'number') parts.push(`账号总数：${event.total}`);
  if (typeof event.available === 'number') parts.push(`可用账号：${event.available}`);
  if (typeof event.targetCount === 'number') parts.push(`待刷新账号数：${event.targetCount}`);
  if (parts.length) addServerLog(parts.join('，'));
  writeEvent(res, event);
}

function writeDoneEvent(res, event) {
  addServerLog(`完成。成功=${event.success}，跳过=${event.skipped}，失败=${event.failed}`);
  res.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function scheduleSnapshot() {
  return {
    enabled: appState.schedule.enabled,
    intervalMs: appState.schedule.intervalMs,
    nextAt: appState.schedule.nextAt,
    running: appState.schedule.running,
    cancelRequested: appState.schedule.cancelRequested,
  };
}

async function runLimited(items, concurrency, worker) {
  let cursor = 0;
  const results = [];

  async function loop() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        results[index] = { ok: false, error: error.message || String(error) };
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, loop);
  await Promise.all(workers);
  return results;
}

async function handleDefaults(res, settingsPath) {
  const settings = readSettings(settingsPath);
  sendJson(res, 200, {
    baseUrl: settings.baseUrl || '',
    adminKey: settings.adminKey || '',
    concurrency: settings.concurrency || DEFAULT_SETTINGS.concurrency,
    timeoutMs: settings.timeoutMs || DEFAULT_SETTINGS.timeoutMs,
    saved: fs.existsSync(settingsPath),
  });
}

async function handleSaveSettings(req, res, settingsPath) {
  const body = await readJsonBody(req);
  const settings = normalizeSettings(body);
  if (settings.baseUrl && !/^https?:\/\//i.test(settings.baseUrl)) {
    throw new Error('服务地址必须以 http:// 或 https:// 开头');
  }
  saveSettings(settingsPath, settings);
  addServerLog('配置信息已保存。');
  sendJson(res, 200, { success: true, settings });
}

async function handleCredentials(req, res) {
  const body = await readJsonBody(req);
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  const adminKey = String(body.adminKey || '').trim();
  if (!adminKey) throw new Error('必须填写 Admin API Key');

  const data = await fetchJson(
    `${baseUrl}/api/admin/credentials`,
    { headers: adminHeaders(adminKey) },
    positiveInt(body.timeoutMs || 60000, 'timeoutMs'),
  );
  sendJson(res, 200, data);
}

async function handleRun(req, res) {
  const body = await readJsonBody(req);
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  const adminKey = String(body.adminKey || '').trim();
  if (!adminKey) throw new Error('必须填写 Admin API Key');

  const concurrency = positiveInt(body.concurrency || 2, 'concurrency');
  const timeoutMs = positiveInt(body.timeoutMs || 60000, 'timeoutMs');
  const includeDisabled = Boolean(body.includeDisabled);
  const selectedIds = Array.isArray(body.selectedIds)
    ? new Set(body.selectedIds.map((id) => Number(id)))
    : null;

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });

  const headers = adminHeaders(adminKey);
  writeEvent(res, { type: 'log', level: 'info', message: `正在从 ${baseUrl} 读取账号列表` });

  const status = await fetchJson(`${baseUrl}/api/admin/credentials`, { headers }, timeoutMs);
  let targets = status.credentials || [];
  if (!includeDisabled) targets = targets.filter((item) => !item.disabled);
  if (selectedIds) targets = targets.filter((item) => selectedIds.has(Number(item.id)));

  writeSummaryEvent(res, {
    type: 'summary',
    total: status.total || 0,
    available: status.available || 0,
    targetCount: targets.length,
  });

  if (targets.length === 0) {
    writeDoneEvent(res, { type: 'done', success: 0, skipped: 0, failed: 0 });
    res.end();
    return;
  }

  let success = 0;
  let skipped = 0;
  let failed = 0;

  await runLimited(targets, concurrency, async (item) => {
    const label = accountLabel(item);
    if (item.apiKeyHash || item.authMethod === 'api_key') {
      skipped += 1;
      writeEvent(res, { type: 'account', id: item.id, status: 'skipped', message: `${label} 是 API Key 账号，无需刷新` });
      return { ok: true, skipped: true };
    }

    writeEvent(res, { type: 'account', id: item.id, status: 'running', message: `正在刷新 ${label}` });
    try {
      await fetchJson(
        `${baseUrl}/api/admin/credentials/${item.id}/refresh`,
        { method: 'POST', headers },
        timeoutMs,
      );
      success += 1;
      writeEvent(res, { type: 'account', id: item.id, status: 'ok', message: `刷新成功 ${label}` });
      return { ok: true };
    } catch (error) {
      failed += 1;
      writeEvent(res, {
        type: 'account',
        id: item.id,
        status: 'failed',
        message: `刷新失败 ${label}：${error.message || error}`,
      });
      return { ok: false, error: error.message || String(error) };
    }
  });

  writeDoneEvent(res, { type: 'done', success, skipped, failed });
  res.end();
}

function toAddCredentialPayload(credential) {
  return {
    refreshToken: credential.refreshToken,
    authMethod: credential.authMethod || 'social',
    clientId: credential.clientId,
    clientSecret: credential.clientSecret,
    priority: credential.priority || 0,
    region: credential.region,
    authRegion: credential.authRegion,
    apiRegion: credential.apiRegion,
    machineId: credential.machineId,
    email: credential.email,
    proxyUrl: credential.proxyUrl,
    proxyUsername: credential.proxyUsername,
    proxyPassword: credential.proxyPassword,
    kiroApiKey: credential.kiroApiKey,
    endpoint: credential.endpoint,
  };
}

async function handleImportCredentials(req, res) {
  const body = await readJsonBody(req);
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  const adminKey = String(body.adminKey || '').trim();
  if (!adminKey) throw new Error('必须填写 Admin API Key');

  const timeoutMs = positiveInt(body.timeoutMs || 60000, 'timeoutMs');
  const credentials = Array.isArray(body.credentials) ? body.credentials : [body.credentials];
  if (!credentials.length || credentials.some((item) => !item || typeof item !== 'object')) {
    throw new Error('导入 JSON 必须是账号对象或账号数组');
  }

  const headers = { ...adminHeaders(adminKey), 'content-type': 'application/json' };
  const results = [];
  addServerLog(`开始导入账号，共 ${credentials.length} 个。`);

  for (let i = 0; i < credentials.length; i += 1) {
    const credential = credentials[i];
    const label = credential.email ? `第 ${i + 1} 个账号 ${credential.email}` : `第 ${i + 1} 个账号`;
    try {
      const result = await fetchJson(
        `${baseUrl}/api/admin/credentials`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(toAddCredentialPayload(credential)),
        },
        timeoutMs,
      );
      results.push({ index: i, ok: true, result });
      addServerLog(`导入成功：${label}`);
    } catch (error) {
      results.push({ index: i, ok: false, error: error.message || String(error) });
      addServerLog(`导入失败：${label}：${error.message || error}`);
    }
  }

  const success = results.filter((item) => item.ok).length;
  const failed = results.length - success;
  addServerLog(`导入完成。成功=${success}，失败=${failed}`);
  sendJson(res, failed > 0 ? 207 : 200, { success, failed, results });
}

async function refreshAccountsToLog(settings, runId) {
  if (appState.schedule.running) {
    addServerLog('轮询任务仍在执行，本次自动刷新已跳过。');
    return;
  }

  appState.schedule.running = true;
  appState.schedule.cancelRequested = false;
  appState.schedule.abortController = new AbortController();
  const signal = appState.schedule.abortController.signal;
  try {
    const baseUrl = normalizeBaseUrl(settings.baseUrl);
    const adminKey = String(settings.adminKey || '').trim();
    if (!adminKey) throw new Error('必须填写 Admin API Key');

    const concurrency = positiveInt(settings.concurrency || 2, 'concurrency');
    const timeoutMs = positiveInt(settings.timeoutMs || 60000, 'timeoutMs');
    const headers = adminHeaders(adminKey);

    addServerLog(`轮询刷新开始：正在从 ${baseUrl} 读取未禁用账号`);
    const status = await fetchJson(`${baseUrl}/api/admin/credentials`, { headers, signal }, timeoutMs);
    if (runId !== appState.schedule.runId || appState.schedule.cancelRequested) {
      addServerLog('轮询刷新已取消：账号列表读取完成后停止。');
      return;
    }
    const targets = (status.credentials || []).filter((item) => !item.disabled);
    addServerLog(`轮询刷新待刷新账号数：${targets.length}`);

    let success = 0;
    let skipped = 0;
    let failed = 0;
    let canceled = 0;

    await runLimited(targets, concurrency, async (item) => {
      if (runId !== appState.schedule.runId || appState.schedule.cancelRequested) {
        canceled += 1;
        return { ok: false, canceled: true };
      }

      const label = accountLabel(item);
      if (item.apiKeyHash || item.authMethod === 'api_key') {
        skipped += 1;
        addServerLog(`${label} 是 API Key 账号，无需刷新`);
        return { ok: true, skipped: true };
      }

      try {
        await fetchJson(
          `${baseUrl}/api/admin/credentials/${item.id}/refresh`,
          { method: 'POST', headers, signal },
          timeoutMs,
        );
        if (runId !== appState.schedule.runId || appState.schedule.cancelRequested) {
          canceled += 1;
          addServerLog(`轮询刷新已取消：${label} 已完成但不再继续后续账号。`);
          return { ok: false, canceled: true };
        }
        success += 1;
        addServerLog(`刷新成功 ${label}`);
        return { ok: true };
      } catch (error) {
        if (runId !== appState.schedule.runId || appState.schedule.cancelRequested || signal.aborted) {
          canceled += 1;
          addServerLog(`轮询刷新已取消：${label}`);
          return { ok: false, canceled: true };
        }
        failed += 1;
        addServerLog(`刷新失败 ${label}：${error.message || error}`);
        return { ok: false, error: error.message || String(error) };
      }
    });

    if (runId !== appState.schedule.runId || appState.schedule.cancelRequested) {
      addServerLog(`轮询刷新已取消。成功=${success}，跳过=${skipped}，失败=${failed}，取消=${canceled}`);
    } else {
      addServerLog(`轮询刷新完成。成功=${success}，跳过=${skipped}，失败=${failed}`);
    }
  } catch (error) {
    if (runId !== appState.schedule.runId || appState.schedule.cancelRequested || signal.aborted) {
      addServerLog(`轮询刷新已取消：${error.message || error}`);
    } else {
      addServerLog(`轮询刷新执行失败：${error.message || error}`);
    }
  } finally {
    if (runId === appState.schedule.runId) {
      appState.schedule.running = false;
      appState.schedule.cancelRequested = false;
      appState.schedule.abortController = null;
    }
  }
}

function cancelRunningScheduleRun(reason) {
  if (appState.schedule.running || appState.schedule.abortController) {
    appState.schedule.cancelRequested = true;
    appState.schedule.runId += 1;
    if (appState.schedule.abortController) {
      appState.schedule.abortController.abort();
    }
    appState.schedule.running = false;
    appState.schedule.abortController = null;
    addServerLog(reason);
  }
}

function stopServerSchedule(reason = '轮询任务已停止。') {
  if (appState.schedule.timer) clearTimeout(appState.schedule.timer);
  cancelRunningScheduleRun('正在执行的轮询刷新已取消。');
  appState.schedule.enabled = false;
  appState.schedule.nextAt = null;
  appState.schedule.timer = null;
  addServerLog(reason);
}

function planServerSchedule(delayMs) {
  if (appState.schedule.timer) clearTimeout(appState.schedule.timer);
  appState.schedule.nextAt = new Date(Date.now() + delayMs).toISOString();
  appState.schedule.timer = setTimeout(async () => {
    const runId = appState.schedule.runId;
    await refreshAccountsToLog(appState.schedule.settings, runId);
    if (appState.schedule.enabled && runId === appState.schedule.runId) {
      planServerSchedule(appState.schedule.intervalMs);
    }
  }, delayMs);
}

async function handleSchedule(req, res) {
  const body = await readJsonBody(req);
  const action = String(body.action || '');

  if (action === 'start') {
    const intervalMs = positiveInt(body.intervalMs, 'intervalMs');
    if (intervalMs < 60000) throw new Error('轮询间隔至少 1 分钟');
    if (appState.schedule.enabled || appState.schedule.timer || appState.schedule.running) {
      stopServerSchedule('旧轮询任务已取消，将按新设置重新启动。');
    }
    appState.schedule.runId += 1;
    appState.schedule.cancelRequested = false;
    appState.schedule.enabled = true;
    appState.schedule.intervalMs = intervalMs;
    appState.schedule.settings = {
      baseUrl: body.baseUrl,
      adminKey: body.adminKey,
      concurrency: body.concurrency,
      timeoutMs: body.timeoutMs,
    };
    planServerSchedule(intervalMs);
    addServerLog(`轮询任务已启动，间隔：${Math.round(intervalMs / 60000)} 分钟。`);
    sendJson(res, 200, { schedule: scheduleSnapshot() });
  } else if (action === 'stop') {
    stopServerSchedule('轮询任务已手动停止。');
    sendJson(res, 200, { schedule: scheduleSnapshot() });
  } else if (action === 'run-now') {
    if (appState.schedule.running) {
      cancelRunningScheduleRun('当前轮询刷新已取消，将立即重新执行。');
    }
    const runId = appState.schedule.runId + 1;
    appState.schedule.runId = runId;
    const settings = {
      baseUrl: body.baseUrl,
      adminKey: body.adminKey,
      concurrency: body.concurrency,
      timeoutMs: body.timeoutMs,
    };
    refreshAccountsToLog(settings, runId);
    sendJson(res, 200, { schedule: scheduleSnapshot() });
  } else {
    throw new Error('未知轮询任务操作');
  }
}

async function handleUiState(res) {
  sendJson(res, 200, {
    schedule: scheduleSnapshot(),
    logs: appState.logs,
  });
}

async function handleClearLogs(res) {
  appState.logs = [];
  sendJson(res, 200, { success: true });
}

function accountLabel(item) {
  const email = item.email ? ` ${item.email}` : '';
  const auth = item.authMethod ? ` ${item.authMethod}` : '';
  const key = item.refreshTokenHash
    ? ` refresh:${item.refreshTokenHash.slice(0, 10)}`
    : item.apiKeyHash
      ? ` apiKey:${item.apiKeyHash.slice(0, 10)}`
      : '';
  return `#${item.id}${email}${auth}${key}`;
}

function requestId() {
  return crypto.randomBytes(4).toString('hex');
}

function createServer(settingsPath) {
  return http.createServer(async (req, res) => {
    const id = requestId();
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        sendHtml(res, buildHtml());
      } else if (req.method === 'GET' && url.pathname === '/api/defaults') {
        await handleDefaults(res, settingsPath);
      } else if (req.method === 'POST' && url.pathname === '/api/settings') {
        await handleSaveSettings(req, res, settingsPath);
      } else if (req.method === 'POST' && url.pathname === '/api/credentials') {
        await handleCredentials(req, res);
      } else if (req.method === 'POST' && url.pathname === '/api/run') {
        await handleRun(req, res);
      } else if (req.method === 'POST' && url.pathname === '/api/import') {
        await handleImportCredentials(req, res);
      } else if (req.method === 'GET' && url.pathname === '/api/ui-state') {
        await handleUiState(res);
      } else if (req.method === 'POST' && url.pathname === '/api/schedule') {
        await handleSchedule(req, res);
      } else if (req.method === 'POST' && url.pathname === '/api/logs/clear') {
        await handleClearLogs(res);
      } else {
        sendJson(res, 404, { error: 'not_found', requestId: id });
      }
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 400, { error: error.message || String(error), requestId: id });
      } else {
        writeEvent(res, { type: 'error', message: error.message || String(error), requestId: id });
        res.end();
      }
    }
  });
}

function buildHtml() {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`首页文件不存在：${indexPath}`);
  }
  return fs.readFileSync(indexPath, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv);
  const server = createServer(args.settings);
  server.listen(args.listenPort, args.listenHost, () => {
    console.log(`Kiro 账号刷新界面：http://${args.listenHost}:${args.listenPort}`);
    console.log(`配置保存路径：${args.settings}`);
  });
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
