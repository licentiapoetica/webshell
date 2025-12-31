import express from "express";
import http from "http";
import { WebSocketServer } from "ws";
import Docker from "dockerode";
import path from "path";
import { fileURLToPath } from "url";
import { PassThrough } from "stream";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const docker = new Docker({ socketPath: "/var/run/docker.sock" });

// ── Config (env overridable) ───────────────────────────────────────────
const PORT = Number(process.env.PORT || 3000);
const IMAGE = process.env.SHELL_IMAGE || "web-shell:guest";
const HOSTNAME = process.env.SHELL_HOSTNAME || "";
const USER_NAME = process.env.SHELL_USER || "guest";
const HOME_DIR = `/home/${USER_NAME}`;
const RUNTIME = process.env.SHELL_DOCKER_RUNTIME || ""; // runsc if available else keep empty
const WRITABLE_SRC = process.env.SHELL_WRITABLE_SRC || "/root/Web-Shell/public/media"; // e.g. /mnt/web-shell-media
const WRITABLE_DST = process.env.SHELL_WRITABLE_DST || `${HOME_DIR}/media`; // e.g. /home/guest/media

// Hard cap on concurrent sessions
const MAX_SESS = Number(process.env.SHELL_MAX_SESSIONS || 5);

// Absolute per-session timeout (20 minutes default)
const ABSOLUTE_TIMEOUT_MS = Number(
  process.env.SHELL_SESSION_TIMEOUT_MS || 20 * 60 * 1000
);

// Optional idle timeout (0 disables). If set, we reset it on activity.
const IDLE_TIMEOUT_MS = Number(process.env.SHELL_IDLE_MS || 0); // e.g., 120000 for 2 min

const MB = 1024 * 1024;
const CPU = 1e9; // one vCPU
const SESSION_LABEL_KEY = "webshell.session";

// ── Static (no CDN) ────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, "public")));
app.use("/vendor/@xterm/xterm", express.static(path.join(__dirname, "node_modules/@xterm/xterm")));
app.use("/vendor/@xterm/addon-fit", express.static(path.join(__dirname, "node_modules/@xterm/addon-fit")));
app.use("/media", express.static(path.join(__dirname, "public/media")))
console.log("Static dir:", path.join(__dirname, "public"));

// ── Process-local session counter (fast guard) ─────────────────────────
let activeSessions = 0;

// binds
const BIND_SRC = process.env.SHELL_BIND_SRC || "";                  // host path; empty = disabled
const BIND_DST = process.env.SHELL_BIND_DST || `${HOME_DIR}/media`; // container path
const BIND_MODE = (process.env.SHELL_BIND_MODE || "rw").toLowerCase(); // "rw" | "ro"


async function countLabeledRunning() {
  try {
    const list = await docker.listContainers({
      all: false,
      filters: { label: [SESSION_LABEL_KEY] }
    });
    return list.length;
  } catch {
    return activeSessions;
  }
}

// ── Cleanup helpers ────────────────────────────────────────────────────
async function cleanupAllContainers() {
  try {
    const containers = await docker.listContainers({ all: true, filters: { label: [SESSION_LABEL_KEY] } });
    for (const c of containers) {
      try {
        const container = docker.getContainer(c.Id);
        console.log(`🧹 Cleaning up ${c.Id.slice(0, 12)} (${c.Image})`);
        await container.stop({ t: 0 }).catch(() => { });
        await container.remove({ force: true }).catch(() => { });
      } catch (err) {
        console.error("Cleanup error:", err?.message || err);
      }
    }
  } catch (err) {
    console.error("Error listing containers for cleanup:", err?.message || err);
  }
}

async function shutdown(signal) {
  console.log(`\nReceived ${signal}, cleaning up containers...`);
  await cleanupAllContainers();
  process.exit(0);
}

["SIGINT", "SIGTERM", "SIGQUIT"].forEach((sig) =>
  process.on(sig, () => { shutdown(sig); })
);

process.on("uncaughtException", async (err) => {
  console.error("Uncaught exception:", err);
  await cleanupAllContainers();
  process.exit(1);
});

process.on("unhandledRejection", async (reason) => {
  console.error("Unhandled promise rejection:", reason);
  await cleanupAllContainers();
  process.exit(1);
});

// ── WebSocket: one container per client ────────────────────────────────
wss.on("connection", async (ws) => {
  let cleaned = false;
  let container = null;
  let countedInProcess = false;

  // timers
  let absoluteTimer = null;
  let idleTimer = null;

  const deny = (reason) => {
    try {
      ws.send(
        `\r\n\x1b[31m${reason}\x1b[0m\r\n` +
        "───────────────────────────────\r\n" +
        "Please try again later.\r\n\r\n"
      );
    } catch { }
    // Wait a few seconds so user can read the message before closing
    setTimeout(() => {
      try { ws.close(1013, "Overloaded"); } catch { }
    });
  };

  const clearTimers = () => {
    if (absoluteTimer) { clearTimeout(absoluteTimer); absoluteTimer = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };

  const bumpIdle = () => {
    if (!IDLE_TIMEOUT_MS) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      try { ws.send(`\r\nSession idle for ${Math.round(IDLE_TIMEOUT_MS / 60000)}m. Closing.\r\n`); } catch { }
      cleanup();
    }, IDLE_TIMEOUT_MS);
  };

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    clearTimers();
    try { if (container) await container.stop({ t: 0 }); } catch { }
    try { if (container) await container.remove({ force: true }); } catch { }
    if (countedInProcess) activeSessions = Math.max(0, activeSessions - 1);
    try { ws.terminate(); } catch { }
  };

  try {
    // Fast in-process guard
    if (activeSessions >= MAX_SESS) {
      return deny(`Max sessions (${MAX_SESS}) reached. Try again later.`);
    }

    // Docker-level guard
    const running = await countLabeledRunning();
    if (running >= MAX_SESS) {
      return deny(`Max sessions (${MAX_SESS}) reached. Try again later.`);
    }

    // Reserve a slot locally
    activeSessions += 1;
    countedInProcess = true;

// Build mounts array
const mounts = [];

// Existing optional RO/RW mount (keep if you still use BIND_*):
if (BIND_SRC) {
  mounts.push({
    Type: "bind",
    Source: BIND_SRC,
    Target: BIND_DST,
    ReadOnly: BIND_MODE === "ro"
  });
}

// New dedicated writable mount:
if (WRITABLE_SRC) {
  mounts.push({
    Type: "bind",
    Source: WRITABLE_SRC,
    Target: WRITABLE_DST,
    ReadOnly: false      // 👈 writable even with ReadonlyRootfs: true
  });
}

    container = await docker.createContainer({
      Image: IMAGE,
      Tty: true,
      OpenStdin: true,
      Hostname: HOSTNAME,
      Labels: { [SESSION_LABEL_KEY]: "true" },
      Env: [
        "TERM=xterm-256color",
        "LANG=C.UTF-8",
        `HOME=${HOME_DIR}`,
        "PS1=\\[\\033[35m\\]\\u@\\h \\[\\033[34m\\]\\w\\[\\033[0m\\]\\$ "
      ],
      HostConfig: {
	      Runtime: RUNTIME,
        AutoRemove: true,
        ReadonlyRootfs: true,        // keep the rootfs read-only
        NetworkMode: "none",
        Memory: 128 * MB,
        NanoCpus: 0.5 * CPU,
        SecurityOpt: ["no-new-privileges:true"],
        Tmpfs: { "/tmp": "rw,mode=1777" },
        Mounts: mounts               // 👈 add the bind mount(s)
      },
      User: USER_NAME,
      WorkingDir: HOME_DIR
    });

    await container.start();

    // Absolute timeout (hard stop after 20 minutes by default)
    absoluteTimer = setTimeout(() => {
      try {
        ws.send(`\r\nSession reached ${Math.round(ABSOLUTE_TIMEOUT_MS / 60000)}m limit. Closing.\r\n`);
      } catch { }
      cleanup();
    }, ABSOLUTE_TIMEOUT_MS);

    // Launch interactive bash (assumes image has ~/.bashrc)
    const exec = await container.exec({
      Cmd: ["/bin/bash", "--noprofile", "--rcfile", `${HOME_DIR}/.bashrc`, "-i"],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      WorkingDir: HOME_DIR,
      User: USER_NAME,
      Env: [
        "TERM=xterm-256color",
        "LANG=C.UTF-8",
        `HOME=${HOME_DIR}`,
        "PS1=\\[\\033[35m\\]\\u@\\h \\[\\033[34m\\]\\w\\[\\033[0m\\]\\$ "
      ]
    });

    const stream = await exec.start({ hijack: true, stdin: true });
    try { await exec.resize({ w: 120, h: 30 }); } catch { }

    const color = (code, s) => `\x1b[${code}m${s}\x1b[0m`;
    const now = new Date().toLocaleString();
    const motd =
      `\r\n${color(26, 'Welcome Traveler!')}\r\n` +
      `──────────────────────────────────────────────\r\n` +
      `${color(36, 'Server time:')} ${now}\r\n` +
      `${color(36, 'Active sessions:')} ${activeSessions}/${MAX_SESS}\r\n` +
      `──────────────────────────────────────────────\r\n\r\n`;
    ws.send(Buffer.from(motd, "utf8"));


    // Demux any multiplex headers
    const out = new PassThrough();
    const err = new PassThrough();
    docker.modem.demuxStream(stream, out, err);

    const sendChunk = (chunk) => {
      ws.send(chunk, { binary: true });
      bumpIdle(); // container produced output → activity
    };

    out.on("data", sendChunk);
    err.on("data", sendChunk);

    // Incoming from client: resize JSON or raw
    ws.on("message", async (msg, isBinary) => {
      bumpIdle(); // user typed → activity
      if (!isBinary) {
        const s = msg.toString();
        if (s[0] === "{") {
          try {
            const data = JSON.parse(s);
            if (data && data.resize) {
              const { cols, rows } = data.resize;
              if (cols > 0 && rows > 0) await exec.resize({ w: cols, h: rows });
              return;
            }
          } catch { }
        }
        stream.write(Buffer.from(s));
        return;
      }
      stream.write(msg);
    });

    ws.on("close", cleanup);

    // Prime idle timer if enabled
    bumpIdle();

  } catch (err) {
    console.error("Session error:", err?.message || err);
    try { ws.send(`Error: ${err?.message || err}\r\n`); } catch { }
    await cleanup();
  }
});

const l = "0.0.0.0";

server.listen(PORT, l, () => {
  console.log(
    `Web shell ready on http://localhost:${PORT} (max ${MAX_SESS} sessions, absolute ${Math.round(ABSOLUTE_TIMEOUT_MS / 60000)}m)`
  );
});
