'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_RESOURCE_FILES = 60;
const MAX_RESOURCE_DEPTH = 4;
const IGNORED_RESOURCE_NAMES = new Set(['.git', 'node_modules', '.DS_Store', '__pycache__']);

function getAntigravitySkillRoots(cwd, options = {}) {
  const baseCwd = path.resolve(cwd || process.cwd());
  const homeDir = path.resolve(options.homeDir || os.homedir());
  return [
    { scope: 'workspace', dir: path.join(baseCwd, '.agents', 'skills') },
    { scope: 'workspace', dir: path.join(baseCwd, '.agent', 'skills') },
    { scope: 'global', dir: path.join(homeDir, '.gemini', 'config', 'skills') },
    { scope: 'global', dir: path.join(homeDir, '.gemini', 'antigravity', 'skills') },
  ];
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\n/g, '\n')
        .replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return {};

  const lines = match[1].split(/\r?\n/);
  const result = Object.create(null);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!keyMatch) continue;

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (/^[>|][+-]?$/.test(rest)) {
      const folded = rest.startsWith('>');
      const blockLines = [];
      let baseIndent = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = /^(\s+)/.exec(nextLine);
        if (!indentMatch) break;
        const indentLen = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indentLen;
        if (indentLen < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i += 1;
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
        blockLines.pop();
      }
      result[key] = folded
        ? blockLines
            .map((l) => l.trim())
            .filter(Boolean)
            .join(' ')
        : blockLines.join('\n').trim();
    } else if (rest === 'true' || rest === 'false') {
      result[key] = rest === 'true';
    } else {
      result[key] = unquoteYamlScalar(rest);
    }
  }

  return result;
}

function collectSkillResourceFiles(skillDir, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : MAX_RESOURCE_FILES;
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : MAX_RESOURCE_DEPTH;
  const files = [];
  const visitedDirs = new Set();

  const walk = (currentDir, relPrefix, depth) => {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let realCurrentDir;
    try {
      realCurrentDir = fs.realpathSync(currentDir);
    } catch {
      return;
    }
    if (visitedDirs.has(realCurrentDir)) return;
    visitedDirs.add(realCurrentDir);
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (IGNORED_RESOURCE_NAMES.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (relPath === 'SKILL.md') continue;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
      } else if (stat.isFile()) {
        files.push(relPath);
      }
    }
  };

  walk(skillDir, '', 1);
  return files;
}

function normalizeDescription(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text, maxChars) {
  if (!maxChars || text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function discoverAntigravitySkills(cwd, options = {}) {
  const roots = getAntigravitySkillRoots(cwd, options);
  const seen = new Set();
  const skills = [];

  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const candidateDir = path.join(root.dir, entry.name);
      let realDir;
      try {
        const dirStat = fs.statSync(candidateDir);
        if (!dirStat.isDirectory()) continue;
        realDir = fs.realpathSync(candidateDir);
      } catch {
        continue;
      }

      const candidateSkillFile = path.join(realDir, 'SKILL.md');
      let realSkillFile;
      let rawMarkdown;
      try {
        const fileStat = fs.statSync(candidateSkillFile);
        if (!fileStat.isFile()) continue;
        realSkillFile = fs.realpathSync(candidateSkillFile);
        if (!isPathInsideDir(realDir, realSkillFile)) continue;
        const fd = fs.openSync(realSkillFile, 'r');
        try {
          const buf = Buffer.allocUnsafe(Math.min(fileStat.size, 16 * 1024));
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
          rawMarkdown = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        continue;
      }

      const frontmatter = parseSkillFrontmatter(rawMarkdown);
      const name = String(frontmatter.name || entry.name).trim();
      if (!name) continue;
      const dedupeKey = name.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const description = normalizeDescription(frontmatter.description || '');
      const disableModelInvocation = frontmatter['disable-model-invocation'] === true;
      const files = collectSkillResourceFiles(realDir);

      skills.push({
        name,
        scope: root.scope,
        description,
        disableModelInvocation,
        dir: realDir,
        skillFile: realSkillFile,
        files,
      });
    }
  }

  skills.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'workspace' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return skills;
}

function isPathInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveSkillFilePath(skill, relativeFile) {
  if (!relativeFile || !String(relativeFile).trim()) {
    return {
      relativePath: 'SKILL.md',
      absolutePath: skill.skillFile,
    };
  }

  const raw = String(relativeFile).trim();
  if (raw.includes('\0')) {
    const err = new Error('Invalid skill file path');
    err.code = 'EINVAL';
    throw err;
  }
  if (path.isAbsolute(raw)) {
    const err = new Error('Skill file path must be relative to the skill directory');
    err.code = 'EACCES';
    throw err;
  }

  const resolved = path.resolve(skill.dir, raw);
  if (!isPathInsideDir(skill.dir, resolved)) {
    const err = new Error(`Path escapes skill directory: ${raw}`);
    err.code = 'EACCES';
    throw err;
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(resolved);
  } catch (err) {
    throw err;
  }

  if (!isPathInsideDir(skill.dir, realTarget)) {
    const err = new Error(`Symlink escapes skill directory: ${raw}`);
    err.code = 'EACCES';
    throw err;
  }

  return {
    relativePath: path.relative(skill.dir, realTarget).split(path.sep).join('/'),
    absolutePath: realTarget,
  };
}

function formatAntigravitySkillsSummary(skills, options = {}) {
  const list = Array.isArray(skills) ? skills.filter((s) => !s.disableModelInvocation) : [];
  if (list.length === 0) return '';

  const maxSkills = Number.isInteger(options.maxSkills) && options.maxSkills > 0 ? options.maxSkills : 30;
  const maxDescriptionChars =
    Number.isInteger(options.maxDescriptionChars) && options.maxDescriptionChars > 0
      ? options.maxDescriptionChars
      : 180;

  const shown = list.slice(0, maxSkills);
  const lines = [
    `主机反重力 Skills（仅限 Antigravity，共 ${list.length} 个，按需只读）：`,
    '- 仅引用下列反重力技能；勿扫描或读取 Claude Code、Codex、Cursor 等其他工具的 skills 目录。',
    '- 仅在任务明显匹配时调用 read_skill({name}) 读取完整 SKILL.md 与附属文件清单（必要时传 file 读取同目录脚本/参考文件）；未命中勿预读，未明确要求勿修改全局技能文件。',
  ];

  for (const skill of shown) {
    const desc = skill.description
      ? truncateText(skill.description, maxDescriptionChars)
      : '（无描述）';
    const extra = skill.files.length > 0 ? `（含 ${skill.files.length} 个附属文件）` : '';
    lines.push(`- [${skill.scope}] ${skill.name}: ${desc}${extra}`);
  }

  if (list.length > maxSkills) {
    lines.push(`- ... 及另外 ${list.length - maxSkills} 个技能（可调用 list_skills({}) 查看完整列表）`);
  }

  return lines.join('\n');
}

function collectAntigravitySkillsSummary(cwd, options = {}) {
  try {
    const skills = discoverAntigravitySkills(cwd, options);
    return formatAntigravitySkillsSummary(skills, options);
  } catch {
    return '';
  }
}

module.exports = {
  collectAntigravitySkillsSummary,
  discoverAntigravitySkills,
  formatAntigravitySkillsSummary,
  getAntigravitySkillRoots,
  parseSkillFrontmatter,
  resolveSkillFilePath,
};
