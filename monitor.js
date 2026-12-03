const os = require('os');
const fs = require('fs');
const net = require('net');
const http = require('http');
const https = require('https');

const appStats = {
  name: 'bahari_receipt_printing',
  version: '0.1.0',
  totalPrints: 0,
  failedPrints: 0,
  lastPrintAt: null,
  lastPrintError: '',
};

let prevCpuSnapshot = takeCpuSnapshot();
let heartbeatTimer = null;
let heartbeatInFlight = false;
let missingConfigWarned = false;

function takeCpuSnapshot() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function getCpuLoadPercent() {
  const current = takeCpuSnapshot();
  const idleDiff = current.idle - prevCpuSnapshot.idle;
  const totalDiff = current.total - prevCpuSnapshot.total;
  prevCpuSnapshot = current;

  if (totalDiff <= 0) return 0;
  const usage = ((totalDiff - idleDiff) / totalDiff) * 100;
  return Math.round(Math.max(0, Math.min(100, usage)) * 10) / 10;
}

function readCpuTemperatureC() {
  const thermalPaths = [
    '/sys/class/thermal/thermal_zone0/temp',
    '/sys/class/thermal/thermal_zone1/temp',
  ];

  for (const filePath of thermalPaths) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      const val = Number(raw);
      if (Number.isFinite(val) && val > 0) {
        return Math.round((val > 1000 ? val / 1000 : val) * 10) / 10;
      }
    } catch {
      // Ignore if thermal sensor file is absent (e.g. non-Linux host)
    }
  }
  return null;
}

function getMemoryStats() {
  const totalBytes = os.totalmem();
  let availableBytes = os.freemem();

  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const matchTotal = meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m);
    const matchAvail = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (matchTotal && matchAvail) {
      const totalKb = Number(matchTotal[1]);
      const availKb = Number(matchAvail[1]);
      if (Number.isFinite(totalKb) && Number.isFinite(availKb) && totalKb > 0) {
        const usedKb = Math.max(0, totalKb - availKb);
        return {
          memoryTotalMb: Math.round(totalKb / 1024),
          memoryUsedMb: Math.round(usedKb / 1024),
          memoryPercentage: Math.round((usedKb / totalKb) * 100),
        };
      }
    }
  } catch {
    // Fallback to os.totalmem / os.freemem
  }

  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    memoryTotalMb: Math.round(totalBytes / (1024 * 1024)),
    memoryUsedMb: Math.round(usedBytes / (1024 * 1024)),
    memoryPercentage: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
  };
}

function getDiskStats() {
  if (typeof fs.statfsSync !== 'function') {
    return { diskUsedGb: 0, diskTotalGb: 0, diskPercentage: 0 };
  }

  try {
    const stat = fs.statfsSync('/');
    const blockSize = stat.bsize || stat.frsize || 4096;
    const totalBytes = stat.blocks * blockSize;
    const freeBytes = stat.bavail * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const gb = 1024 * 1024 * 1024;
    return {
      diskUsedGb: Math.round((usedBytes / gb) * 10) / 10,
      diskTotalGb: Math.round((totalBytes / gb) * 10) / 10,
      diskPercentage: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
    };
  } catch {
    return { diskUsedGb: 0, diskTotalGb: 0, diskPercentage: 0 };
  }
}

function getMonitorConfig() {
  const rawUrl = typeof process.env.WEBSTRING_URL === 'string' ? process.env.WEBSTRING_URL.trim() : '';
  const webstringUrl = rawUrl.replace(/\/+$/, '');
  const agentKey = typeof process.env.WEBSTRING_AGENT_KEY === 'string' ? process.env.WEBSTRING_AGENT_KEY.trim() : '';
  const defaultNodeId = os.hostname().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64) || 'orangepi-printer';
  const nodeId = (process.env.NODE_ID || defaultNodeId).trim();
  const nodeName = (process.env.NODE_NAME || `Orange Pi (${os.hostname()})`).trim();
  const intervalMs = Math.max(5000, parseInt(process.env.HEARTBEAT_INTERVAL_MS || '20000', 10) || 20000);

  return { webstringUrl, agentKey, nodeId, nodeName, intervalMs };
}

function parseTcpTarget(devicePath) {
  if (devicePath.startsWith('tcp://')) {
    try {
      const parsed = new URL(devicePath);
      const port = parseInt(parsed.port || '9100', 10);
      if (parsed.hostname && Number.isFinite(port)) {
        return { host: parsed.hostname, port };
      }
    } catch {
      return null;
    }
  }

  const hostPortMatch = devicePath.match(/^([a-zA-Z0-9.-]+):(\d{1,5})$/);
  if (hostPortMatch) {
    return { host: hostPortMatch[1], port: parseInt(hostPortMatch[2], 10) };
  }
  return null;
}

function checkTcpPort(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (connected, error = '') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ connected, writable: connected, error });
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true, ''));
    socket.on('timeout', () => finish(false, `TCP timeout connecting to ${host}:${port}`));
    socket.on('error', (err) => finish(false, err.message));
    socket.connect(port, host);
  });
}

async function checkSinglePrinter(slot, label, devicePath) {
  const tcpTarget = parseTcpTarget(devicePath);
  if (tcpTarget) {
    const res = await checkTcpPort(tcpTarget.host, tcpTarget.port);
    return {
      slot,
      label,
      path: devicePath,
      connected: res.connected,
      writable: res.writable,
      error: res.error,
    };
  }

  try {
    await fs.promises.access(devicePath, fs.constants.F_OK | fs.constants.W_OK);
    return {
      slot,
      label,
      path: devicePath,
      connected: true,
      writable: true,
      error: '',
    };
  } catch (err) {
    return {
      slot,
      label,
      path: devicePath,
      connected: false,
      writable: false,
      error: err.code === 'ENOENT' ? 'Device path not found (printer off or unplugged)' : err.message,
    };
  }
}

/**
 * Checks connectivity and writability for all printer paths configured in .env.
 */
async function checkConfiguredPrinters() {
  const candidates = [
    { slot: 'first_printer', label: 'First Printer', path: (process.env.FIRST_PRINTER || '').trim() },
    { slot: 'second_printer', label: 'Second Printer', path: (process.env.SECOND_PRINTER || '').trim() },
    { slot: 'main_printer', label: 'Main Printer', path: (process.env.MAIN_PRINTER || '').trim() },
  ];

  const fallbackPath = (process.env.PRINTER_DEVICE_PATH || '').trim();
  if (fallbackPath && !candidates.some((c) => c.path === fallbackPath)) {
    candidates.push({ slot: 'default_printer', label: 'Default Printer', path: fallbackPath });
  }

  const configured = candidates.filter((c) => Boolean(c.path));
  return Promise.all(configured.map((c) => checkSinglePrinter(c.slot, c.label, c.path)));
}

function collectSystemMetrics() {
  const mem = getMemoryStats();
  const disk = getDiskStats();
  return {
    cpuLoad: getCpuLoadPercent(),
    cpuTempC: readCpuTemperatureC(),
    ...mem,
    ...disk,
    uptimeSeconds: Math.floor(os.uptime()),
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
  };
}

function postJson(endpointUrl, agentKey, payload, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(endpointUrl);
    } catch (err) {
      return resolve({ ok: false, error: `Invalid URL: ${err.message}` });
    }

    const body = JSON.stringify(payload);
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-Agent-Key': agentKey,
        },
      },
      (res) => {
        let respBody = '';
        res.on('data', (chunk) => {
          respBody += chunk;
        });
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            statusCode: res.statusCode,
            body: respBody.slice(0, 200),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
    });

    req.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });

    req.write(body);
    req.end();
  });
}

/**
 * Builds the local health snapshot exposed on GET /health and sent in heartbeats.
 */
async function getHealthSnapshot() {
  const cfg = getMonitorConfig();
  const [printers] = await Promise.all([checkConfiguredPrinters()]);
  const system = collectSystemMetrics();
  const anyPrinterDown = printers.some((p) => !p.connected);

  return {
    nodeId: cfg.nodeId,
    name: cfg.nodeName,
    status: anyPrinterDown ? 'degraded' : 'online',
    system,
    app: {
      ...appStats,
      uptimeSeconds: Math.floor(process.uptime()),
    },
    printers,
  };
}

async function sendHeartbeat() {
  if (heartbeatInFlight) return;

  const cfg = getMonitorConfig();
  if (!cfg.webstringUrl || !cfg.agentKey) {
    if (!missingConfigWarned) {
      missingConfigWarned = true;
      console.warn('[Monitor] WEBSTRING_URL or WEBSTRING_AGENT_KEY not set. Remote heartbeat disabled.');
    }
    return;
  }

  heartbeatInFlight = true;
  try {
    const snapshot = await getHealthSnapshot();
    const res = await postJson(`${cfg.webstringUrl}/api/agents/heartbeat`, cfg.agentKey, snapshot);
    if (!res.ok) {
      console.warn(`[Monitor] Heartbeat failed: ${res.error || `HTTP ${res.statusCode} ${res.body}`}`);
    }
  } catch (err) {
    console.warn(`[Monitor] Heartbeat error: ${err.message}`);
  } finally {
    heartbeatInFlight = false;
  }
}

/**
 * Records a successful receipt print in local counters.
 */
function recordPrintSuccess() {
  appStats.totalPrints += 1;
  appStats.lastPrintAt = new Date().toISOString();
  appStats.lastPrintError = '';
}

/**
 * Records a print failure and immediately reports an alert event to webstring.
 */
async function recordPrintFailure({ printer, devicePath, errorMessage }) {
  try {
    appStats.failedPrints += 1;
    appStats.lastPrintError = String(errorMessage || 'Unknown print error').slice(0, 300);

    const cfg = getMonitorConfig();
    if (!cfg.webstringUrl || !cfg.agentKey) return;

    const payload = {
      nodeId: cfg.nodeId,
      name: cfg.nodeName,
      type: 'PRINT_FAILED',
      severity: 'high',
      title: `Print Failed on ${cfg.nodeName} (${printer || 'default'})`,
      description: `Failed to print receipt to "${devicePath || 'unconfigured'}": ${appStats.lastPrintError}`,
      details: {
        printer: printer || 'default',
        devicePath: devicePath || '',
        error: appStats.lastPrintError,
      },
    };

    const res = await postJson(`${cfg.webstringUrl}/api/agents/event`, cfg.agentKey, payload);
    if (!res.ok) {
      console.warn(`[Monitor] Failed to report print error to webstring: ${res.error || `HTTP ${res.statusCode}`}`);
    }
  } catch (err) {
    console.warn(`[Monitor] Error reporting print failure: ${err.message}`);
  }
}

/**
 * Starts the periodic heartbeat loop to webstring.
 */
function startHeartbeatMonitor(version = '0.1.0') {
  appStats.version = version;
  const cfg = getMonitorConfig();

  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  if (!cfg.webstringUrl || !cfg.agentKey) {
    if (!missingConfigWarned) {
      missingConfigWarned = true;
      console.log('[Monitor] WEBSTRING_URL or WEBSTRING_AGENT_KEY not set. Remote heartbeat disabled.');
    }
    return;
  }

  // Send an initial heartbeat shortly after startup, then repeat on interval
  const initialTimer = setTimeout(() => {
    sendHeartbeat();
  }, 1500);
  if (typeof initialTimer.unref === 'function') initialTimer.unref();

  heartbeatTimer = setInterval(sendHeartbeat, cfg.intervalMs);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  console.log(`[Monitor] Heartbeat enabled -> ${cfg.webstringUrl} every ${cfg.intervalMs}ms (nodeId: ${cfg.nodeId})`);
}

module.exports = {
  getHealthSnapshot,
  recordPrintSuccess,
  recordPrintFailure,
  startHeartbeatMonitor,
};
