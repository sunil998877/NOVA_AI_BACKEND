import { spawn, spawnSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { env } from "../../config/env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, "../../..");

let child = null;
let shuttingDown = false;
let restartTimer = null;
let watchdog = null;
let ensurePromise = null;

function isTestRun() {
    return process.env.NODE_ENV === "test" || typeof process.env.NODE_TEST_CONTEXT !== "undefined";
}

function serviceBase() {
    return String(env.sellbird?.url || process.env.SELLBIRD_SERVICE_URL || "http://127.0.0.1:8093").replace(/\/$/, "");
}

function isEnabled() {
    if (isTestRun() && String(process.env.SELLBIRD_FORCE_IN_TESTS || "").toLowerCase() !== "true") {
        return false;
    }
    return String(process.env.SELLBIRD_ENABLED || "").toLowerCase() === "true";
}

function isManaged() {
    return isEnabled() && String(process.env.SELLBIRD_MANAGED || "true").toLowerCase() !== "false";
}

async function isHealthy() {
    try {
        const response = await fetch(`${serviceBase()}/health`, { signal: AbortSignal.timeout(1500) });
        return response.ok;
    } catch {
        return false;
    }
}

let resolvedPython = null;
function getPythonBin() {
    if (resolvedPython) return resolvedPython;
    const candidates = process.env.PYTHON_BIN
        ? [process.env.PYTHON_BIN]
        : (process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]);
    for (const bin of candidates) {
        try {
            const res = spawnSync(bin, ["--version"], { stdio: "ignore", windowsHide: true });
            if (res && res.status === 0) {
                resolvedPython = bin;
                return bin;
            }
        } catch {}
    }
    resolvedPython = process.platform === "win32" ? "python" : "python3";
    return resolvedPython;
}

function startChild() {
    if (child || shuttingDown || !isManaged()) return;
    const port = new URL(serviceBase()).port || "8093";
    const args = ["-m", "uvicorn", "sellbird_service.app:app", "--host", "127.0.0.1", "--port", port];
    child = spawn(getPythonBin(), args, { cwd: backendRoot, stdio: "inherit", windowsHide: true });
    child.on("error", (error) => {
        console.error("Sellbird service failed to start:", error.message);
        child = null;
    });
    child.on("exit", (code, signal) => {
        child = null;
        if (shuttingDown) return;
        console.error(`Sellbird service exited (${signal || code}). Restarting...`);
        scheduleRestart(2500);
    });
    console.log(`Starting Sellbird service at ${serviceBase()}`);
}

function scheduleRestart(delayMs) {
    if (shuttingDown || restartTimer || !isManaged()) return;
    restartTimer = setTimeout(() => {
        restartTimer = null;
        ensureSellbirdService();
    }, delayMs);
    restartTimer.unref?.();
}

async function waitUntilHealthy(timeoutMs = 20000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (await isHealthy()) return true;
        await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return isHealthy();
}

async function ensureOnce() {
    if (!isEnabled()) return false;
    if (!isManaged()) return isHealthy();
    if (!watchdog && !shuttingDown) {
        watchdog = setInterval(() => {
            ensureSellbirdService();
        }, 25000);
        watchdog.unref?.();
    }
    if (await isHealthy()) return true;
    startChild();
    return waitUntilHealthy(20000);
}

export async function ensureSellbirdService() {
    if (!isEnabled()) return false;
    if (!ensurePromise) {
        ensurePromise = ensureOnce().finally(() => {
            ensurePromise = null;
        });
    }
    return ensurePromise;
}

export function stopSellbirdService() {
    shuttingDown = true;
    if (restartTimer) clearTimeout(restartTimer);
    if (watchdog) clearInterval(watchdog);
    if (child && !child.killed) {
        child.kill();
    }
}

process.on("exit", () => {
    if (child && !child.killed) {
        try {
            child.kill();
        } catch {}
    }
});
