const os = require('os');
const { createWebstringAgent, checkPrinters } = require('webstring-agent-sdk');

const appStats = {
  name: 'bahari_receipt_printing',
  version: '0.1.0',
  totalPrints: 0,
  failedPrints: 0,
  lastPrintAt: null,
  lastPrintError: '',
};

function getConfiguredPrinterList() {
  const candidates = [
    { slot: 'first_printer', label: 'First Printer', path: (process.env.FIRST_PRINTER || '').trim() },
    { slot: 'second_printer', label: 'Second Printer', path: (process.env.SECOND_PRINTER || '').trim() },
    { slot: 'main_printer', label: 'Main Printer', path: (process.env.MAIN_PRINTER || '').trim() },
  ];

  const fallbackPath = (process.env.PRINTER_DEVICE_PATH || '').trim();
  if (fallbackPath && !candidates.some((c) => c.path === fallbackPath)) {
    candidates.push({
      slot: 'default_printer',
      label: 'Default Printer',
      path: fallbackPath,
    });
  }

  return candidates;
}

const agent = createWebstringAgent({
  appName: 'bahari_receipt_printing',
  appVersion: appStats.version,
  nodeId:
    process.env.WEBSTRING_NODE_ID ||
    process.env.NODE_ID ||
    os.hostname().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64) ||
    'orangepi-printer',
  nodeName:
    process.env.WEBSTRING_NODE_NAME ||
    process.env.NODE_NAME ||
    `Orange Pi (${os.hostname()})`,
  initialHealthStatus: 'online',
  initialDelayMs: 1500,
  requestTimeoutMs: 5000,
  getAppStatus: () => ({
    ...appStats,
    healthStatus: 'online',
  }),
  getPrinters: () => checkPrinters(getConfiguredPrinterList()),
});

/**
 * Builds the local health snapshot exposed on GET /health and sent in heartbeats.
 */
async function getHealthSnapshot() {
  return agent.getSnapshot();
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

    if (!agent.isEnabled()) return;

    const nodeName =
      process.env.WEBSTRING_NODE_NAME ||
      process.env.NODE_NAME ||
      `Orange Pi (${os.hostname()})`;

    await agent.reportEvent({
      type: 'PRINT_FAILED',
      severity: 'high',
      title: `Print Failed on ${nodeName} (${printer || 'default'})`,
      description: `Failed to print receipt to "${devicePath || 'unconfigured'}": ${appStats.lastPrintError}`,
      details: {
        printer: printer || 'default',
        devicePath: devicePath || '',
        error: appStats.lastPrintError,
      },
    });
  } catch (err) {
    console.warn(`[Monitor] Error reporting print failure: ${err.message}`);
  }
}

/**
 * Starts the periodic heartbeat loop to webstring.
 */
function startHeartbeatMonitor(version = '0.1.0') {
  appStats.version = version;
  agent.start();
}

module.exports = {
  getHealthSnapshot,
  recordPrintSuccess,
  recordPrintFailure,
  startHeartbeatMonitor,
};
