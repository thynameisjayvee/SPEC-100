const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const { createHash, randomUUID }: typeof import('node:crypto') = require('node:crypto');

const VERSION = '2.5.1';
// Older manifests stay readable after a version increase.
const SUPPORTED_VERSIONS = ['1.0.0', '2.0.0', '2.1.0', '2.2.0', '2.3.0', '2.3.1', '2.4.0', '2.5.0', VERSION];
const BEGIN = '<!-- spec100:begin -->';
const END = '<!-- spec100:end -->';
const INDEX = 'harness/project-index.md';
const LEARNINGS_WARN_CHARS = 30000;
const JOURNAL = '.spec100-install.json';
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function text(value: unknown, label: string): string {
  assert(typeof value === 'string' && value.trim().length > 0, `${label} must be a nonempty string`);
  return value;
}
function slug(value: string): string {
  assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80, `Invalid topic/name: ${value}. Use lowercase letters, numbers, and hyphens.`);
  return value;
}
function exists(file: string): boolean {
  try { fs.lstatSync(file); return true; } catch (e: any) { if (e.code === 'ENOENT') return false; throw e; }
}
// A harness path uses / only. A backslash or a colon can change its meaning on Windows.
function checkRelative(relative: string): void {
  assert(typeof relative === 'string' && relative && !path.isAbsolute(relative) && !relative.includes('\\') && !relative.includes(':') && !relative.split('/').includes('..'), `Unsafe relative path: ${relative}`);
}
function safe(root: string, relative: string): string {
  checkRelative(relative);
  const target = path.resolve(root, relative);
  assert(target.startsWith(root + path.sep), `Path escapes project: ${relative}`);
  let cursor = root;
  for (const segment of relative.split('/').filter(Boolean)) {
    cursor = path.join(cursor, segment);
    assert(!exists(cursor) || !fs.lstatSync(cursor).isSymbolicLink(), `Symlink is not a writable harness path: ${relative}`);
  }
  return target;
}
function readJSON(file: string): any { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function json(value: unknown): string { return JSON.stringify(value, null, 2) + '\n'; }
function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
// Git for Windows checks out text with CRLF by default. Compare and hash text with LF line endings.
function eol(value: string): string { return value.replace(/\r\n/g, '\n'); }
function textBytes(value: Buffer): Buffer {
  // Git's heuristic: a NUL byte in the first 8000 bytes marks binary content, which stays unchanged.
  if (!value.includes(13) || value.subarray(0, 8000).includes(0)) return value;
  return Buffer.from(eol(value.toString('latin1')), 'latin1');
}
function readText(file: string): string { return eol(fs.readFileSync(file, 'utf8')); }
function textDigest(file: string): string { return digest(textBytes(fs.readFileSync(file))); }
// One process sees one file list until it writes. Each write clears the cache.
const inventoryCache = new Map<string, string[]>();
function sleep(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function rename(from: string, to: string): void {
  // On Windows, an editor, indexer, or antivirus scan can hold the target briefly.
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (error: any) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 10) throw error;
      sleep(100);
    }
  }
}
function atomic(file: string, data: string | Buffer, mode?: number): void {
  mode ??= exists(file) && !fs.lstatSync(file).isSymbolicLink() ? fs.statSync(file).mode & 0o777 : 0o644;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    // Flush the data before the rename so that a power loss cannot publish an empty file.
    const fd = fs.openSync(temp, 'wx', mode);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    rename(temp, file);
  } finally { if (exists(temp)) fs.unlinkSync(temp); inventoryCache.clear(); }
}
type Entry = { path: string; content?: string; link?: string };
type Snapshot = { path: string; content?: string; link?: string; mode?: number; absent?: boolean };
function snapshot(root: string, relative: string): Snapshot {
  const file = path.join(root, relative);
  if (!exists(file)) return { path: relative, absent: true };
  const st = fs.lstatSync(file);
  assert(!st.isDirectory(), `Expected file, found directory: ${relative}`);
  return st.isSymbolicLink() ? { path: relative, link: fs.readlinkSync(file) } : { path: relative, content: fs.readFileSync(file).toString('base64'), mode: st.mode & 0o777 };
}
function recover(root: string): void {
  const journal = safe(root, JOURNAL);
  assert(exists(journal), 'No interrupted installation to recover');
  const data = readJSON(journal);
  assert(data.version === 1 && Array.isArray(data.snapshots) && Array.isArray(data.directories), 'Invalid installation recovery journal');
  for (const s of [...data.snapshots].reverse() as Snapshot[]) {
    // Validate parents while allowing replacement of a snapshotted symlink itself.
    checkRelative(s.path);
    safe(root, path.posix.dirname(s.path) === '.' ? s.path + '.validation' : path.posix.dirname(s.path));
    const file = path.join(root, s.path);
    if (exists(file)) { assert(!fs.lstatSync(file).isDirectory(), `Recovery blocked by directory: ${s.path}`); fs.unlinkSync(file); }
    if (!s.absent) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (s.link !== undefined) fs.symlinkSync(s.link, file);
      else atomic(file, Buffer.from(s.content!, 'base64'), s.mode);
    }
  }
  for (const dir of [...data.directories].reverse()) {
    const target = safe(root, dir);
    if (exists(target) && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
  }
  fs.unlinkSync(journal);
  inventoryCache.clear();
}
function transaction(root: string, entries: Entry[], directories: string[] = []): void {
  const journal = safe(root, JOURNAL);
  assert(!exists(journal), 'Interrupted setup detected. Run setup recovery before continuing.');
  const needed = new Set<string>();
  for (const entry of entries) {
    checkRelative(entry.path);
    safe(root, path.posix.dirname(entry.path) === '.' ? entry.path + '.validation' : path.posix.dirname(entry.path));
    let dir = path.posix.dirname(entry.path);
    while (dir !== '.') { needed.add(dir); dir = path.posix.dirname(dir); }
  }
  for (const dir of directories) { safe(root, dir); needed.add(dir); }
  const missing = [...needed].sort((a, b) => a.split('/').length - b.split('/').length).filter(dir => !exists(path.join(root, dir)));
  const snapshots = entries.map(entry => snapshot(root, entry.path));
  atomic(journal, json({ version: 1, snapshots, directories: missing }), 0o600);
  try {
    for (const dir of missing) fs.mkdirSync(safe(root, dir), { recursive: true });
    for (const entry of entries) {
      const file = path.join(root, entry.path);
      if (entry.link !== undefined) {
        if (exists(file)) fs.unlinkSync(file);
        fs.symlinkSync(entry.link, file);
      } else atomic(file, entry.content!);
    }
    fs.unlinkSync(journal);
  } catch (error) {
    recover(root);
    throw error;
  } finally { inventoryCache.clear(); }
}

const { spawnSync }: typeof import('node:child_process') = require('node:child_process');
const os: typeof import('node:os') = require('node:os');
const { parseArgs }: typeof import('node:util') = require('node:util');
const SKILLS = ['research', 'plan', 'iterate', 'implement'] as const;
// Portable skills that setup copies unchanged into each native skill folder.
const NOTES = ['release-notes-project', 'release-notes-stakeholder'] as const;
const TOOLS = ['claude', 'codex', 'antigravity', 'generic'] as const;
type Tool = typeof TOOLS[number];
function tool(value: string): Tool {
  assert((TOOLS as readonly string[]).includes(value), `Unknown tool: ${value}. Use ${TOOLS.join(', ')}.`);
  return value as Tool;
}
const ROLES = ['implementer', 'code-reviewer', 'security-reviewer', 'verifier', 'risk-classifier'] as const;
const EXCLUDED = new Set(['.git', 'node_modules', 'vendor', '.cache', 'dist', 'build', 'coverage', '.venv', 'venv', '__pycache__', 'target', '.next', '.nuxt', '.spec100-install.json', '.spec100-write.lock']);
const SECRET = /(?:^|\/)(?:\.env(?:\..*)?|credentials(?:\..*)?|[^/]*secret[^/]*|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.npmrc|\.pypirc|\.netrc|.*\.(?:pem|key|p12|pfx|jks|keystore|tfvars|tfstate))$/i;
// Harness topics can have names such as build or vendor. Exclusions apply only outside harness/.
function excluded(name: string): boolean { return !name.startsWith('harness/') && name.split('/').some(part => EXCLUDED.has(part)); }
type Manifest = { version: string; schema?: 2; tools?: Tool[]; software: boolean; agents: string[]; owned: string[]; links: Record<string, string>; generated?: Record<string, string>; router?: boolean };
function manifestTools(manifest: Manifest): Tool[] { return manifest.tools ?? ['claude']; }
type Draft = { software: boolean; context: { domain: string; problem: string; audience: string; architecture: string; tooling: string; verification: string; sources: string[]; uncertainties: string }; agents: Record<string, string> };
function git(args: string[], root: string, gitdir?: string): string {
  const result = spawnSync('git', [...(gitdir ? ['--git-dir', gitdir, '--work-tree', root] : ['-C', root]), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert(result.status === 0, `Git inspection failed: ${result.error?.message || result.stderr?.trim()}. Install Git and retry.`);
  return result.stdout;
}
function inventory(root: string): string[] {
  const cached = inventoryCache.get(root);
  if (cached) return [...cached];
  const result = scan(root);
  inventoryCache.set(root, result);
  return [...result];
}
function scan(root: string): string[] {
  const owned = new Set<string>();
  const manifestFile = path.join(root, 'harness/.runtime/manifest.json');
  if (exists(manifestFile) && !fs.lstatSync(manifestFile).isSymbolicLink()) {
    const manifest = readJSON(manifestFile);
    for (const name of Array.isArray(manifest.owned) ? manifest.owned : []) if (typeof name === 'string') {
      owned.add(name);
      let parent = path.posix.dirname(name);
      while (parent !== '.') { owned.add(parent); const next = path.posix.dirname(parent); if (next === parent) break; parent = next; }
    }
  }
  const probe = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  let temporary: string | undefined;
  if (probe.status !== 0) {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'spec100-scan-'));
    git(['init', '--bare', '--quiet', temporary], root);
  }
  try {
    // A tracked file is project content even in a folder such as build/ or vendor/. Keep it in the fingerprint.
    const tracked = new Set(git(['ls-files', '-z', '--cached'], root, temporary).split('\0').filter(Boolean));
    const names = [...tracked, ...git(['ls-files', '-z', '--others', '--exclude-standard'], root, temporary).split('\0').filter(Boolean)];
    const result = new Set<string>();
    for (const name of names) {
      if (!tracked.has(name) && excluded(name) || !exists(path.join(root, name))) continue;
      result.add(name);
      let parent = path.posix.dirname(name);
      while (parent !== '.') { result.add(parent + '/'); parent = path.posix.dirname(parent); }
    }
    const forced = (name: string) => owned.has(name) || ['CLAUDE.md', 'AGENTS.md', 'harness', '.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json'].includes(name) || name.startsWith('harness/') || /^\.(?:claude|codex|agents)\/(?:agents\/spec100-[^/]+\.(?:md|toml)|skills\/spec100-[^/]+(?:\/SKILL\.md)?)$/.test(name);
    const container = (name: string) => /^\.(?:claude|codex|agents)(?:\/(?:agents|skills))?$/.test(name);
    // Git enumerates files; retain empty folders and installed harness assets even if ignored.
    const walk = (relative = '') => {
      for (const item of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
        const name = relative + item.name;
        if (excluded(name)) continue;
        if (!item.isDirectory()) { if (forced(name)) result.add(name); continue; }
        if (!result.has(name + '/') && !forced(name)) {
          const ignored = spawnSync('git', [...(temporary ? ['--git-dir', temporary, '--work-tree', root] : ['-C', root]), 'check-ignore', '-q', '--', name + '/'], { encoding: 'utf8' });
          assert(ignored.status === 0 || ignored.status === 1, 'Could not inspect directory ignore rules');
          if (ignored.status === 0 && !forced(name) && !container(name)) continue;
        }
        result.add(name + '/');
        walk(name + '/');
      }
    };
    walk();
    // A tracked gitlink or symbolic link is a leaf, never a traversable folder.
    return [...result].filter(name => {
      const parts = name.replace(/\/$/, '').split('/');
      return !parts.slice(0, -1).some((_, i) => fs.lstatSync(path.join(root, ...parts.slice(0, i + 1))).isSymbolicLink());
    }).sort();
  } finally { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); }
}
function installed(root: string): Manifest {
  const file = safe(root, 'harness/.runtime/manifest.json');
  assert(exists(file), 'Project is not initialized. Use the spec100-setup skill (Claude: /spec100:setup).');
  const manifest = readJSON(file);
  assert(SUPPORTED_VERSIONS.includes(manifest.version) && typeof manifest.software === 'boolean' && Array.isArray(manifest.owned) && Array.isArray(manifest.agents) && manifest.links && typeof manifest.links === 'object', 'Unsupported or malformed harness manifest');
  if (manifest.schema !== undefined) {
    assert(manifest.schema === 2 && Array.isArray(manifest.tools) && manifest.tools.length > 0 && new Set(manifest.tools).size === manifest.tools.length && manifest.generated && typeof manifest.generated === 'object' && !Array.isArray(manifest.generated), 'Malformed integration manifest');
    manifest.tools.forEach(tool);
  }
  return manifest;
}
function validateDraft(root: string, draft: any): asserts draft is Draft {
  assert(draft && typeof draft.software === 'boolean' && draft.context && draft.agents, 'Draft needs software, context, and agents');
  for (const field of ['domain', 'problem', 'audience', 'architecture', 'tooling', 'verification', 'uncertainties']) text(draft.context[field], `context.${field}`);
  assert(Array.isArray(draft.context.sources) && draft.context.sources.length <= 64, 'context.sources must contain at most 64 repository paths');
  for (const source of draft.context.sources) {
    const file = safe(root, text(source, 'source'));
    assert(exists(file) && fs.statSync(file).isFile() && !SECRET.test(source), `Invalid context evidence: ${source}`);
  }
  const required = draft.software ? ROLES : ['implementer'];
  for (const role of required) text(draft.agents[role], `agents.${role}`);
  for (const role of Object.keys(draft.agents)) assert((ROLES as readonly string[]).includes(role), `Unknown agent role: ${role}`);
}
function prepare(root: string) {
  const files = inventory(root);
  let remaining = 80000;
  const evidence: { path: string; excerpt: string }[] = [];
  for (const name of files.filter(name => /(?:^|\/)(?:readme[^/]*|package\.json|pyproject\.toml|Cargo\.toml|go\.mod|.*\.ya?ml)$/i.test(name)).slice(0, 30)) {
    const file = path.join(root, name);
    if (SECRET.test(name) || fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile() || remaining <= 0) continue;
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(6000, remaining));
    let bytes: number;
    try { bytes = fs.readSync(fd, buffer, 0, buffer.length, 0); } finally { fs.closeSync(fd); }
    const excerpt = buffer.subarray(0, bytes).toString('utf8');
    if (!excerpt.includes('\0')) { evidence.push({ path: name, excerpt }); remaining -= bytes; }
  }
  return { root, files, evidence, draftSchema: {
    software: 'boolean',
    context: { domain: 'string', problem: 'string', audience: 'string', architecture: 'string', tooling: 'string', verification: 'commands or explicit unknown', sources: ['repository-relative evidence paths'], uncertainties: 'string; explicitly state unknowns' },
    agents: Object.fromEntries(ROLES.map(role => [role, 'project-specific instructions; all five roles required for software']))
  } };
}
// A file name must not add lines to agent instructions. Escape control characters and code delimiters.
function label(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/[\u0000-\u001f\u007f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
// Agents do not need dependency or build folders in the layout, even when Git tracks them.
function indexFile(files: string[]): string {
  const links = files.filter(name => !excluded(name)).map(name => {
    const escaped = label(name);
    return `- [\`${escaped}\`](<${name.split('/').map(encodeURIComponent).join('/')}>)`;
  }).join('\n');
  return `# Project index\n\n${links}\n`;
}
// Root instructions stay small. The index is read on demand.
const ROUTER_RULE = 'A SPEC-100 router hook selects a model and an effort level for each turn. When it gives a route, pass that model and effort in the Agent tool call for the work of the turn.\n';
function managedSection(files: string[], agentsImport: boolean, shared = false, router = false): string {
  const folders = files.filter(name => /^[^/]+\/$/.test(name) && !excluded(name)).sort().map(name => `- \`${label(name)}\``).join('\n');
  const context = shared
    ? 'Before work, read harness/project-context.md, harness/learnings.md, and all three files in harness/rules/. Follow ASD-STE100 Simplified Technical English in applicable technical communication.\nUse the spec100-research, spec100-plan, spec100-iterate, spec100-implement, and spec100-check skills. If this tool does not discover skills, read the matching canonical file in harness/skills/.\nFor release notes, use the release-notes-project and release-notes-stakeholder skills in .agents/skills/.\nRequired independent agents, verification, risk, approval, and UAT gates still apply. Missing capabilities block implementation. Use one active writer per project.\n'
    : `${agentsImport ? '\n@AGENTS.md\n' : ''}\n@harness/project-context.md\n@harness/learnings.md\n@harness/rules/STE-100.md\n@harness/rules/YAGNI-KISS.md\n@harness/rules/atomic-operations.md\n\nUse /spec100:research, /spec100:plan, /spec100:iterate, /spec100:implement, and /spec100:check.\n${router ? ROUTER_RULE : ''}`;
  return `${BEGIN}\n# SPEC-100 agent harness\n\n${context}\nCanonical skills: harness/skills/. Topic artifacts: harness/thoughts/.\n\n## Project layout\n\nFind project files in ${INDEX} before you search. Read that file on demand; do not import it.\n\nTop-level folders:\n${folders}\n${END}`;
}
function withSection(previous: string, section: string): string {
  const start = previous.indexOf(BEGIN), end = previous.indexOf(END);
  assert((start === -1) === (end === -1) && (start === -1 || end > start), 'Malformed SPEC-100 root section');
  if (start === -1) return previous + (previous && !previous.endsWith('\n') ? '\n' : '') + '\n' + section + '\n';
  assert(previous.indexOf(BEGIN, start + BEGIN.length) === -1 && previous.indexOf(END, end + END.length) === -1, 'Duplicate SPEC-100 root sections');
  return previous.slice(0, start) + section + previous.slice(end + END.length);
}
function rootFiles(manifest: Manifest): string[] {
  const tools = manifestTools(manifest);
  return [...(tools.includes('claude') ? ['CLAUDE.md'] : []), ...(tools.some(name => name !== 'claude') ? ['AGENTS.md'] : [])];
}
function rootContent(root: string, name: string, files: string[], manifest: Manifest): string {
  const file = safe(root, name);
  return withSection(exists(file) ? fs.readFileSync(file, 'utf8') : '', managedSection(files, exists(path.join(root, 'AGENTS.md')) || rootFiles(manifest).includes('AGENTS.md'), name === 'AGENTS.md', manifest.router === true));
}
function refreshIndex(root: string): void {
  const manifest = installed(root), files = inventory(root);
  const entries: Entry[] = [];
  for (const name of rootFiles(manifest)) {
    const next = rootContent(root, name, files, manifest);
    if (!exists(safe(root, name)) || readText(safe(root, name)) !== eol(next)) entries.push({ path: name, content: next });
  }
  const next = indexFile(files);
  if (!exists(safe(root, INDEX)) || readText(safe(root, INDEX)) !== next) entries.push({ path: INDEX, content: next });
  if (entries.length) transaction(root, entries);
}
function projectContext(draft: Draft): string {
  return '# Project context\n\n' + Object.entries(draft.context).map(([key, value]) => `## ${key[0]!.toUpperCase() + key.slice(1)}\n\n${Array.isArray(value) ? value.map(item => '- ' + item).join('\n') || 'No project evidence yet; context is unknown.' : value}\n`).join('\n');
}
function agent(role: string, prompt: string, context: string): string {
  return `---\nname: spec100-${role}\ndescription: ${JSON.stringify(`Project-specific ${role} for ${context.replace(/\n/g, ' ').slice(0, 150)}`)}\n---\n\n# ${role}\n\n${prompt}\n\nRead harness/project-context.md, harness/learnings.md, and all harness/rules/ files.\nBefore executing, return five concise operational checkpoints: destination, reason, cost, next action, environment. Do not expose private reasoning. The parent records these in topic evidence.\n${role !== 'implementer' ? 'Remain read-only. Return findings/votes and checkpoints to the parent; do not edit files or delegate.' : 'Work only within the plan and assigned files. Do not create worktrees unless explicitly requested. Ask the parent before any high-risk action.'}\n`;
}
function pluginTemplates(): string {
  const candidates = [path.resolve(__dirname, 'templates'), path.resolve(__dirname, '../assets/templates'), path.resolve(__dirname, '../templates')];
  const dir = candidates.find(name => exists(path.join(name, 'protocol.md')));
  assert(dir, 'Setup templates unavailable. Use the complete spec100-setup skill or Claude plugin.');
  return dir;
}
function nativeAgent(role: string, host: Tool): string {
  const name = 'spec100-' + role;
  const instructions = `Read harness/subagents/${name}.md and follow its Markdown instructions. Read harness context, learnings, and all rules. ${role === 'implementer' ? 'Use only assigned files. Ask the parent before high-risk actions.' : 'Remain read-only. Do not edit files, run commands, or delegate.'} Return five operational checkpoints before work and return results to the parent.`;
  if (host === 'codex') return `name = ${JSON.stringify(name)}\ndescription = ${JSON.stringify(`Project-specific SPEC-100 ${role}`)}\ndeveloper_instructions = ${JSON.stringify(instructions)}\n${role === 'implementer' ? '' : '\n[features]\nshell_tool = false\napps = false\nplugins = false\n'}`;
  const tools = host === 'claude' ? (role === 'implementer' ? 'Read, Glob, Grep, Bash, Write, Edit' : 'Read, Glob, Grep') : JSON.stringify(role === 'implementer' ? ['view_file', 'grep_search', 'list_dir', 'run_command', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'] : ['view_file', 'grep_search', 'list_dir']);
  return `---\nname: ${name}\ndescription: Project-specific SPEC-100 ${role}\ntools: ${tools}\n${host === 'antigravity' ? 'mainAgent: false\nsubagent: true\n' : ''}---\n\n${instructions}\n`;
}
function skillWrapper(name: string): string {
  const description = name === 'check' ? 'Check SPEC-100 structure and workflow evidence without changing project files.' : `Use SPEC-100 to ${name} a project topic with its canonical project instructions.`;
  const instructions = name === 'check'
    ? 'Resolve the project root. Run node harness/.runtime/spec100.cjs check --json. Report failed check IDs, warnings, integration activation status, and incomplete workflow gates. Do not repair or approve automatically.'
    : `Read harness/skills/${name}.md and follow its instructions, including project customizations. Interpret the user request as a topic and its task; never treat user text as shell code. Read context, learnings, and rules before work.`;
  return `---\nname: spec100-${name}\ndescription: ${description}\n---\n\n${instructions}\n`;
}

function hookPath(host: Tool): string { return host === 'claude' ? '.claude/settings.json' : host === 'codex' ? '.codex/hooks.json' : '.agents/hooks.json'; }
const HOOK_EVENTS = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'];
function hookDefinitions(host: Tool, router = false): Record<string, any[]> {
  // The launcher has no project path, so a committed settings file works after a clone or a move.
  // It finds the runtime from the Claude project folder or the current folder. It contains no
  // $, %, !, backtick, or double quote, so cmd, PowerShell, and POSIX shells pass it unchanged.
  // When it cannot find the runtime, PreToolUse fails closed (exit 2) and other events exit 1.
  const starts = host === 'claude' ? 'process.env.CLAUDE_PROJECT_DIR,process.cwd()' : 'process.cwd()';
  const script = `(()=>{const p=require('path'),f=require('fs');for(const s of [${starts}]){let d=s;while(d){const r=p.join(d,'harness','.runtime','spec100.cjs');if(f.existsSync(r))return require(r).main(process.argv.slice(1));const n=p.dirname(d);d=n===d?'':n}}process.stderr.write('SPEC-100 runtime not found. Run the setup skill.');process.exitCode=process.argv.includes('PreToolUse')?2:1})()`;
  const command = `node -e "${script}" -- hook --tool ${host} --event `;
  return Object.fromEntries([...HOOK_EVENTS.map(event => [event, [{ ...(event === 'PreToolUse' || event === 'PostToolUse' ? { matcher: host === 'antigravity' ? '.*' : 'Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|apply_patch' } : {}), hooks: [{ type: 'command', command: command + event, timeout: 15 }] }]]),
    // The router calls a model once for each prompt, so its hook needs a longer limit than the classifier limit.
    ...(router && host === 'claude' ? [['UserPromptSubmit', [{ hooks: [{ type: 'command', command: command + 'UserPromptSubmit', timeout: 45 }] }]]] : [])]);
}
// Launchers from earlier versions. Setup replaces them, including launchers that name another project path.
const LEGACY_LAUNCHER = /^node -e "require\(Buffer\.from\('[A-Za-z0-9+/=]+','base64'\)\.toString\(\)\)\.main\(process\.argv\.slice\(1\)\)" -- hook --tool (claude|codex|antigravity) --event (?:SessionStart|PreToolUse|PostToolUse|Stop)$/;
function isHarnessHook(item: any, host: Tool): boolean {
  if (!Array.isArray(item?.hooks) || item.hooks.length !== 1 || typeof item.hooks[0]?.command !== 'string') return false;
  const command: string = item.hooks[0].command;
  const current = Object.values(hookDefinitions(host, true)).flatMap(definitions => definitions.map(item => item.hooks[0].command));
  return current.includes(command) || command.match(LEGACY_LAUNCHER)?.[1] === host || host === 'claude' && /^node "\$\{CLAUDE_PROJECT_DIR\}\/harness\/\.runtime\/spec100\.cjs" hook --event (SessionStart|PreToolUse|PostToolUse|Stop)$/.test(command);
}
function settings(root: string, host: Tool, router: boolean): any {
  const file = safe(root, hookPath(host));
  const result = exists(file) ? readJSON(file) : {};
  assert(result && typeof result === 'object' && !Array.isArray(result), `${host} settings must be a JSON object`);
  if (host === 'antigravity') {
    if (result.spec100 !== undefined) {
      assert(result.spec100 && typeof result.spec100 === 'object' && Object.values(result.spec100).filter(Array.isArray).flat().every((item: any) => isHarnessHook(item, host)), 'Unmanaged Antigravity spec100 hook collision');
    }
    result.spec100 = hookDefinitions(host);
    return result;
  }
  result.hooks ??= {};
  assert(typeof result.hooks === 'object' && !Array.isArray(result.hooks), `${host} hooks must be an object`);
  const wanted = hookDefinitions(host, router);
  // Visit every event that the harness can own, so that setup also removes a router hook that is now off.
  for (const event of Object.keys(hookDefinitions(host, true))) {
    const existing = result.hooks[event] ?? [];
    assert(Array.isArray(existing), `${host} hooks.${event} must be an array`);
    const merged = [...existing.filter((item: any) => !isHarnessHook(item, host)), ...(wanted[event] ?? [])];
    if (merged.length) result.hooks[event] = merged; else delete result.hooks[event];
  }
  return result;
}
function setup(root: string, draft: any, dryRun = false, requested: Tool[] = [], routerOption?: string): any {
  assert(!exists(safe(root, JOURNAL)), 'Interrupted installation detected. Run runtime recover first.');
  validateDraft(root, draft);
  const old = exists(safe(root, 'harness/.runtime/manifest.json')) ? installed(root) : undefined;
  if (old) assert(old.software === draft.software, 'Project type changed; preserve the existing harness and migrate explicitly.');
  const tools = [...new Set([...(old ? manifestTools(old) : []), ...(requested.length ? requested : old ? [] : ['claude'] as Tool[])])].sort() as Tool[];
  assert(routerOption === undefined || routerOption === 'on' || routerOption === 'off', '--router must be on or off');
  // Without the flag, setup keeps the current router state. A new installation has no router.
  const router = routerOption === undefined ? old?.router === true : routerOption === 'on';
  assert(!router || tools.includes('claude'), 'The router needs the Claude integration. Add --tool claude.');
  const templates = pluginTemplates(), legacy: Record<string, string> = readJSON(path.join(templates, 'legacy-v1.json'));
  const entries: Entry[] = [], generated = { ...old?.generated };
  const owned = new Set(old?.owned ?? []), links = { ...old?.links };
  const merged = new Set(['CLAUDE.md', 'AGENTS.md', INDEX, ...tools.filter(name => name !== 'generic').map(hookPath)]);
  const migrations: string[] = [];
  const put = (relative: string, content: string, preserve = false, native = false) => {
    safe(root, path.posix.dirname(relative) === '.' ? relative + '.validation' : path.posix.dirname(relative));
    const file = path.join(root, relative);
    if (exists(file)) {
      if (fs.lstatSync(file).isSymbolicLink()) {
        assert(old?.links[relative] && path.normalize(fs.readlinkSync(file)) === path.normalize(old.links[relative]), `Unmanaged or modified link collision: ${relative}`);
      } else {
        safe(root, relative);
        const bootstrap = /^\.(?:agents|claude)\/skills\/(?:spec100-setup|release-notes-(?:project|stakeholder))\//.test(relative) && readText(file) === eol(content);
        assert(old?.owned.includes(relative) || merged.has(relative) || bootstrap, `Unmanaged file collision: ${relative}`);
        assert(preserve || !old?.generated?.[relative] || textDigest(file) === old.generated[relative], `Modified generated file: ${relative}. Preserve its changes before setup.`);
        if (preserve) {
          const previous = readText(file), key = relative.replace(/^harness\//, '');
          if (old && !old.schema && legacy[key] && (previous === legacy[key] || previous === legacy[key].replace(/(description:.*\n)/, '$1disable-model-invocation: true\n'))) {
            if (previous !== eol(content)) { entries.push({ path: relative, content }); migrations.push(relative); }
          } else {
            if (old && !old.schema && /^harness\/(?:skills|rules)\//.test(relative) && tools.some(name => name !== 'claude') && /(?:\bClaude(?: Code)?\b|CLAUDE_|\/spec100:|native Claude|relative symlinks)/.test(previous)) {
              throw new Error(`Customized legacy instructions need migration: ${relative}. Update the tool-specific wording without removing custom instructions, then retry. No files were written.`);
            }
            return;
          }
          owned.add(relative); return;
        }
      }
    }
    // Native clients can protect installed skill assets. Adopt identical files without rewriting them.
    // A CRLF checkout of an identical file is also identical.
    if (!exists(file) || fs.lstatSync(file).isSymbolicLink() || readText(file) !== eol(content)) entries.push({ path: relative, content });
    owned.add(relative);
    if (native) generated[relative] = digest(textBytes(Buffer.from(content)));
    delete links[relative];
  };
  put('harness/project-context.md', projectContext(draft), true);
  put('harness/learnings.md', '# Operational learnings\n\nAppend entries through the harness runtime. Preserve all previous entries.\n', true);
  for (const rule of ['STE-100', 'YAGNI-KISS', 'atomic-operations']) put(`harness/rules/${rule}.md`, fs.readFileSync(path.join(templates, 'rules', rule + '.md'), 'utf8'), true);
  const roles = draft.software ? [...ROLES] : ['implementer'];
  for (const role of roles) put(`harness/subagents/spec100-${role}.md`, agent(role, draft.agents[role]!, draft.context.domain), true);
  for (const skill of SKILLS) put(`harness/skills/${skill}.md`, fs.readFileSync(path.join(templates, 'skills', skill + '.md'), 'utf8'), true);
  put('harness/.runtime/spec100.cjs', fs.readFileSync(__filename, 'utf8'));
  const copyTemplates = (dir: string, relative = '', destination = 'harness/.runtime/templates/', native = false) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = relative + item.name;
      if (item.isDirectory()) copyTemplates(path.join(dir, item.name), name + '/', destination, native);
      else put(destination + name, fs.readFileSync(path.join(dir, item.name), 'utf8'), false, native);
    }
  };
  copyTemplates(templates);
  put('harness/.runtime/protocol.md', fs.readFileSync(path.join(templates, 'protocol.md'), 'utf8'));
  put('harness/.runtime/learnings-prefix.json', json({ content: exists(safe(root, 'harness/learnings.md')) ? readText(safe(root, 'harness/learnings.md')) : entries.find(e => e.path === 'harness/learnings.md')!.content }), true);
  const shared = tools.some(host => host !== 'claude');
  for (const host of tools) {
    if (host === 'generic') continue;
    for (const role of roles) put(`${host === 'claude' ? '.claude' : host === 'codex' ? '.codex' : '.agents'}/agents/spec100-${role}.${host === 'codex' ? 'toml' : 'md'}`, nativeAgent(role, host), false, true);
    put(hookPath(host), json(settings(root, host, router)));
  }
  for (const dir of [...(tools.includes('claude') ? ['.claude'] : []), ...(shared ? ['.agents'] : [])]) {
    for (const skill of ['check', ...SKILLS]) put(`${dir}/skills/spec100-${skill}/SKILL.md`, skillWrapper(skill), false, true);
    const destination = `${dir}/skills/spec100-setup/`;
    put(destination + 'SKILL.md', fs.readFileSync(path.join(templates, 'setup.md'), 'utf8'), false, true);
    put(destination + 'scripts/spec100.cjs', fs.readFileSync(__filename, 'utf8'), false, true);
    copyTemplates(templates, '', destination + 'assets/templates/', true);
    for (const name of NOTES) {
      put(`${dir}/skills/${name}/SKILL.md`, fs.readFileSync(path.join(templates, 'release-notes', name + '.md'), 'utf8'), false, true);
      put(`${dir}/skills/${name}/scripts/release-notes.cjs`, fs.readFileSync(path.join(templates, 'release-notes', 'release-notes.cjs'), 'utf8'), false, true);
    }
  }
  const manifest: Manifest = { version: VERSION, schema: 2, tools, software: draft.software, agents: roles, owned: [], links, generated, ...(router ? { router } : {}) };
  for (const name of ['harness/.runtime/manifest.json', INDEX, ...rootFiles(manifest)]) owned.add(name);
  manifest.owned = [...owned].sort();
  put('harness/.runtime/manifest.json', json(manifest));
  const files = new Set(inventory(root));
  for (const entry of [...entries, ...manifest.owned.map(name => ({ path: name })), { path: 'harness/thoughts/' }]) {
    files.add(entry.path);
    let parent = path.posix.dirname(entry.path.replace(/\/$/, ''));
    while (parent !== '.') { files.add(parent + '/'); parent = path.posix.dirname(parent); }
  }
  put(INDEX, indexFile([...files].sort()));
  for (const name of rootFiles(manifest)) put(name, rootContent(root, name, [...files].sort(), manifest));
  if (!dryRun) transaction(root, entries, ['harness/thoughts']);
  return { version: VERSION, dryRun, tools, router, migrations, files: entries.map(e => e.path), commands: { claude: tools.includes('claude') ? [...['setup', 'check', ...SKILLS].map(name => '/spec100:' + name), ...NOTES.map(name => '/' + name)] : [], portable: shared ? [...['setup', 'check', ...SKILLS].map(name => 'spec100-' + name), ...NOTES] : [] }, activation: 'unverified: inspect native hooks and agents in the active tool before implementation' };
}

type Finding = { id: string; description: string; severity: string; votes: { verifier: string; verdict: 'confirm' | 'dismiss'; reason: string }[] };
type Approval = { userResponse: string; reason: string };
// accepted: unresolved (confirmed or disputed) low findings of this round that the user accepted as follow-ups at the review limit.
type Review = { fingerprint: string; planHash: string; reviewers: { id: string; role: string; findings: Finding[] }[]; at: string; accepted?: { findings: string[]; at: string; data: Approval } };
type Evidence = { fingerprint: string; planHash: string; at: string; data: any };
// extensions: extra review rounds that the user approved after the default limit was used.
type Run = { version: 1; tool?: Tool; topic: string; plan: string; planHash: string; baseline: Record<string, string>; rounds: Review[]; evidence: Record<string, Evidence>; started: string; status: 'active' | 'complete' | 'blocked'; session?: string; extensions?: { rounds: number; at: string; data: Approval }[]; completion?: { at: string; fingerprint: string; planHash: string; evidenceHash: string } };
// The default review limit. The user can approve more rounds with `workflow extend`.
const REVIEW_ROUNDS = 3;
function reviewLimit(run: Run): number { return REVIEW_ROUNDS + (run.extensions ?? []).reduce((sum, extension) => sum + extension.rounds, 0); }
// A finding is cleared when both verifiers dismiss it, or when the user accepted it as a follow-up.
function cleared(round: Review, finding: Finding): boolean {
  return (finding.votes.length === 2 && finding.votes.every(vote => vote.verdict === 'dismiss')) || !!round.accepted?.findings.includes(finding.id);
}
function roundClean(round: Review | undefined): boolean { return !!round && round.reviewers.every(reviewer => reviewer.findings.every(finding => cleared(round, finding))); }
const HIGH_RISK_PATH = /(?:^|\/)(?:auth(?:entication|orization)?|security|migrations?|production|prod|terraform|infra(?:structure)?)(?:[/.\-_]|$)|(?:^|\/)\.github\/workflows\//i;
// One CLI invocation sees a single code state; its own writes affect excluded evidence/index files.
const snapshotCache = new Map<string, Record<string, string>>();
const CAPABILITY_FILE = /^(?:AGENTS\.md|CLAUDE\.md|\.(?:claude|codex|agents)\/|harness\/(?:\.runtime|rules|skills|subagents)\/)/;
// Windows has no POSIX executable bit. Use the Git index mode so that fingerprints match macOS and Linux checkouts.
function indexExecutables(root: string): Set<string> {
  const result = spawnSync('git', ['-C', root, 'ls-files', '-s', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) return new Set();
  return new Set(result.stdout.split('\0').filter(entry => entry.startsWith('100755 ')).map(entry => entry.slice(entry.indexOf('\t') + 1)));
}
function snapshotOf(root: string, names: string[]): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const executables = process.platform === 'win32' ? indexExecutables(root) : undefined;
  for (const name of names) {
    if (name.endsWith('/') || name.startsWith('harness/thoughts/') || name === INDEX || name === 'harness/learnings.md' || name === 'harness/.runtime/learnings-prefix.json') continue;
    const file = path.join(root, name), st = fs.lstatSync(file);
    if (st.isSymbolicLink()) snapshot[name] = digest('link:' + fs.readlinkSync(file));
    else if (st.isFile()) {
      let value = fs.readFileSync(file);
      // Layout refreshes are bookkeeping. Policy text and user instructions remain part of the fingerprint.
      if (name === 'CLAUDE.md' || name === 'AGENTS.md') value = Buffer.from(value.toString('utf8').replace(/(<!-- spec100:begin -->[\s\S]*?)\r?\n## Project layout\r?\n[\s\S]*?(<!-- spec100:end -->)/, '$1\n$2'));
      const executable = executables ? (executables.has(name) ? 0o100 : 0) : st.mode & 0o100;
      snapshot[name] = digest(Buffer.concat([Buffer.from(`file:${executable}:`), textBytes(value)]));
    }
  }
  return snapshot;
}
function projectSnapshot(root: string): Record<string, string> {
  if (!snapshotCache.has(root)) snapshotCache.set(root, snapshotOf(root, inventory(root)));
  return snapshotCache.get(root)!;
}
function fingerprint(root: string): string { return digest(JSON.stringify(projectSnapshot(root))); }
function capabilitiesFingerprint(root: string): string {
  // Hash only the instruction files unless the full snapshot already exists. The value is the same either way.
  const snapshot = snapshotCache.get(root) ?? snapshotOf(root, inventory(root).filter(name => CAPABILITY_FILE.test(name)));
  return digest(JSON.stringify(Object.entries(snapshot).filter(([name]) => CAPABILITY_FILE.test(name))));
}
function capabilitiesCurrent(root: string, run: Run): boolean {
  const evidence = run.evidence.capabilities;
  return !!evidence && evidence.fingerprint === capabilitiesFingerprint(root) && evidence.planHash === planHash(root, run);
}
function runPath(root: string, topic: string): string { return safe(root, `harness/thoughts/${slug(topic)}/run.json`); }
function loadRun(root: string, topic: string): Run {
  installed(root);
  const file = runPath(root, topic);
  assert(exists(file), `No implementation run for ${topic}`);
  const relative = `harness/thoughts/${topic}/run.json`;
  let run: any;
  try { run = readJSON(file); } catch (error: any) { throw new Error(`Malformed workflow record ${relative}: ${error.message}`); }
  assert(run && run.version === 1 && run.topic === topic && Array.isArray(run.rounds) && run.evidence && run.baseline && typeof run.plan === 'string', `Malformed workflow record ${relative}`);
  safe(root, run.plan);
  return run;
}
function saveRun(root: string, run: Run): void { atomic(runPath(root, run.topic), json(run)); refreshIndex(root); }
// A moved or deleted plan is a changed plan. It makes plan-bound evidence stale and does not stop the hooks.
function planHash(root: string, run: Run): string {
  const file = safe(root, run.plan);
  return exists(file) ? textDigest(file) : 'missing';
}
function current(root: string, run: Run, evidence: { fingerprint: string; planHash: string } | undefined): boolean {
  return !!evidence && evidence.fingerprint === fingerprint(root) && evidence.planHash === planHash(root, run);
}
function changedFiles(root: string, run: Run): string[] {
  const now = projectSnapshot(root);
  return [...new Set([...Object.keys(now), ...Object.keys(run.baseline)])].filter(name => now[name] !== run.baseline[name]).sort();
}
function riskLevel(root: string, run: Run): 'low' | 'medium' | 'high' {
  if (changedFiles(root, run).some(name => HIGH_RISK_PATH.test(name))) return 'high';
  const assessment = run.evidence.risk;
  if (!assessment || assessment.planHash !== planHash(root, run)) return 'high';
  // A high assessment stays high. A lower assessment must cover the exact changes.
  if (assessment.data.level === 'high') return 'high';
  return current(root, run, assessment) ? assessment.data.level : 'high';
}
function runChecks(root: string, run: Run): { id: string; ok: boolean; remediation: string }[] {
  const manifest = installed(root);
  const checks: { id: string; ok: boolean; remediation: string }[] = [];
  const add = (id: string, ok: boolean, remediation: string) => checks.push({ id, ok, remediation: ok ? '' : remediation });
  add('workflow.plan', planHash(root, run) === run.planHash, 'Plan changed; obtain approval for the revised plan and refresh affected evidence.');
  const risk = run.evidence.risk;
  add('workflow.risk', current(root, run, risk), 'Record a risk assessment against the current changes.');
  const approval = run.evidence.approval;
  add('workflow.approval', riskLevel(root, run) !== 'high' || current(root, run, approval), 'Obtain explicit human approval in the active conversation for these high-risk changes.');
  if (run.tool) {
    const caps = run.evidence.capabilities;
    add('workflow.capabilities', capabilitiesCurrent(root, run) && caps!.data.tool === run.tool && caps!.data.hooksActive === true && (!manifest.software || caps!.data.independentAgents === true), 'Confirm active trusted hooks and required independent agents in the selected tool; record capabilities evidence. Missing capabilities block implementation.');
  }
  const points = run.evidence.checkpoints;
  const participantIds = new Set(run.rounds.flatMap(round => round.reviewers.flatMap(reviewer => [reviewer.id, ...reviewer.findings.flatMap(finding => finding.votes.map(vote => vote.verifier))])));
  const loggedIds = new Set(points?.data.agents.map((agent: any) => agent.id) ?? []);
  add('workflow.checkpoints', !!points && points.planHash === planHash(root, run) && [...participantIds].every(id => loggedIds.has(id)), 'Record five operational checkpoints for each participating agent, including all reviewers and verifiers.');
  if (manifest.software) {
    add('workflow.preflight', !!run.evidence.preflight && run.evidence.preflight.fingerprint === digest(JSON.stringify(run.baseline)) && run.evidence.preflight.data.passed === true, 'Record successful pre-implementation baseline verification.');
    add('workflow.verification', current(root, run, run.evidence.verification) && run.evidence.verification!.data.passed === true, 'Run verification commands and record successful results for the current changes.');
    const last = run.rounds.at(-1);
    const limit = reviewLimit(run);
    add('workflow.review', run.rounds.length > 0 && run.rounds.length <= limit && current(root, run, last) && roundClean(last), run.rounds.length >= limit ? 'Review limit reached. Ask the user to approve more rounds (workflow extend) or to accept unresolved low findings as follow-ups (workflow accept); otherwise provide a blocked handoff.' : 'Complete independent code/security review and resolve or unanimously dismiss all findings.');
    const uat = run.evidence.uat;
    let validUat = current(root, run, uat);
    if (validUat && uat!.data.applicable) validUat = uat!.data.screenshots.every((image: any) => {
      try { return digest(fs.readFileSync(safe(root, image.path))) === image.hash; } catch { return false; }
    });
    add('workflow.uat', validUat, 'Record applicable UAT with screenshot attachments, or an explicit reason it is inapplicable.');
    add('workflow.rollback', current(root, run, run.evidence.rollback), 'Record detection signals and concrete rollback steps.');
  }
  return checks;
}
function workflowStart(root: string, topic: string, plan?: string, session?: string, selected?: Tool): any {
  const manifest = installed(root), tools = manifestTools(manifest);
  assert(selected || tools.length === 1, 'Select the active tool with --tool for this multi-tool harness.');
  const host = selected ?? tools[0]!;
  assert(tools.includes(host), `Tool ${host} is not installed. Add it through setup first.`);
  const location = runPath(root, topic);
  assert(!exists(location), 'A run already exists for this topic. Resume it; do not reset the review cap.');
  const candidates = inventory(root).filter(name => name.startsWith(`harness/thoughts/${topic}/plan_`) && name.endsWith('.md'));
  if (!plan) { assert(candidates.length === 1, 'Specify exactly one plan with --plan; no unique plan was found.'); plan = candidates[0]!; }
  assert(plan.startsWith(`harness/thoughts/${topic}/plan_`) && plan.endsWith('.md'), 'Plan must be a plan artifact in this topic');
  text(fs.readFileSync(safe(root, plan), 'utf8'), 'plan');
  const run: Run = { version: 1, tool: host, topic, plan, planHash: digest(fs.readFileSync(safe(root, plan))), baseline: projectSnapshot(root), rounds: [], evidence: {}, started: new Date().toISOString(), status: 'active', ...(session ? { session } : {}) };
  saveRun(root, run);
  return run;
}
function validateReview(data: any): void {
  assert(Array.isArray(data.reviewers) && data.reviewers.length === 2, 'A review needs exactly two independent reviewers');
  assert(new Set(data.reviewers.map((r: any) => text(r.id, 'reviewer id'))).size === 2, 'Reviewer identities must be distinct');
  assert(data.reviewers.some((r: any) => r.role === 'code-reviewer') && data.reviewers.some((r: any) => r.role === 'security-reviewer'), 'Both code and security reviews are required');
  const ids = new Set<string>();
  for (const reviewer of data.reviewers) {
    assert(Array.isArray(reviewer.findings), 'reviewer.findings must be an array');
    for (const finding of reviewer.findings) {
      text(finding.id, 'finding id'); text(finding.description, 'finding description');
      assert(['low', 'medium', 'high', 'critical'].includes(finding.severity), 'Invalid finding severity');
      assert(!ids.has(finding.id), 'Finding IDs must be unique within the round'); ids.add(finding.id);
      assert(Array.isArray(finding.votes) && finding.votes.length === 2, 'Every finding requires two verifier votes');
      const verifiers = new Set<string>();
      for (const vote of finding.votes) {
        text(vote.verifier, 'verifier identity'); text(vote.reason, 'vote reason');
        assert(!data.reviewers.some((r: any) => r.id === vote.verifier), 'Verifiers must be independent of reviewers');
        assert(!verifiers.has(vote.verifier), 'Verifier identities must be distinct'); verifiers.add(vote.verifier);
        assert(['confirm', 'dismiss'].includes(vote.verdict), 'Vote must confirm or dismiss');
      }
    }
  }
}
function record(root: string, topic: string, kind: string, data: any): Run {
  const run = loadRun(root, topic);
  assert(run.status !== 'blocked', 'Run is blocked at the review limit. Ask the user to approve more rounds (workflow extend) or to accept unresolved low findings (workflow accept). The review count cannot be reset.');
  assert(data && typeof data === 'object' && !Array.isArray(data), 'Evidence must be a JSON object');
  if (kind === 'capabilities') {
    assert(tool(data.tool) === (run.tool ?? 'claude'), 'Capability evidence must identify the run tool');
    assert(['app', 'cli', 'ide', 'other'].includes(data.surface), 'Capability surface must be app, cli, ide, or other');
    assert(typeof data.independentAgents === 'boolean' && typeof data.hooksActive === 'boolean', 'Capabilities require independentAgents and hooksActive booleans');
    text(data.reason, 'actual capability verification');
    assert(!(data.tool === 'antigravity' && data.surface === 'ide' && data.independentAgents), 'Antigravity IDE custom subagents are unverified. Record independentAgents: false and provide a blocked handoff.');
    assert(!(data.tool === 'generic' && data.hooksActive), 'The generic integration has no native hooks. Use a verified native integration for implementation.');
  } else if (kind === 'risk') {
    assert(['low', 'medium', 'high'].includes(data.level), 'Risk must be low, medium, or high');
    text(data.reason, 'risk reason');
    assert(data.level === 'high' || !changedFiles(root, run).some(name => HIGH_RISK_PATH.test(name)), 'Deterministic high-risk paths cannot be downgraded');
  } else if (kind === 'preflight' || kind === 'verification') {
    assert(typeof data.passed === 'boolean' && Array.isArray(data.commands) && data.commands.length > 0, 'Verification needs passed and commands');
    for (const command of data.commands) { text(command.command, 'command'); text(command.output, 'command output'); assert(Number.isInteger(command.exitCode), 'Command requires an exitCode'); }
    assert(!data.passed || data.commands.every((cmd: any) => cmd.exitCode === 0), 'Failed commands cannot be recorded as passing');
    if (kind === 'preflight') assert(run.rounds.length === 0 && changedFiles(root, run).length === 0, 'Preflight must precede implementation changes and reviews');
  } else if (kind === 'review') {
    assert(run.rounds.length < reviewLimit(run), `The review limit of ${reviewLimit(run)} rounds is reached. Ask the user to approve more rounds with workflow extend.`);
    validateReview(data);
    run.rounds.push({ fingerprint: fingerprint(root), planHash: planHash(root, run), at: new Date().toISOString(), reviewers: data.reviewers });
    if (run.rounds.length === reviewLimit(run) && !roundClean(run.rounds.at(-1))) run.status = 'blocked';
  } else if (kind === 'uat') {
    assert(typeof data.applicable === 'boolean', 'UAT needs applicable: true or false');
    if (!data.applicable) text(data.reason, 'explicit UAT inapplicability reason');
    else {
      text(data.scenario, 'UAT scenario'); assert(data.passed === true, 'UAT must pass');
      assert(Array.isArray(data.screenshots) && data.screenshots.length > 0, 'Applicable UAT requires screenshots');
      data = { ...data, screenshots: data.screenshots.map((name: string) => {
        text(name, 'screenshot path');
        assert(name.startsWith(`harness/thoughts/${topic}/`), 'Screenshot must be stored in this topic');
        const bytes = fs.readFileSync(safe(root, name));
        assert((bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.length > 24) || (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.length > 20) || (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.length > 20), 'Screenshot must be a nonempty PNG, JPEG, or WebP image');
        return { path: name, hash: digest(bytes) };
      }) };
    }
  } else if (kind === 'rollback') { text(data.detection, 'detection signals'); text(data.steps, 'rollback steps'); }
  else if (kind === 'checkpoints') {
    assert(Array.isArray(data.agents) && data.agents.length > 0, 'Checkpoints require participating agents');
    for (const agent of data.agents) for (const key of ['id', 'destination', 'reason', 'cost', 'nextAction', 'environment']) text(agent[key], `checkpoint ${key}`);
    const previous = run.evidence.checkpoints;
    if (previous) data = { agents: [...new Map([...previous.data.agents, ...data.agents].map((agent: any) => [agent.id, agent])).values()] };
  } else throw new Error(`Unknown evidence kind: ${kind}`);
  if (kind !== 'review') run.evidence[kind] = { fingerprint: kind === 'capabilities' ? capabilitiesFingerprint(root) : fingerprint(root), planHash: planHash(root, run), at: new Date().toISOString(), data };
  run.planHash = planHash(root, run);
  if (run.status !== 'blocked') run.status = 'active';
  saveRun(root, run);
  return run;
}
function approve(root: string, topic: string, data: any): Run {
  const run = loadRun(root, topic);
  assert(run.status !== 'blocked', 'A blocked run cannot be approved');
  text(data?.userResponse, 'explicit human approval response'); text(data?.reason, 'approval reason');
  run.evidence.approval = { fingerprint: fingerprint(root), planHash: planHash(root, run), at: new Date().toISOString(), data };
  run.planHash = planHash(root, run);
  saveRun(root, run);
  return run;
}
function approval(data: any, label: string): Approval {
  return { userResponse: text(data?.userResponse, 'explicit human approval response'), reason: text(data?.reason, label) };
}
// Adds review rounds after the limit is used. The user decides in chat; the hook asks for permission.
function extend(root: string, topic: string, data: any): Run {
  const run = loadRun(root, topic);
  assert(run.status !== 'complete', 'A completed run cannot be extended');
  const decided = approval(data, 'extension reason');
  const rounds = data.rounds ?? 1;
  assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 3, 'An extension adds 1 to 3 review rounds');
  assert(run.rounds.length >= reviewLimit(run), 'Extend the review limit only after all allowed rounds are used');
  (run.extensions ??= []).push({ rounds, at: new Date().toISOString(), data: decided });
  if (run.status === 'blocked') run.status = 'active';
  saveRun(root, run);
  return run;
}
// Accepts unresolved (confirmed or disputed) low findings of the last round as recorded follow-ups. Only at the review limit.
function accept(root: string, topic: string, data: any): Run {
  const run = loadRun(root, topic);
  assert(run.status !== 'complete', 'A completed run cannot accept findings');
  const decided = approval(data, 'acceptance reason');
  assert(Array.isArray(data.findings) && data.findings.length > 0, 'Name the low findings to accept');
  assert(run.rounds.length >= reviewLimit(run), 'Accept findings only at the review limit; fix them in another round first');
  const last = run.rounds.at(-1)!;
  assert(!last.accepted, 'Findings of this round were already accepted; accept all of them in one call');
  const findings = last.reviewers.flatMap(reviewer => reviewer.findings);
  for (const id of data.findings) {
    const finding = findings.find(item => item.id === id);
    assert(finding, `Finding ${id} is not in the last review round`);
    assert(finding.severity === 'low', `Only low findings can be accepted; ${id} is ${finding.severity}`);
    assert(!cleared(last, finding), `Finding ${id} is already cleared`);
  }
  last.accepted = { findings: [...new Set<string>(data.findings)], at: new Date().toISOString(), data: decided };
  if (run.status === 'blocked' && roundClean(last)) run.status = 'active';
  saveRun(root, run);
  return run;
}
function workflowStatus(root: string, topic: string, finalize = false): any {
  const run = loadRun(root, topic);
  const checks = runChecks(root, run);
  const ok = run.status !== 'blocked' && checks.every(check => check.ok);
  if (finalize) {
    assert(ok, 'Workflow gates are incomplete. Inspect workflow status.');
    run.status = 'complete';
    run.completion = { at: new Date().toISOString(), fingerprint: fingerprint(root), planHash: planHash(root, run), evidenceHash: evidenceHash(run) };
    saveRun(root, run);
  }
  const reviewFailed = checks.find(check => check.id === 'workflow.review')?.ok === false;
  const unavailable = run.evidence.capabilities && (run.evidence.capabilities.data.hooksActive !== true || installed(root).software && run.evidence.capabilities.data.independentAgents !== true);
  const status = !ok && (run.rounds.length >= reviewLimit(run) && reviewFailed || unavailable) ? 'blocked' : !ok && run.status === 'complete' ? 'stale' : run.status;
  return { topic, status, risk: riskLevel(root, run), rounds: run.rounds.length, ok, checks, changedFiles: changedFiles(root, run) };
}
// Runs without extensions keep the same hash as before extensions existed.
function evidenceHash(run: Run): string { return digest(JSON.stringify({ rounds: run.rounds, evidence: run.evidence, planHash: run.planHash, ...(run.extensions ? { extensions: run.extensions } : {}) })); }
function allRuns(root: string): Run[] {
  // A directory read is enough. The runtime creates runs only in topic folders with valid names.
  const dir = safe(root, 'harness/thoughts');
  if (!exists(dir) || !fs.lstatSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(item => item.isDirectory() && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name) && item.name.length <= 80)
    .filter(item => { const file = path.join(dir, item.name, 'run.json'); return exists(file) && fs.lstatSync(file).isFile(); })
    .map(item => item.name).sort().map(topic => loadRun(root, topic));
}
function historical(run: Run, runs: Run[]): boolean {
  return run.status === 'complete' && !!run.completion && runs.some(other => other.topic !== run.topic && other.started > run.completion!.at);
}
function artifact(root: string, kind: string, topic: string, name: string, content: string): any {
  installed(root); slug(topic); slug(name);
  assert(kind === 'research' || kind === 'plan', 'Artifact kind must be research or plan');
  text(content, 'artifact content');
  const relative = `harness/thoughts/${topic}/${kind}_${name}.md`;
  const file = safe(root, relative);
  const entries: Entry[] = [];
  if (exists(file)) {
    const revisions = safe(root, `harness/thoughts/${topic}/revisions`);
    const revision = `${kind}_${name}_${Date.now()}_${randomUUID()}.md`;
    entries.push({ path: path.posix.join(`harness/thoughts/${topic}/revisions`, revision), content: fs.readFileSync(file, 'utf8') });
    void revisions;
  }
  entries.push({ path: relative, content });
  transaction(root, entries); refreshIndex(root);
  return { path: relative };
}
function learn(root: string, entry: string): any {
  installed(root); text(entry, 'learning');
  const file = safe(root, 'harness/learnings.md');
  const checkpoint = safe(root, 'harness/.runtime/learnings-prefix.json');
  const previous = readJSON(checkpoint).content;
  const content = readText(file);
  assert(typeof previous === 'string' && content.startsWith(eol(previous)), 'Append-only learning history was modified. Restore it before appending.');
  const next = content + `\n## ${new Date().toISOString()}\n\n${entry.trim()}\n`;
  transaction(root, [{ path: 'harness/learnings.md', content: next }, { path: 'harness/.runtime/learnings-prefix.json', content: json({ content: next }) }]);
  return { appended: true };
}

function compliance(root: string, selected: Tool[] = []): any {
  const checks: { id: string; ok: boolean; remediation: string }[] = [];
  const add = (id: string, test: () => boolean, remediation: string) => {
    try { const ok = test(); checks.push({ id, ok, remediation: ok ? '' : remediation }); }
    catch (e: any) { checks.push({ id, ok: false, remediation: `${remediation} (${e.message})` }); }
  };
  add('installation.journal', () => !exists(safe(root, JOURNAL)), 'Recover the interrupted installation.');
  let manifest: Manifest;
  try { manifest = installed(root); }
  catch (e: any) { checks.push({ id: 'installation.manifest', ok: false, remediation: e.message }); return { ok: false, checks }; }
  const tools = selected.length ? selected : manifestTools(manifest);
  for (const host of tools) assert(manifestTools(manifest).includes(host), `Tool ${host} is not installed.`);
  const relevant = (name: string) => name.startsWith('.claude/') || name === 'CLAUDE.md' ? tools.includes('claude') : name.startsWith('.codex/') ? tools.includes('codex') : name === '.agents/hooks.json' || name.startsWith('.agents/agents/') ? tools.includes('antigravity') : name.startsWith('.agents/') || name === 'AGENTS.md' ? tools.some(host => host !== 'claude') : true;
  for (const relative of manifest.owned.filter(relevant)) add('file.' + relative, () => {
    const file = safe(root, relative);
    return exists(file) && fs.statSync(file).isFile() && fs.statSync(file).size > 0;
  }, `Restore ${relative}.`);
  add('structure.required', () => {
    const required = ['harness/project-context.md', 'harness/learnings.md', ...['STE-100', 'YAGNI-KISS', 'atomic-operations'].map(name => `harness/rules/${name}.md`), ...SKILLS.map(name => `harness/skills/${name}.md`)];
    return required.every(name => manifest.owned.includes(name) && exists(safe(root, name))) && (manifest.software ? ROLES : ['implementer']).every(role => manifest.agents.includes(role));
  }, 'Restore the mandatory SPEC-100 files and agents.');
  add('structure.thoughts', () => fs.statSync(safe(root, 'harness/thoughts')).isDirectory(), 'Restore the thoughts directory.');
  for (const [relative, target] of Object.entries(manifest.links).filter(([relative]) => relevant(relative))) add('link.' + relative, () => {
    safe(root, path.posix.dirname(relative));
    const file = path.join(root, relative);
    return exists(file) && fs.lstatSync(file).isSymbolicLink() && path.normalize(fs.readlinkSync(file)) === path.normalize(target) && exists(path.resolve(path.dirname(file), target));
  }, `Restore relative symlink ${relative}.`);
  const frontmatter = (relative: string, name: string): string => {
    const body = fs.readFileSync(safe(root, relative), 'utf8');
    const header = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    assert(header && new RegExp(`^name: *${name} *$`, 'm').test(header) && /^description: *\S.*$/m.test(header), `Missing name/description frontmatter: ${relative}`);
    return header;
  };
  for (const skill of SKILLS) add('native.skill.' + skill, () => !!frontmatter(`harness/skills/${skill}.md`, 'spec100-' + skill), 'Restore the canonical skill name and description.');
  for (const role of manifest.agents) add('native.agent.' + role, () => !!frontmatter(`harness/subagents/spec100-${role}.md`, 'spec100-' + role), 'Restore the canonical agent instructions.');
  for (const [relative, hash] of Object.entries(manifest.generated ?? {}).filter(([relative]) => relevant(relative))) add('integration.file.' + relative, () => textDigest(safe(root, relative)) === hash, `Restore the generated wrapper ${relative}; customize its canonical harness file instead.`);
  const integrations: any[] = [];
  for (const host of tools) {
    if (host === 'generic') {
      integrations.push({ tool: host, configured: true, activation: 'unsupported', limitations: ['No native hook adapter. Research, planning, and checks are available; implementation gates remain required.'] });
      continue;
    }
    let configured = false;
    add('integration.' + host + '.hooks', () => {
      const config = readJSON(safe(root, hookPath(host)));
      const groups = host === 'antigravity' ? config.spec100 : config.hooks;
      configured = config.disableAllHooks !== true && groups?.enabled !== false && Object.entries(hookDefinitions(host, manifest.router === true)).every(([event, definitions]) => Array.isArray(groups?.[event]) && groups[event].some((item: any) => isHarnessHook(item, host) && item.matcher === definitions[0].matcher && item.hooks[0].type === 'command' && item.hooks[0].command === definitions[0].hooks[0].command && item.hooks[0].async !== true && item.hooks[0].enabled !== false));
      return configured;
    }, `Restore ${host} hooks with the setup skill, then inspect and trust them in the tool.`);
    // This read-only command cannot determine a client's trust state or available tools.
    integrations.push({ tool: host, configured, activation: 'unverified', ...(host === 'claude' ? { router: manifest.router === true } : {}), limitations: host === 'codex' ? ['Hooks need native trust. Read-only agent instructions do not create a separate sandbox.'] : host === 'antigravity' ? ['IDE custom subagents are unverified; required agent work is blocked there.'] : [] });
  }
  add('index.current', () => {
    const files = inventory(root);
    return rootFiles(manifest).filter(relevant).every(name => {
      const current = readText(safe(root, name));
      return current.includes(BEGIN) && eol(rootContent(root, name, files, manifest)) === current;
    }) && readText(safe(root, INDEX)) === indexFile(files);
  }, 'Refresh the project index through the runtime index command.');
  add('learnings.append-only', () => readText(safe(root, 'harness/learnings.md')).startsWith(eol(readJSON(safe(root, 'harness/.runtime/learnings-prefix.json')).content)), 'Restore the previously recorded learning prefix.');
  const workflows: any[] = [], runs = allRuns(root);
  for (const run of runs) {
    const topic = run.topic;
    try {
      if (historical(run, runs)) {
        const valid = run.completion!.evidenceHash === evidenceHash(run) && run.completion!.planHash === planHash(root, run);
        workflows.push({ topic, status: 'complete', historical: true, ok: valid, rounds: run.rounds.length });
        add('workflow.' + topic, () => valid, `Historical implementation ${topic} has modified completion evidence or plan.`);
      } else {
        const result = workflowStatus(root, topic); workflows.push(result);
        add('workflow.' + topic, () => result.ok, `Implementation ${topic} has incomplete or stale workflow gates.`);
      }
    } catch (e: any) { checks.push({ id: 'workflow.' + topic, ok: false, remediation: e.message }); }
  }
  const warnings: { id: string; message: string }[] = [];
  const learnings = fs.readFileSync(safe(root, 'harness/learnings.md'), 'utf8').length;
  if (learnings > LEARNINGS_WARN_CHARS) warnings.push({ id: 'size.learnings', message: `harness/learnings.md has ${learnings} characters (limit ${LEARNINGS_WARN_CHARS}). Plan an archive before it exhausts instruction context.` });
  return { ok: checks.every(check => check.ok), scope: 'local structure and recorded evidence; native activation is not authenticated', checks, workflows, integrations, warnings };
}
function activeRuns(root: string, session?: string, host: Tool = 'claude'): Run[] {
  const found = allRuns(root);
  return found.filter(run => !historical(run, found) && (run.tool ?? 'claude') === host && (!run.session || run.session === session) && (run.status === 'active' || run.status === 'complete' && !runChecks(root, run).every(check => check.ok)));
}
// Destructive commands. Hooks cannot parse every shell program; these patterns cover the common forms.
const RISKY_COMMANDS: RegExp[] = [
  /\brm\s+(?:[^\n]*\s)?(?:-[a-z]*[rf]|--(?:recursive|force)\b)/i,
  // PowerShell accepts short parameter names (-r, -fo) and an en dash, em dash, or horizontal bar in place of "-".
  // In PowerShell, rm is an alias of Remove-Item. cmd uses /s and /q.
  /\b(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b[^\n]*\s(?:[-–—―](?:r|fo)[a-z]*\b|\/[sq]\b)/i,
  // PowerShell also deletes many files through a pipeline (Get-ChildItem -Recurse | Remove-Item) or through .NET.
  /\|\s*(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b/i,
  /\[(?:System\.)?IO\.Directory\]::Delete\b/i,
  /\bgit\s+(?:reset\s+--hard|clean\s+-|stash\s+(?:drop|clear)\b|restore\b(?![^\n]*--staged))/i,
  /\bgit\s+push\s+(?:[^\n]*\s)?(?:--force|--delete|-[a-z]*[fd]\b|\+\S|:\S)/i,
  /\bgit\s+checkout\s+(?:[^\n]*\s)?(?:--(?:\s|$)|\.(?:\s|$)|-f\b|--force\b)/i,
  // Case-sensitive: git branch -d deletes only merged branches; -D forces.
  /\bgit\s+branch\s+(?:[^\n]*\s)?(?:-[a-zA-Z]*D|--delete\s+--force|--force\s+--delete)\b/,
  /\b(?:terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete))\b/i,
  /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i,
];
// Direct writes to these files bypass the runtime. Change them only through runtime commands.
const PROTECTED_PATH = /^(?:harness\/learnings\.md|harness\/\.runtime\/.+|harness\/thoughts\/[^/]+\/run\.json|\.spec100-install\.json|\.spec100-write\.lock)$/i;
// Hook configuration controls the gates. A change needs approval like other high-risk actions.
const HOOK_CONFIG = /^(?:\.claude\/settings(?:\.local)?\.json|\.codex\/hooks\.json|\.agents\/hooks\.json)$/i;
// Resolve links in the nearest existing folder, so that a link or a second path to the project cannot hide a target.
function canonical(file: string): string {
  let head = path.resolve(file);
  const tail: string[] = [];
  while (!exists(head)) { const parent = path.dirname(head); if (parent === head) break; tail.unshift(path.basename(head)); head = parent; }
  try { head = fs.realpathSync(head); } catch { /* A dangling link keeps its own path. */ }
  return path.join(head, ...tail);
}
function projectPath(root: string, file: string): string {
  const target = canonical(file);
  // macOS and Windows file systems usually ignore case. Compare in lower case there; a false match only asks or denies.
  const relative = process.platform === 'darwin' ? path.relative(root.toLowerCase(), target.toLowerCase()) : path.relative(root, target);
  return relative.split(path.sep).join('/');
}
// Claude Code sends the session scratchpad as <tmp>/claude-<uid>/<project>/<session>/scratchpad.
// The project tmp folder is two levels above it. If the layout differs, only the scratchpad itself counts.
function projectTmp(input: any): string | undefined {
  const scratchpad = input.scratchpad_dir;
  if (typeof scratchpad !== 'string' || !path.isAbsolute(scratchpad)) return undefined;
  const session = path.dirname(scratchpad);
  return canonical(typeof input.session_id === 'string' && input.session_id && path.basename(session) === input.session_id ? path.dirname(session) : scratchpad);
}
// An rm whose targets are all inside the project tmp folder is not a SPEC-100 risk. Accept only the plain form
// "rm [flags] path...". Any shell feature that can add or hide a target makes the command risky again.
function tmpRemoval(command: string, base: string, input: any): boolean {
  const tmp = projectTmp(input);
  // zsh expands a word that starts with "=" to a program path, and "^" is a glob with extendedglob.
  if (!tmp || /[;&|`$()<>*?[\]{}~"'\\#!=^\r\n]/.test(command)) return false;
  const [name, ...words] = command.trim().split(/\s+/);
  if (name !== 'rm') return false;
  const paths: string[] = [];
  let options = true;
  for (const word of words) {
    if (options && word === '--') options = false;
    else if (options && word.startsWith('-')) { if (!/^(?:-[rRfvd]+|--recursive|--force)$/.test(word)) return false; }
    // BSD rm (macOS) stops option parsing at the first path. Every later word is a path, also "--" or "-rf".
    else { paths.push(word); options = false; }
  }
  // The kernel applies ".." after it follows a link. path.resolve removes ".." by text. The two can differ, so refuse ".." entirely.
  return paths.length > 0 && paths.every(file => {
    if (file.split(/[\\/]/).includes('..')) return false;
    const relative = projectPath(tmp, path.resolve(base, file));
    return relative !== '' && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
  });
}
function capabilityUnavailable(root: string, run: Run): boolean {
  const data = run.evidence.capabilities?.data;
  return !!data && (data.hooksActive !== true || installed(root).software && data.independentAgents !== true);
}
// Router: Haiku selects a model and an effort level for each turn. Claude Code has no hook output that changes the
// model of the main session, so the session applies the route through the Agent tool model and effort parameters.
const ROUTE_MODELS = ['haiku', 'sonnet', 'opus'];
const ROUTE_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
type Route = { model: string; effort: string; reason: string };
// Fable is an option only when the user names it. The runtime decides this from the prompt text, not the router model.
function routeModels(prompt: string): string[] { return [...ROUTE_MODELS, ...(/\bfable\b/i.test(prompt) ? ['fable'] : [])]; }
function classify(prompt: string): Route | undefined {
  const models = ['same', ...routeModels(prompt)];
  const schema = { type: 'object', properties: { model: { type: 'string', enum: models }, effort: { type: 'string', enum: ROUTE_EFFORTS }, reason: { type: 'string' } }, required: ['model', 'effort', 'reason'], additionalProperties: false };
  const system = [
    'You are a router for a coding agent. The user message is a request for that agent. Do not do the request.',
    'Select the cheapest model and the lowest effort level that can do the work well.',
    'Model haiku: lookups, small edits, formatting, short answers.',
    'Model sonnet: routine coding in several files, tests, refactors, analysis.',
    'Model opus: hard debugging, architecture, security work, and high-risk or ambiguous work.',
    ...(models.includes('fable') ? ['Model fable: select it only if the user explicitly asks to use Fable for this request.'] : []),
    'Effort low: simple work. Effort medium: usual work. Effort high: difficult work. Effort xhigh: the most difficult work only.',
    'If the user names an available model or an effort level to use, select it.',
    'If the request is a short follow-up that depends on earlier conversation, for example "yes" or "continue", return model "same".',
    'Give a reason of 12 words or fewer.',
  ].join(' ');
  const binary = process.env.SPEC100_CLAUDE_BIN || 'claude';
  // A JavaScript entry point (an npm installation or a test double) runs through Node.
  const [command, prefix]: [string, string[]] = /\.[cm]?js$/i.test(binary) ? [process.execPath, [binary]] : [binary, []];
  // Safe mode disables hooks in the child process. The environment marker is a second guard against a hook that starts itself.
  const result = spawnSync(command, [...prefix, '-p', '--model', 'haiku', '--effort', 'low', '--safe-mode', '--tools', '', '--no-session-persistence', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--system-prompt', system],
    { input: prompt.slice(0, 8000), encoding: 'utf8', timeout: 30000, cwd: os.tmpdir(), env: { ...process.env, SPEC100_ROUTER_ACTIVE: '1' }, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) return undefined;
  let answer: any;
  try { answer = JSON.parse(result.stdout).structured_output; } catch { return undefined; }
  // The schema is a request to the model. The runtime enforces the allowed values, including the Fable rule.
  if (!answer || !models.includes(answer.model) || !ROUTE_EFFORTS.includes(answer.effort)) return undefined;
  return { model: answer.model, effort: answer.effort, reason: String(answer.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) };
}
// A router failure gives no route. It must never block or change a prompt.
function routeTurn(root: string, input: any): any {
  if (installed(root).router !== true || process.env.SPEC100_ROUTER_ACTIVE) return {};
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const route = prompt ? classify(prompt) : undefined;
  if (!route) return {};
  const context = route.model === 'same'
    ? 'SPEC-100 router (Haiku): this turn continues earlier work. Keep the model and effort of the most recent route. If no earlier route exists, do the work yourself.'
    : [
      `SPEC-100 router (Haiku) route for this turn: model "${route.model}", effort "${route.effort}". Reason: ${route.reason}`,
      'Apply the route:',
      `1. Start your reply with the line "Route: ${route.model}/${route.effort}".`,
      `2. If the turn needs tool work, delegate that work through the Agent tool. Pass model "${route.model}" and effort "${route.effort}" in each Agent call. Use the SPEC-100 role agent when a SPEC-100 skill names one.`,
      '3. If the turn needs no tool work, answer directly.',
      '4. Keep orchestration, approvals, and evidence records in this conversation.',
      ...(route.model === 'fable' ? [] : ['Do not pass model "fable" to the Agent tool in this turn.']),
    ].join('\n');
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } };
}
function hook(root: string, event: string, input: any, host: Tool = 'claude'): any {
  assert(host !== 'generic', 'Generic integration has no native hook contract');
  if (!exists(path.join(root, 'harness/.runtime/manifest.json'))) return {};
  assert(input && typeof input === 'object', 'Hook input must be a JSON object');
  if (event === 'UserPromptSubmit') return host === 'claude' ? routeTurn(root, input) : {};
  // Check the retry guard before any run is read. A read error must not block every stop.
  if (event === 'Stop' && (input.stop_hook_active || host === 'antigravity' && (input.executionNum !== 0 || input.fullyIdle !== true))) return {};
  const session = host === 'antigravity' ? input.conversationId : input.session_id;
  if (event === 'SessionStart') {
    const result = compliance(root, [host]);
    const structural = result.checks.filter((check: any) => !check.id.startsWith('workflow.'));
    const context = `SPEC-100 is installed. Inspect native hooks and agents before implementation. Use the spec100-check skill. ${[...structural.filter((c: any) => !c.ok).map((c: any) => c.id + ': ' + c.remediation), ...result.warnings.map((w: any) => w.id + ': ' + w.message)].join('\n')}`;
    return host === 'antigravity' ? { injectSteps: [{ ephemeralMessage: context }] } : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } };
  }
  // An interrupted installation needs recovery first. SessionStart reports it.
  if (event === 'PostToolUse') { if (!exists(safe(root, JOURNAL))) refreshIndex(root); return {}; }
  if (event === 'PreToolUse') {
    const args = host === 'antigravity' ? input.toolCall?.args : input.tool_input;
    // Claude Code sends the Bash and PowerShell command in tool_input.command.
    const command = args?.command ?? args?.CommandLine ?? '';
    // Relative tool paths are relative to the session folder, which can be a subfolder of the project.
    const base = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : root;
    const files = [args?.file_path, args?.notebook_path, args?.TargetFile, args?.AbsolutePath].filter((name): name is string => typeof name === 'string');
    // Codex sends apply_patch text in command, including every affected file and move destination.
    if (host === 'codex' && input.tool_name === 'apply_patch' && typeof command === 'string') for (const match of command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) files.push(match[1]!.trim());
    const decision = (value: 'deny' | 'ask', reason: string) => host === 'antigravity' ? { decision: value === 'ask' ? 'force_ask' : value, reason } : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: host === 'codex' && value === 'ask' ? 'deny' : value, permissionDecisionReason: reason } };
    if (!args || typeof args !== 'object' || typeof command !== 'string') return decision('deny', 'Unsupported native tool payload. Update the integration before continuing.');
    // Antigravity observes read and collaboration tools too. Only file writers and shell commands enter mutation gates.
    if (host === 'antigravity') {
      if (typeof input.toolCall?.name !== 'string') return decision('deny', 'Unsupported Antigravity tool name. Update the integration before continuing.');
      if (!['write_to_file', 'replace_file_content', 'multi_replace_file_content', 'run_command'].includes(input.toolCall.name)) return { decision: 'allow' };
    }
    const targets = files.map(file => projectPath(root, path.resolve(base, file)));
    if (targets.some(relative => PROTECTED_PATH.test(relative))) return decision('deny', 'Use the SPEC-100 runtime; direct changes to learning history, run records, and runtime records are prohibited.');
    // The tmp exemption parses POSIX rm only. In PowerShell, rm is Remove-Item and a path can name another provider (HKCU:).
    const dangerous = RISKY_COMMANDS.some(pattern => pattern.test(command)) && !(host === 'claude' && input.tool_name !== 'PowerShell' && tmpRemoval(command, base, input)) || targets.some(relative => HIGH_RISK_PATH.test(relative) || HOOK_CONFIG.test(relative));
    if (dangerous) {
      const runs = activeRuns(root, session, host);
      if (!runs.length || runs.some(run => !current(root, run, run.evidence.approval))) return decision('ask', 'This action is high risk under SPEC-100. Obtain explicit approval in chat and record it before proceeding.');
    }
    // Exempt only a standalone call to this project's installed runtime. Mentioning an approval in a compound command grants nothing.
    // `workflow start` is exempt so that a new run can make a completed run historical after an upgrade made its capabilities stale.
    // It never replaces a run. An active run with stale capabilities still blocks every command that is not a standalone runtime call.
    // PowerShell runs a command inside an argument through (...), $(...), @(...), and {...}, so these characters also end the exemption.
    const invocation = /[;&|\r\n`$<>(){}@]/.test(command) ? null : command.match(/^node(?:\.exe)?\s+("[^"\r\n]+"|'[^'\r\n]+'|[^\s"']+)\s+(workflow\s+(?:approve|extend|accept|record|status|check|start)|artifact|check|index|learn)\b/);
    const runtimeAction = invocation && projectPath(root, path.resolve(base, invocation[1]!.replace(/^(["'])(.*)\1$/, '$2'))).toLowerCase() === 'harness/.runtime/spec100.cjs' ? invocation[2]!.replace(/\s+/g, ' ') : undefined;
    // Approve, extend (more review rounds), and accept (low findings as follow-ups) all record a human decision.
    if (runtimeAction === 'workflow approve' || runtimeAction === 'workflow extend' || runtimeAction === 'workflow accept') {
      // Codex cannot request permission from a PreToolUse hook. The approval record is cooperative evidence of a real chat response.
      return host === 'codex' ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'Record only the actual explicit human response from this conversation. Do not decide on the user\'s behalf.' } } : decision('ask', runtimeAction === 'workflow approve' ? 'SPEC-100 requires explicit human approval for this plan and change fingerprint.' : 'SPEC-100 requires the user\'s explicit decision in chat to extend the review limit or accept findings.');
    }
    // Any other command form that can reach a human-decision action needs the same human decision.
    if (/spec100/i.test(command) && /\bworkflow\b[\s\S]*\b(?:approve|extend|accept)\b/i.test(command)) return decision('ask', 'Run workflow approve, extend, or accept only as a standalone call to harness/.runtime/spec100.cjs. SPEC-100 requires an explicit human decision.');
    if (!runtimeAction) {
      // These gates need only evidence data and the instruction-file fingerprint, not a hash of every project file.
      // A completed run with a tool is stale whenever either gate fails, so it is included without a full check.
      const found = allRuns(root);
      const open = found.filter(run => !historical(run, found) && (run.tool ?? 'claude') === host && (!run.session || run.session === session)
        && (run.status === 'active' || run.status === 'complete' && (!!run.tool || !runChecks(root, run).every(check => check.ok))));
      if (open.some(run => run.tool && !capabilitiesCurrent(root, run))) return decision('deny', 'Required tool capabilities are missing or stale. Verify active hooks and independent agents, then record capabilities evidence.');
      if (open.some(run => capabilityUnavailable(root, run))) return decision('deny', 'A required tool capability is unavailable. Provide a blocked handoff.');
    }
    return host === 'antigravity' ? { decision: 'allow' } : {};
  }
  if (event === 'Stop') {
    const runs = activeRuns(root, session, host);
    if (runs.length === 0) return {};
    const pending = runs.filter(run => run.rounds.length < reviewLimit(run) && !runChecks(root, run).every(check => check.ok));
    if (pending.length) {
      const reason = `SPEC-100 gates remain incomplete for ${pending.map(run => run.topic).join(', ')}. Continue verification or explain a blocked handoff. Do not repeat a blocked action.`;
      return host === 'antigravity' ? { decision: 'continue', reason } : { decision: 'block', reason };
    }
    return {};
  }
  throw new Error(`Unsupported hook event: ${event}`);
}
function resolveRoot(explicit?: string): string {
  if (explicit) return fs.realpathSync(explicit);
  let cursor = fs.realpathSync(process.cwd());
  while (true) {
    if (exists(path.join(cursor, 'harness/.runtime/manifest.json'))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return fs.realpathSync(process.cwd());
    cursor = parent;
  }
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error: any) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}
// Two processes can find the same stale lock. Move it aside first, so that only one process removes it.
function releaseStale(file: string, expected: string): void {
  const aside = `${file}.${randomUUID()}.stale`;
  try { fs.renameSync(file, aside); } catch (error: any) { if (error.code === 'ENOENT') return; throw error; }
  if (fs.readFileSync(aside, 'utf8') === expected) { fs.unlinkSync(aside); return; }
  // The lock changed after the read, so it belongs to a live writer. Restore it without replacing a newer lock.
  try { fs.linkSync(aside, file); } catch (error: any) { if (error.code !== 'EEXIST') throw error; } finally { fs.unlinkSync(aside); }
}
function writer(root: string, recovering: boolean): () => void {
  const file = safe(root, '.spec100-write.lock');
  if (exists(file)) {
    // A writer that was stopped (for example, a hook at its timeout) leaves its lock. Remove a lock whose local process is gone.
    const content = fs.readFileSync(file, 'utf8');
    let previous: any;
    try { previous = JSON.parse(content); } catch { previous = undefined; }
    const local = previous?.host === os.hostname() && Number.isInteger(previous?.pid) && previous.pid > 0;
    if (local && !processAlive(previous.pid)) releaseStale(file, content);
    else if (recovering) {
      assert(local, 'Writer lock belongs to an unknown host or process. Inspect it before recovery.');
      throw new Error(`Writer ${previous.pid} is still active. Wait before recovery.`);
    }
  }
  try { fs.writeFileSync(file, json({ pid: process.pid, host: os.hostname() }), { flag: 'wx', mode: 0o600 }); }
  catch (error: any) {
    if (error.code === 'EEXIST') throw Object.assign(new Error('Another writer holds .spec100-write.lock. Wait for the writer. A lock from another host or an unreadable lock needs inspection.'), { code: 'ELOCKED' });
    throw error;
  }
  return () => fs.unlinkSync(file);
}

function main(argv: string[] = process.argv.slice(2)): void {
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert(major! > 22 || major === 22 && minor! >= 13, 'SPEC-100 requires Node.js >=22.13');
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    tool: { type: 'string', multiple: true }, root: { type: 'string' }, draft: { type: 'string' }, file: { type: 'string' }, topic: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, plan: { type: 'string' }, session: { type: 'string' }, event: { type: 'string' }, json: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, router: { type: 'string' }
  } });
  const selected = (values.tool ?? []).map(tool);
  const root = resolveRoot(values.root ?? (positionals[0] === 'hook' ? path.resolve(__dirname, '../..') : undefined));
  assert(fs.statSync(root).isDirectory(), 'Project root must be a directory');
  const command = positionals[0];
  assert(!values['dry-run'] || command === 'setup', '--dry-run is only supported for setup. No other command was executed.');
  const required = (value: string | undefined, flag: string) => text(value, flag);
  const mutating = !values['dry-run'] && (['setup', 'recover', 'index', 'artifact', 'learn'].includes(command ?? '') || command === 'workflow' && !['status', 'check'].includes(positionals[1] ?? '') || command === 'hook' && values.event === 'PostToolUse');
  let release: (() => void) | undefined;
  if (mutating) {
    try { release = writer(root, command === 'recover'); }
    catch (error: any) {
      // Parallel tool calls run their PostToolUse hooks together. The writer that holds the lock refreshes the index.
      if (command === 'hook' && error.code === 'ELOCKED') { process.stdout.write(json({})); return; }
      throw error;
    }
  }
  try {
  let result: any;
  if (command === 'prepare') result = prepare(root);
  else if (command === 'setup') result = setup(root, readJSON(path.resolve(required(values.draft, '--draft'))), values['dry-run'], selected, values.router);
  else if (command === 'recover') { recover(root); result = { recovered: true }; }
  else if (command === 'index') { refreshIndex(root); result = { refreshed: true }; }
  else if (command === 'check') { result = compliance(root, selected); process.exitCode = result.ok ? 0 : 1; }
  else if (command === 'artifact') result = artifact(root, required(values.kind, '--kind'), required(values.topic, '--topic'), required(values.name, '--name'), fs.readFileSync(path.resolve(required(values.file, '--file')), 'utf8'));
  else if (command === 'learn') result = learn(root, fs.readFileSync(path.resolve(required(values.file, '--file')), 'utf8'));
  else if (command === 'workflow') {
    const topic = slug(required(values.topic, '--topic'));
    const action = positionals[1];
    assert(selected.length <= 1, 'A workflow uses one active tool.');
    if (action === 'start') result = workflowStart(root, topic, values.plan, values.session, selected[0]);
    else if (action === 'record') result = record(root, topic, required(values.kind, '--kind'), readJSON(path.resolve(required(values.file, '--file'))));
    else if (action === 'approve') result = approve(root, topic, readJSON(path.resolve(required(values.file, '--file'))));
    else if (action === 'extend') result = extend(root, topic, readJSON(path.resolve(required(values.file, '--file'))));
    else if (action === 'accept') result = accept(root, topic, readJSON(path.resolve(required(values.file, '--file'))));
    else if (action === 'status' || action === 'check' || action === 'finish') { result = workflowStatus(root, topic, action === 'finish'); if (action === 'check') process.exitCode = result.ok ? 0 : 1; }
    else throw new Error('Workflow action must be start, record, approve, extend, accept, status, check, or finish');
  } else if (command === 'hook') {
    assert(selected.length <= 1, 'A hook uses one tool.');
    result = hook(root, required(values.event, '--event'), JSON.parse(fs.readFileSync(0, 'utf8')), selected[0] ?? 'claude');
  } else throw new Error('Command must be prepare, setup, recover, index, check, artifact, learn, workflow, or hook');
  if (values.json || command === 'hook' || command === 'prepare') process.stdout.write(json(result));
  else if (command === 'check') process.stdout.write([...result.checks.map((c: any) => `${c.ok ? 'PASS' : 'FAIL'} ${c.id}${c.ok ? '' : ': ' + c.remediation}`), ...(result.warnings ?? []).map((w: any) => `WARN ${w.id}: ${w.message}`)].join('\n') + '\n');
  else process.stdout.write(json(result));
  } finally { release?.(); }
}
function invoke(argv: string[] = process.argv.slice(2)): void {
  try { main(argv); }
  catch (error: any) {
    process.stderr.write(json({ error: error.message }));
    // Hook exit 2 blocks the action. That fails closed for PreToolUse. For Stop, it can block every stop and loop,
    // so other hook events report a non-blocking error.
    const event = argv[0] === 'hook' ? argv[argv.indexOf('--event') + 1] : undefined;
    process.exitCode = argv[0] === 'hook' && event !== 'PreToolUse' ? 1 : 2;
  }
}
module.exports = { main: invoke };
if (require.main === module) invoke();
