'use strict';

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
const SUPPORTED_VERSIONS = Object.freeze([MODERN_VERSION, ...LEGACY_VERSIONS]);
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

const SERVER_INFO = Object.freeze({
  name: 'chat-agent-bridge',
  version: '1.0.0',
});

// Deterministic ordering keeps client tool caches stable across turns.
const TOOLS = Object.freeze([
  {
    name: 'host_info',
    title: 'Host Information',
    description:
      'Return metadata about the connected host including hostname, platform/architecture, and default working directory.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'read_file',
    title: 'Read UTF-8 File',
    description:
      'Read a UTF-8 text file relative to the host working directory (or an absolute path). Supports 1-based line pagination and byte capping to keep responses compact. Rejects binary files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to the host working directory, or an absolute path.',
        },
        offsetLines: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based starting line number (default: 1).',
        },
        maxLines: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          description: 'Optional maximum number of lines to return.',
        },
        maxBytes: {
          type: 'integer',
          minimum: 256,
          maximum: 524288,
          description: 'Optional byte cap on returned content (default: 65536).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'run_command',
    title: 'Run Shell Command',
    description:
      'Execute a non-interactive shell command on the connected host and return exitCode, stdout, and stderr. Large outputs are truncated on the host before crossing the relay.',
    inputSchema: {
      type: 'object',
      properties: {
        cmd: {
          type: 'string',
          description: 'Shell command string to execute.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory (relative to the host working directory or absolute).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 300000,
          description: 'Optional timeout in milliseconds (default: 60000, max: 300000).',
        },
        maxOutputBytes: {
          type: 'integer',
          minimum: 1024,
          maximum: 524288,
          description: 'Optional per-stream byte cap for stdout and stderr (default: 65536).',
        },
      },
      required: ['cmd'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'write_file',
    title: 'Write UTF-8 File',
    description:
      'Create or atomically overwrite a UTF-8 text file on the connected host, creating parent directories if needed.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Target file path relative to the host working directory, or an absolute path.',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 text content to write.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'list_skills',
    title: 'List Antigravity Skills',
    description:
      'List read-only Antigravity skills available on the host (workspace .agents/skills, .agent/skills and global ~/.gemini/config/skills, ~/.gemini/antigravity/skills). Excludes other agent tools and built-in runtime skills.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'read_skill',
    title: 'Read Antigravity Skill',
    description:
      'Read SKILL.md (or a relative resource file inside the same skill directory) for a named Antigravity skill on the host. Strictly read-only and confined to the skill directory.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Antigravity skill name (as listed in the prompt or returned by list_skills).',
        },
        file: {
          type: 'string',
          description: 'Optional relative path inside the skill directory (defaults to SKILL.md).',
        },
        offsetLines: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based starting line number (default: 1).',
        },
        maxLines: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          description: 'Optional maximum number of lines to return.',
        },
        maxBytes: {
          type: 'integer',
          minimum: 256,
          maximum: 524288,
          description: 'Optional byte cap on returned content (default: 65536).',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

function makeResponse(status, protocolVersion, bodyObj, extraHeaders = {}) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
    ...extraHeaders,
  };
  return {
    status,
    headers,
    body: bodyObj === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj), 'utf8'),
  };
}

function formatCommandSummary(res) {
  const parts = [`exitCode: ${res.exitCode}`];
  if (res.error) parts.push(`error: ${res.error}`);
  if (res.truncated) {
    parts.push(`note: output truncated (stdout=${res.stdoutBytes}B, stderr=${res.stderrBytes}B)`);
  }
  if (res.stdout) parts.push(`--- stdout ---\n${res.stdout}`);
  if (res.stderr) parts.push(`--- stderr ---\n${res.stderr}`);
  return parts.join('\n');
}

function createMcpHandler(hostOps) {
  const skillsEnabled = hostOps.skillsEnabled !== false;
  const activeTools = skillsEnabled
    ? TOOLS
    : Object.freeze(TOOLS.filter((t) => t.name !== 'list_skills' && t.name !== 'read_skill'));
  const instructions = skillsEnabled
    ? `Connected host working directory is ${hostOps.baseCwd}. Use read_file with offsetLines/maxLines for large files, prefer targeted commands to stay within output caps, and use list_skills/read_skill for host Antigravity skills.`
    : `Connected host working directory is ${hostOps.baseCwd}. Use read_file with offsetLines/maxLines for large files and prefer targeted commands to stay within output caps.`;

  function wrapToolResult(version, { text, structuredContent, isError = false }) {
    const result = {
      content: [{ type: 'text', text }],
      isError: Boolean(isError),
    };
    if (version !== '2025-03-26' && structuredContent !== undefined) {
      result.structuredContent = structuredContent;
    }
    if (version === MODERN_VERSION) {
      result.resultType = 'complete';
    }
    return result;
  }

  async function executeTool(name, args, signal) {
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      const err = new Error('Tool "arguments" must be a JSON object');
      err.rpcCode = -32602;
      throw err;
    }
    const input = args || {};

    if (name === 'host_info') {
      const info = hostOps.getHostInfo();
      return {
        text: JSON.stringify(info, null, 2),
        structuredContent: info,
        isError: false,
      };
    }

    if (name === 'read_file') {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        const err = new Error('read_file requires a non-empty string "path"');
        err.rpcCode = -32602;
        throw err;
      }
      try {
        const data = await hostOps.readFileText({
          filePath: input.path,
          offsetLines: input.offsetLines,
          maxLines: input.maxLines,
          maxBytes: input.maxBytes,
          signal,
        });
        return {
          text: data.truncated
            ? `${data.content}\n[truncated: returned ${data.linesReturned} lines / ${data.bytesReturned} bytes starting at line ${data.startLine}; file size ${data.sizeBytes} bytes]`
            : data.content,
          structuredContent: data,
          isError: false,
        };
      } catch (err) {
        const payload = { error: err.message, code: err.code || 'READ_ERROR' };
        return {
          text: `Error reading file: ${err.message}`,
          structuredContent: payload,
          isError: true,
        };
      }
    }

    if (name === 'run_command') {
      if (typeof input.cmd !== 'string' || !input.cmd.trim()) {
        const err = new Error('run_command requires a non-empty string "cmd"');
        err.rpcCode = -32602;
        throw err;
      }
      if (input.cwd !== undefined && typeof input.cwd !== 'string') {
        const err = new Error('run_command "cwd" must be a string');
        err.rpcCode = -32602;
        throw err;
      }
      const res = await hostOps.execCommand({
        cmd: input.cmd,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        signal,
      });
      return {
        text: formatCommandSummary(res),
        structuredContent: res,
        isError: Boolean(res.error || res.exitCode !== 0),
      };
    }

    if (name === 'write_file') {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        const err = new Error('write_file requires a non-empty string "path"');
        err.rpcCode = -32602;
        throw err;
      }
      if (typeof input.content !== 'string') {
        const err = new Error('write_file requires a string "content"');
        err.rpcCode = -32602;
        throw err;
      }
      try {
        const res = await hostOps.writeFileText({
          filePath: input.path,
          content: input.content,
        });
        return {
          text: `Wrote ${res.bytesWritten} bytes to ${res.path}`,
          structuredContent: res,
          isError: false,
        };
      } catch (err) {
        const payload = { error: err.message, code: err.code || 'WRITE_ERROR' };
        return {
          text: `Error writing file: ${err.message}`,
          structuredContent: payload,
          isError: true,
        };
      }
    }

    if (name === 'list_skills') {
      if (!skillsEnabled) {
        const err = new Error('Antigravity skills access is disabled (--no-skills)');
        err.rpcCode = -32602;
        throw err;
      }
      try {
        const res = hostOps.listSkills();
        const lines =
          res.skills.length === 0
            ? ['No Antigravity skills found.']
            : [
                `Antigravity skills (${res.skills.length}):`,
                ...res.skills.map((s) => {
                  const desc = s.description || '(no description)';
                  const extra = s.files.length > 0 ? ` [files: ${s.files.join(', ')}]` : '';
                  return `- [${s.scope}] ${s.name}: ${desc}${extra}`;
                }),
              ];
        return {
          text: lines.join('\n'),
          structuredContent: res,
          isError: false,
        };
      } catch (err) {
        const payload = { error: err.message, code: err.code || 'SKILL_LIST_ERROR' };
        return {
          text: `Error listing skills: ${err.message}`,
          structuredContent: payload,
          isError: true,
        };
      }
    }

    if (name === 'read_skill') {
      if (!skillsEnabled) {
        const err = new Error('Antigravity skills access is disabled (--no-skills)');
        err.rpcCode = -32602;
        throw err;
      }
      if (typeof input.name !== 'string' || !input.name.trim()) {
        const err = new Error('read_skill requires a non-empty string "name"');
        err.rpcCode = -32602;
        throw err;
      }
      if (input.file !== undefined && typeof input.file !== 'string') {
        const err = new Error('read_skill "file" must be a string');
        err.rpcCode = -32602;
        throw err;
      }
      try {
        const data = await hostOps.readSkill({
          name: input.name,
          file: input.file,
          offsetLines: input.offsetLines,
          maxLines: input.maxLines,
          maxBytes: input.maxBytes,
          signal,
        });
        const headerLines = [
          `Skill: ${data.name} [${data.scope}]`,
          `Dir: ${data.dir}`,
          `File: ${data.file}`,
        ];
        if (data.files.length > 0) {
          headerLines.push(`Resources: ${data.files.join(', ')}`);
        }
        const bodyText = data.truncated
          ? `${data.content}\n[truncated: returned ${data.linesReturned} lines / ${data.bytesReturned} bytes starting at line ${data.startLine}; file size ${data.sizeBytes} bytes]`
          : data.content;
        return {
          text: `${headerLines.join('\n')}\n\n${bodyText}`,
          structuredContent: data,
          isError: false,
        };
      } catch (err) {
        const payload = { error: err.message, code: err.code || 'SKILL_READ_ERROR' };
        return {
          text: `Error reading skill: ${err.message}`,
          structuredContent: payload,
          isError: true,
        };
      }
    }

    const err = new Error(`Unknown tool: ${name}`);
    err.rpcCode = -32602;
    throw err;
  }

  async function handleRequest({ method, headers, body, signal }) {
    if (method !== 'POST') {
      return {
        status: 405,
        headers: {
          allow: 'POST',
          'content-type': 'application/json; charset=utf-8',
        },
        body: Buffer.from(
          JSON.stringify({ error: 'Method not allowed; use POST for stateless Streamable HTTP MCP' }),
          'utf8'
        ),
      };
    }

    const headerVersion = headers['mcp-protocol-version']
      ? String(headers['mcp-protocol-version']).trim()
      : '';
    if (headerVersion && !SUPPORTED_VERSIONS.includes(headerVersion)) {
      return makeResponse(
        400,
        MODERN_VERSION,
        jsonRpcError(null, -32022, 'Unsupported protocol version', {
          supported: SUPPORTED_VERSIONS,
          requested: headerVersion,
        })
      );
    }

    let msg;
    try {
      msg = JSON.parse(body.toString('utf8'));
    } catch {
      return makeResponse(
        400,
        headerVersion || LEGACY_VERSIONS[0],
        jsonRpcError(null, -32700, 'Parse error: invalid JSON')
      );
    }

    // Batch requests were removed in MCP 2025-06-18 and 2026-07-28.
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return makeResponse(
        400,
        headerVersion || LEGACY_VERSIONS[0],
        jsonRpcError(null, -32600, 'Invalid Request: expected a single JSON-RPC 2.0 object')
      );
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId ? msg.id : undefined;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
      return makeResponse(
        400,
        headerVersion || LEGACY_VERSIONS[0],
        jsonRpcError(id, -32600, 'Invalid Request: missing jsonrpc "2.0" or string "method"')
      );
    }

    const metaVersion =
      msg.params &&
      typeof msg.params === 'object' &&
      msg.params._meta &&
      typeof msg.params._meta === 'object' &&
      typeof msg.params._meta[PROTOCOL_VERSION_META_KEY] === 'string'
        ? msg.params._meta[PROTOCOL_VERSION_META_KEY].trim()
        : '';

    if (metaVersion && !SUPPORTED_VERSIONS.includes(metaVersion)) {
      return makeResponse(
        400,
        MODERN_VERSION,
        jsonRpcError(id, -32022, 'Unsupported protocol version', {
          supported: SUPPORTED_VERSIONS,
          requested: metaVersion,
        })
      );
    }

    if (headerVersion && metaVersion && headerVersion !== metaVersion) {
      return makeResponse(
        400,
        MODERN_VERSION,
        jsonRpcError(
          id,
          -32020,
          `Protocol version header (${headerVersion}) does not match _meta (${metaVersion})`
        )
      );
    }

    let version;
    if (msg.method === 'server/discover') {
      version = headerVersion || metaVersion || MODERN_VERSION;
    } else if (headerVersion) {
      version = headerVersion;
    } else if (metaVersion) {
      version = metaVersion;
    } else if (msg.method === 'initialize') {
      const requested =
        msg.params && typeof msg.params.protocolVersion === 'string'
          ? msg.params.protocolVersion.trim()
          : '';
      version = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
    } else {
      version = LEGACY_VERSIONS[0];
    }

    const isModern = version === MODERN_VERSION;

    // Validate 2026-07-28 mirrored routing headers when supplied
    if (isModern) {
      const mcpMethod = headers['mcp-method'] ? String(headers['mcp-method']).trim() : '';
      if (mcpMethod && mcpMethod !== msg.method) {
        return makeResponse(
          400,
          version,
          jsonRpcError(
            id,
            -32020,
            `Mcp-Method header (${mcpMethod}) does not match JSON-RPC method (${msg.method})`
          )
        );
      }
      const mcpName = headers['mcp-name'] ? String(headers['mcp-name']).trim() : '';
      if (mcpName && msg.method === 'tools/call') {
        const bodyName = msg.params && typeof msg.params.name === 'string' ? msg.params.name : '';
        if (mcpName !== bodyName) {
          return makeResponse(
            400,
            version,
            jsonRpcError(
              id,
              -32020,
              `Mcp-Name header (${mcpName}) does not match tool name (${bodyName})`
            )
          );
        }
      }
    }

    // Notifications do not produce a JSON-RPC response body
    if (!hasId) {
      return {
        status: 202,
        headers: { 'mcp-protocol-version': version },
        body: Buffer.alloc(0),
      };
    }

    if (msg.method === 'server/discover') {
      return makeResponse(
        200,
        MODERN_VERSION,
        jsonRpcResult(id, {
          resultType: 'complete',
          supportedVersions: [...SUPPORTED_VERSIONS],
          serverInfo: SERVER_INFO,
          capabilities: { tools: {} },
          instructions,
          ttlMs: 60000,
          cacheScope: 'private',
        })
      );
    }

    if (msg.method === 'initialize') {
      if (isModern) {
        return makeResponse(
          404,
          version,
          jsonRpcError(id, -32601, 'Method not found: initialize was removed in 2026-07-28; use server/discover')
        );
      }
      return makeResponse(
        200,
        version,
        jsonRpcResult(id, {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions,
        })
      );
    }

    if (msg.method === 'ping') {
      return makeResponse(
        200,
        version,
        jsonRpcResult(id, isModern ? { resultType: 'complete' } : {})
      );
    }

    if (msg.method === 'tools/list') {
      const payload = isModern
        ? {
            resultType: 'complete',
            tools: activeTools,
            ttlMs: 30000,
            cacheScope: 'private',
          }
        : { tools: activeTools };
      return makeResponse(200, version, jsonRpcResult(id, payload));
    }

    if (msg.method === 'tools/call') {
      const params = msg.params;
      if (!params || typeof params !== 'object' || typeof params.name !== 'string' || !params.name) {
        return makeResponse(
          200,
          version,
          jsonRpcError(id, -32602, 'Invalid params: tools/call requires string "name"')
        );
      }
      try {
        const toolOutcome = await executeTool(params.name, params.arguments, signal);
        return makeResponse(
          200,
          version,
          jsonRpcResult(id, wrapToolResult(version, toolOutcome))
        );
      } catch (err) {
        const code = err.rpcCode || -32603;
        return makeResponse(200, version, jsonRpcError(id, code, err.message || 'Internal error'));
      }
    }

    return makeResponse(
      isModern ? 404 : 200,
      version,
      jsonRpcError(id, -32601, `Method not found: ${msg.method}`)
    );
  }

  return { handleRequest, tools: activeTools, supportedVersions: SUPPORTED_VERSIONS };
}

module.exports = {
  LEGACY_VERSIONS,
  MODERN_VERSION,
  SERVER_INFO,
  SUPPORTED_VERSIONS,
  TOOLS,
  createMcpHandler,
};
