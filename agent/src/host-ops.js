'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  discoverAntigravitySkills,
  resolveSkillFilePath,
} = require('./skills');

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 300000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_MCP_OUTPUT_BYTES = 512 * 1024;
const MAX_REST_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_READ_MAX_BYTES = 64 * 1024;
const MAX_READ_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8192;

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

// Keep the head and rolling tail of a byte stream so errors near the end remain visible
// while capping bytes transmitted across a bandwidth-constrained relay.
function createCappedCollector(maxBytes) {
  const headLimit = Math.floor(maxBytes * 0.65);
  const tailLimit = Math.max(maxBytes - headLimit, 0);
  const headChunks = [];
  let headBytes = 0;
  let tailBuf = Buffer.alloc(0);
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      totalBytes += chunk.length;

      let remainder = chunk;
      if (headBytes < headLimit) {
        const take = Math.min(headLimit - headBytes, chunk.length);
        headChunks.push(Buffer.from(chunk.subarray(0, take)));
        headBytes += take;
        remainder = chunk.subarray(take);
      }

      if (remainder.length > 0) {
        if (tailLimit === 0) {
          truncated = true;
          return;
        }
        const combined =
          tailBuf.length === 0 ? Buffer.from(remainder) : Buffer.concat([tailBuf, remainder]);
        if (combined.length > tailLimit) {
          truncated = true;
          tailBuf = combined.subarray(combined.length - tailLimit);
        } else {
          tailBuf = combined;
        }
      }
    },
    finish() {
      const headText = Buffer.concat(headChunks).toString('utf8');
      if (!truncated) {
        return {
          text: headText + tailBuf.toString('utf8'),
          totalBytes,
          truncated: false,
        };
      }
      const omitted = Math.max(totalBytes - headBytes - tailBuf.length, 0);
      const marker = `\n... [truncated ${omitted} bytes; total ${totalBytes} bytes] ...\n`;
      return {
        text: headText + marker + tailBuf.toString('utf8'),
        totalBytes,
        truncated: true,
      };
    },
  };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  const isPosix = process.platform !== 'win32';
  const sendSig = (sig) => {
    try {
      if (isPosix && child.pid) {
        process.kill(-child.pid, sig);
      } else {
        child.kill(sig);
      }
    } catch {
      try {
        child.kill(sig);
      } catch {}
    }
  };
  sendSig('SIGTERM');
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null) sendSig('SIGKILL');
  }, 1500);
  forceTimer.unref();
}

function createHostOps({
  baseCwd,
  createdAt,
  tunnelId,
  protocolVersion = 2,
  ttlMs = null,
  expiresAt = null,
  skillsEnabled = true,
  skillsHomeDir = undefined,
}) {
  const hostMeta = {
    hostname: os.hostname(),
    platform: `${process.platform}-${process.arch}`,
    cwd: baseCwd,
  };

  function getHostInfo() {
    const info = {
      ok: true,
      createdAt,
      tunnelId: tunnelId || null,
      protocolVersion,
      host: { ...hostMeta },
    };
    if (ttlMs !== null && ttlMs !== undefined) info.ttlMs = ttlMs;
    if (expiresAt) info.expiresAt = expiresAt;
    return info;
  }

  function resolvePath(targetPath) {
    return path.resolve(baseCwd, targetPath);
  }

  function execCommand({
    cmd,
    cwd,
    timeoutMs,
    maxOutputBytes,
    hardMaxOutputBytes = MAX_MCP_OUTPUT_BYTES,
    signal,
  }) {
    if (signal && signal.aborted) {
      return Promise.resolve({
        stdout: '',
        stderr: '',
        exitCode: 1,
        truncated: false,
        aborted: true,
        error: 'Command aborted',
      });
    }

    const execCwd = cwd ? resolvePath(cwd) : baseCwd;
    const timeout = clampInt(timeoutMs, DEFAULT_TIMEOUT_MS, 1000, MAX_TIMEOUT_MS);
    const limit = clampInt(maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1024, hardMaxOutputBytes);
    const stdoutCol = createCappedCollector(limit);
    const stderrCol = createCappedCollector(limit);

    const isWin = process.platform === 'win32';
    const command = isWin ? process.env.COMSPEC || 'cmd.exe' : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', cmd] : ['-c', cmd];

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;

      const child = spawn(command, args, {
        cwd: execCwd,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeout);
      timer.unref();

      const done = (exitCode, spawnError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        const out = stdoutCol.finish();
        const err = stderrCol.finish();
        const error = spawnError
          ? spawnError.message
          : aborted
            ? 'Command aborted'
            : timedOut
              ? `Command timed out after ${timeout}ms`
              : undefined;

        resolve({
          stdout: out.text,
          stderr: err.text,
          exitCode: typeof exitCode === 'number' ? exitCode : 1,
          stdoutBytes: out.totalBytes,
          stderrBytes: err.totalBytes,
          truncated: out.truncated || err.truncated,
          cwd: execCwd,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
          ...(error ? { error } : {}),
        });
      };

      child.stdout.on('data', (chunk) => stdoutCol.push(chunk));
      child.stderr.on('data', (chunk) => stderrCol.push(chunk));
      child.on('error', (err) => done(1, err));
      child.on('close', (code) => done(code, null));
    });
  }

  async function readFileText({ filePath, offsetLines, maxLines, maxBytes, signal }) {
    const target = resolvePath(filePath);
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) {
      const err = new Error(`Path is not a regular file: ${target}`);
      err.code = 'EISDIR';
      throw err;
    }

    const startLine = clampInt(offsetLines, 1, 1, Number.MAX_SAFE_INTEGER);
    const lineLimit =
      maxLines !== undefined && maxLines !== null
        ? clampInt(maxLines, 200, 1, 10000)
        : null;
    const byteLimit = clampInt(maxBytes, DEFAULT_READ_MAX_BYTES, 256, MAX_READ_BYTES);

    // Sniff initial slice for NUL byte to avoid pushing binary blobs into model context
    if (stat.size > 0) {
      const fd = await fs.promises.open(target, 'r');
      try {
        const probe = Buffer.allocUnsafe(Math.min(stat.size, BINARY_SNIFF_BYTES));
        const { bytesRead } = await fd.read(probe, 0, probe.length, 0);
        if (probe.subarray(0, bytesRead).includes(0)) {
          const err = new Error(
            `Binary file detected (${stat.size} bytes). Use the binary HTTP endpoint GET /file?path=... instead.`
          );
          err.code = 'EBINARY';
          throw err;
        }
      } finally {
        await fd.close();
      }
    }

    const outChunks = [];
    let collectedBytes = 0;
    let currentLine = 1;
    let linesReturned = 0;
    let truncated = false;
    let leftover = '';

    const stream = fs.createReadStream(target, { highWaterMark: 32 * 1024 });
    const onAbort = () => stream.destroy(new Error('Read aborted'));
    if (signal) {
      if (signal.aborted) {
        stream.destroy();
        throw new Error('Read aborted');
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const pushLine = (lineText) => {
      if (currentLine < startLine) {
        currentLine += 1;
        return true;
      }
      if (lineLimit !== null && linesReturned >= lineLimit) {
        truncated = true;
        return false;
      }
      const buf = Buffer.from(lineText, 'utf8');
      if (collectedBytes + buf.length > byteLimit) {
        const remaining = byteLimit - collectedBytes;
        if (remaining > 0) {
          outChunks.push(buf.subarray(0, remaining));
          collectedBytes += remaining;
          linesReturned += 1;
        }
        truncated = true;
        return false;
      }
      outChunks.push(buf);
      collectedBytes += buf.length;
      currentLine += 1;
      linesReturned += 1;
      return true;
    };

    try {
      for await (const rawChunk of stream) {
        const text = leftover + rawChunk.toString('utf8');
        let start = 0;
        let stop = false;
        while (true) {
          const nl = text.indexOf('\n', start);
          if (nl === -1) break;
          const keepGoing = pushLine(text.slice(start, nl + 1));
          start = nl + 1;
          if (!keepGoing) {
            stop = true;
            break;
          }
        }
        leftover = text.slice(start);
        if (stop) {
          leftover = '';
          stream.destroy();
          break;
        }
      }
      if (leftover.length > 0) {
        pushLine(leftover);
      }
    } catch (err) {
      if (!truncated) throw err;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    return {
      path: target,
      sizeBytes: stat.size,
      startLine,
      linesReturned,
      bytesReturned: collectedBytes,
      truncated,
      content: Buffer.concat(outChunks).toString('utf8'),
    };
  }

  async function writeFileText({ filePath, content }) {
    const target = resolvePath(filePath);
    const dir = path.dirname(target);
    await fs.promises.mkdir(dir, { recursive: true });
    let existingMode = null;
    try {
      const stat = await fs.promises.stat(target);
      if (stat.isFile()) {
        existingMode = stat.mode & 0o7777;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const buf = Buffer.from(content, 'utf8');
    const tmpPath = path.join(
      dir,
      `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    try {
      await fs.promises.writeFile(tmpPath, buf);
      if (existingMode !== null) {
        await fs.promises.chmod(tmpPath, existingMode);
      }
      await fs.promises.rename(tmpPath, target);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
    return {
      path: target,
      bytesWritten: buf.length,
    };
  }


  function listSkills() {
    if (!skillsEnabled) {
      return {
        enabled: false,
        count: 0,
        skills: [],
      };
    }
    const discovered = discoverAntigravitySkills(baseCwd, { homeDir: skillsHomeDir });
    return {
      enabled: true,
      count: discovered.length,
      skills: discovered.map((s) => ({
        name: s.name,
        scope: s.scope,
        description: s.description,
        disableModelInvocation: s.disableModelInvocation,
        dir: s.dir,
        skillFile: s.skillFile,
        files: s.files,
      })),
    };
  }

  async function readSkill({ name, file, offsetLines, maxLines, maxBytes, signal }) {
    if (!skillsEnabled) {
      const err = new Error('Antigravity skills access is disabled (--no-skills)');
      err.code = 'EDISABLED';
      throw err;
    }
    const targetName = String(name || '').trim().toLowerCase();
    const discovered = discoverAntigravitySkills(baseCwd, { homeDir: skillsHomeDir });
    const skill = discovered.find((s) => s.name.toLowerCase() === targetName);
    if (!skill) {
      const available = discovered.map((s) => s.name).join(', ');
      const err = new Error(
        available
          ? `Antigravity skill not found: ${name} (available: ${available})`
          : `Antigravity skill not found: ${name}`
      );
      err.code = 'ENOENT';
      throw err;
    }
    const resolved = resolveSkillFilePath(skill, file);
    const data = await readFileText({
      filePath: resolved.absolutePath,
      offsetLines,
      maxLines,
      maxBytes,
      signal,
    });
    return {
      name: skill.name,
      scope: skill.scope,
      description: skill.description,
      dir: skill.dir,
      file: resolved.relativePath,
      files: skill.files,
      ...data,
    };
  }

  return {
    baseCwd,
    skillsEnabled: Boolean(skillsEnabled),
    MAX_REST_OUTPUT_BYTES,
    execCommand,
    getHostInfo,
    listSkills,
    readSkill,
    readFileText,
    resolvePath,
    writeFileText,
  };
}

module.exports = {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_READ_MAX_BYTES,
  MAX_MCP_OUTPUT_BYTES,
  MAX_READ_BYTES,
  MAX_REST_OUTPUT_BYTES,
  createCappedCollector,
  createHostOps,
};
