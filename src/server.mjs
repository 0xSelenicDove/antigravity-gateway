import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, relative } from "node:path";

const PORT = Number.parseInt(process.env.PORT ?? "8787", 10);
const HOST = process.env.HOST ?? "127.0.0.1";
const API_TOKEN = process.env.API_TOKEN ?? "";
const ANTIGRAVITY_BIN = process.env.ANTIGRAVITY_BIN ?? "/Users/hutao/.local/bin/agy";
const ANTIGRAVITY_ARGS = splitArgs(process.env.ANTIGRAVITY_ARGS ?? "");
const USE_PTY = process.env.USE_PTY ?? "auto";
const WORKSPACES_DIR = resolve(process.env.WORKSPACES_DIR ?? "./workspaces");
const SESSION_IDLE_TIMEOUT_MS = Number.parseInt(
  process.env.SESSION_IDLE_TIMEOUT_MS ?? "3600000",
  10,
);
const PRINT_TIMEOUT_MS = Number.parseInt(process.env.PRINT_TIMEOUT_MS ?? "300000", 10);

let nodePtyModulePromise = null;

if (!API_TOKEN) {
  console.error("API_TOKEN is required");
  process.exit(1);
}

await mkdir(WORKSPACES_DIR, { recursive: true });

const sessions = new Map();

function splitArgs(raw) {
  return raw
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload, null, 2));
}

function readJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        rejectPromise(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body) {
        resolvePromise({});
        return;
      }

      try {
        resolvePromise(JSON.parse(body));
      } catch {
        rejectPromise(new Error("Invalid JSON body"));
      }
    });
    req.on("error", rejectPromise);
  });
}

function requireAuth(req, res) {
  const authHeader = req.headers.authorization ?? "";
  const expected = `Bearer ${API_TOKEN}`;
  if (authHeader !== expected) {
    sendJson(res, 401, { error: "Unauthorized" });
    return false;
  }
  return true;
}

function sanitizeWorkspace(name) {
  if (typeof name !== "string" || name.trim() === "") {
    return null;
  }

  const cleaned = name.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!cleaned) {
    return null;
  }

  return cleaned;
}

function resolveWorkspacePath(workspaceName) {
  const safeName = sanitizeWorkspace(workspaceName);
  if (!safeName) {
    throw new Error("A safe workspace name is required");
  }

  const fullPath = resolve(WORKSPACES_DIR, safeName);
  const rel = relative(WORKSPACES_DIR, fullPath);
  if (rel.startsWith("..") || rel === "") {
    throw new Error("Workspace must stay within WORKSPACES_DIR");
  }

  return fullPath;
}

function nowIso() {
  return new Date().toISOString();
}

function clampTimeoutMs(value) {
  if (value == null) {
    return PRINT_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("timeoutMs must be a positive integer");
  }

  return Math.min(parsed, 3600000);
}

function shouldUsePty() {
  if (USE_PTY === "true") {
    return true;
  }
  if (USE_PTY === "false") {
    return false;
  }
  return process.platform === "darwin";
}

async function loadNodePty() {
  if (!nodePtyModulePromise) {
    nodePtyModulePromise = import("node-pty");
  }
  return nodePtyModulePromise;
}

function createPipeAdapter(child) {
  return {
    pid: child.pid,
    write(data) {
      child.stdin.write(data);
    },
    kill() {
      child.kill("SIGTERM");
    },
    onStdout(handler) {
      child.stdout.on("data", (chunk) => {
        handler(chunk.toString("utf8"));
      });
    },
    onStderr(handler) {
      child.stderr.on("data", (chunk) => {
        handler(chunk.toString("utf8"));
      });
    },
    onError(handler) {
      child.on("error", handler);
    },
    onExit(handler) {
      child.on("exit", (exitCode, signal) => {
        handler({ exitCode, signal });
      });
    },
  };
}

function createPtyAdapter(ptyProcess) {
  return {
    pid: ptyProcess.pid,
    write(data) {
      ptyProcess.write(data);
    },
    kill() {
      ptyProcess.kill();
    },
    onStdout(handler) {
      ptyProcess.onData(handler);
    },
    onStderr() {},
    onError() {},
    onExit(handler) {
      ptyProcess.onExit((event) => {
        handler({ exitCode: event.exitCode, signal: event.signal });
      });
    },
  };
}

async function spawnAntigravity(workspacePath) {
  if (shouldUsePty()) {
    try {
      const nodePty = await loadNodePty();
      const ptyProcess = nodePty.spawn(ANTIGRAVITY_BIN, ANTIGRAVITY_ARGS, {
        name: process.env.TERM ?? "xterm-256color",
        cols: 120,
        rows: 40,
        cwd: workspacePath,
        env: {
          ...process.env,
          TERM: process.env.TERM ?? "xterm-256color",
        },
      });
      return {
        adapter: createPtyAdapter(ptyProcess),
        usedPty: true,
        ptyWarning: null,
      };
    } catch (error) {
      const child = spawn(ANTIGRAVITY_BIN, ANTIGRAVITY_ARGS, {
        cwd: workspacePath,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      return {
        adapter: createPipeAdapter(child),
        usedPty: false,
        ptyWarning: `PTY unavailable, fell back to pipes: ${error.message}`,
      };
    }
  }

  const child = spawn(ANTIGRAVITY_BIN, ANTIGRAVITY_ARGS, {
    cwd: workspacePath,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return {
    adapter: createPipeAdapter(child),
    usedPty: false,
    ptyWarning: null,
  };
}

function toPublicSession(session) {
  return {
    id: session.id,
    friendId: session.friendId,
    workspaceName: session.workspaceName,
    workspacePath: session.workspacePath,
    status: session.status,
    pid: session.process.pid,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    exitCode: session.exitCode,
    signal: session.signal,
    command: [ANTIGRAVITY_BIN, ...ANTIGRAVITY_ARGS],
    usePty: session.usedPty,
    ptyWarning: session.ptyWarning,
  };
}

function sessionEvent(session, event) {
  session.updatedAt = nowIso();
  session.lastActivityAt = Date.now();
  session.events.push(event);
  if (session.events.length > 500) {
    session.events.shift();
  }

  for (const client of session.clients) {
    client.write(`event: ${event.type}\n`);
    client.write(`data: ${JSON.stringify(event)}\n\n`);
  }
}

function closeSession(session, exitCode, signal) {
  if (session.status !== "running") {
    return;
  }

  session.status = "exited";
  session.exitCode = exitCode;
  session.signal = signal;
  clearTimeout(session.idleTimer);
  sessionEvent(session, {
    type: "exit",
    timestamp: nowIso(),
    exitCode,
    signal,
  });
}

function refreshIdleTimer(session) {
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    if (session.status === "running") {
      sessionEvent(session, {
        type: "system",
        timestamp: nowIso(),
        stream: "system",
        text: "Session timed out due to inactivity",
      });
      session.process.kill();
    }
  }, SESSION_IDLE_TIMEOUT_MS);
}

async function createSession({ friendId, workspace }) {
  const workspacePath = resolveWorkspacePath(workspace);
  await mkdir(workspacePath, { recursive: true });

  const id = randomUUID();
  const spawnResult = await spawnAntigravity(workspacePath);
  const processHandle = spawnResult.adapter;

  const session = {
    id,
    friendId: typeof friendId === "string" && friendId.trim() ? friendId.trim() : "unknown",
    workspaceName: workspace,
    workspacePath,
    process: processHandle,
    usedPty: spawnResult.usedPty,
    ptyWarning: spawnResult.ptyWarning,
    status: "running",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    lastActivityAt: Date.now(),
    exitCode: null,
    signal: null,
    events: [],
    clients: new Set(),
    idleTimer: null,
  };

  processHandle.onStdout((text) => {
    sessionEvent(session, {
      type: "stdout",
      timestamp: nowIso(),
      stream: "stdout",
      text,
    });
    refreshIdleTimer(session);
  });

  processHandle.onStderr((text) => {
    sessionEvent(session, {
      type: "stderr",
      timestamp: nowIso(),
      stream: "stderr",
      text,
    });
    refreshIdleTimer(session);
  });

  processHandle.onError((error) => {
    sessionEvent(session, {
      type: "error",
      timestamp: nowIso(),
      message: error.message,
    });
  });

  processHandle.onExit(({ exitCode, signal }) => {
    closeSession(session, exitCode, signal);
  });

  sessions.set(id, session);
  sessionEvent(session, {
    type: "session_started",
    timestamp: nowIso(),
    friendId: session.friendId,
    workspacePath,
  });
  if (session.ptyWarning) {
    sessionEvent(session, {
      type: "system",
      timestamp: nowIso(),
      stream: "system",
      text: session.ptyWarning,
    });
  }
  refreshIdleTimer(session);
  return session;
}

function notFound(res) {
  sendJson(res, 404, { error: "Not found" });
}

function getSessionOr404(res, id) {
  const session = sessions.get(id);
  if (!session) {
    sendJson(res, 404, { error: "Unknown session id" });
    return null;
  }
  return session;
}

async function runPrompt({ prompt, workspace, timeoutMs, friendId }) {
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw new Error("prompt must be a non-empty string");
  }

  const workspacePath = resolveWorkspacePath(workspace);
  await mkdir(workspacePath, { recursive: true });

  const runId = randomUUID();
  const startedAt = nowIso();
  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs);
  const args = [...ANTIGRAVITY_ARGS, "--print", prompt];
  const child = spawn(ANTIGRAVITY_BIN, args, {
    cwd: workspacePath,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return await new Promise((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, effectiveTimeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    });

    child.on("exit", (exitCode, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        id: runId,
        friendId: typeof friendId === "string" && friendId.trim() ? friendId.trim() : "unknown",
        workspaceName: workspace,
        workspacePath,
        startedAt,
        completedAt: nowIso(),
        timeoutMs: effectiveTimeoutMs,
        command: [ANTIGRAVITY_BIN, ...args],
        exitCode,
        signal,
        stdout,
        stderr,
      });
    });
  });
}

const server = createServer(async (req, res) => {
  if (!requireAuth(req, res)) {
    return;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const parts = url.pathname.split("/").filter(Boolean);

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, time: nowIso() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/prompt") {
      const body = await readJson(req);
      const result = await runPrompt(body);
      sendJson(res, 200, { result });
      return;
    }

    if (req.method === "GET" && parts.length === 1 && parts[0] === "sessions") {
      sendJson(res, 200, { sessions: [...sessions.values()].map(toPublicSession) });
      return;
    }

    if (req.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
      const body = await readJson(req);
      const session = await createSession(body);
      sendJson(res, 201, { session: toPublicSession(session) });
      return;
    }

    if (parts.length >= 2 && parts[0] === "sessions") {
      const session = getSessionOr404(res, parts[1]);
      if (!session) {
        return;
      }

      if (req.method === "GET" && parts.length === 2) {
        sendJson(res, 200, {
          session: toPublicSession(session),
          recentEvents: session.events,
        });
        return;
      }

      if (req.method === "GET" && parts.length === 3 && parts[2] === "events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ sessionId: session.id })}\n\n`);

        for (const event of session.events) {
          res.write(`event: ${event.type}\n`);
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }

        session.clients.add(res);
        refreshIdleTimer(session);

        req.on("close", () => {
          session.clients.delete(res);
        });
        return;
      }

      if (req.method === "POST" && parts.length === 3 && parts[2] === "input") {
        if (session.status !== "running") {
          sendJson(res, 409, { error: "Session is not running" });
          return;
        }

        const body = await readJson(req);
        if (typeof body.input !== "string" || body.input.length === 0) {
          sendJson(res, 400, { error: "input must be a non-empty string" });
          return;
        }

        session.process.write(body.input.endsWith("\n") ? body.input : `${body.input}\n`);
        sessionEvent(session, {
          type: "stdin",
          timestamp: nowIso(),
          stream: "stdin",
          text: body.input,
        });
        refreshIdleTimer(session);
        sendJson(res, 202, { ok: true });
        return;
      }

      if (req.method === "POST" && parts.length === 3 && parts[2] === "terminate") {
        if (session.status === "running") {
          session.process.kill();
        }
        sendJson(res, 202, { ok: true, status: session.status });
        return;
      }
    }

    notFound(res);
  } catch (error) {
    sendJson(res, 400, { error: error.message });
  }
});

server.on("error", (error) => {
  console.error(
    JSON.stringify(
      {
        ok: false,
        message: "Failed to start gateway",
        error: error.message,
        host: HOST,
        port: PORT,
      },
      null,
      2,
    ),
  );
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify(
      {
        ok: true,
        host: HOST,
        port: PORT,
        workspacesDir: WORKSPACES_DIR,
        command: [ANTIGRAVITY_BIN, ...ANTIGRAVITY_ARGS],
        usePty: shouldUsePty(),
      },
      null,
      2,
    ),
  );
});
