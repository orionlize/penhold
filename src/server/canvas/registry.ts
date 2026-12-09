// 画布注册表：全局索引 index.json、别名表、已打开画布缓存（PRD 第 8 节）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Canvas, CanvasError } from './canvas.js';
import { openBrowser } from '../browser.js';
import { syncProjectSystems } from '../design/systems.js';
import {
  CANVASES_DIR,
  HOST_SESSIONS_DIR,
  INDEX_FILE,
  TRASH_DIR,
  canvasDir,
  ensureDir,
  ensureProjectGitignore,
  moveDir,
  projectCanvasesDir,
  projectDataDir,
  projectRoot,
  readJson,
  writeJsonAtomic,
} from '../paths.js';

export interface IndexEntry {
  title: string;
  cwd: string;
  aliases: string[];
  createdAt: number;
  updatedAt: number;
  /** 画布实际存储目录（项目本地 <project>/.penhold/canvases/<id> 或全局 ~/.penhold/canvases/<id>）。 */
  dir?: string;
}

interface IndexFile {
  canvases: Record<string, IndexEntry>;
  aliases: Record<string, string>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class Registry {
  private index: IndexFile;
  private open = new Map<string, Canvas>();
  port = 0;
  token = '';
  onActivity?: () => void;

  constructor() {
    ensureDir(CANVASES_DIR);
    this.index = readJson<IndexFile>(INDEX_FILE, { canvases: {}, aliases: {} });
    // 索引缺失的全局画布目录补登记
    for (const id of fs.readdirSync(CANVASES_DIR)) {
      if (!UUID_RE.test(id) || this.index.canvases[id]) continue;
      const dir = canvasDir(id);
      const meta = readJson<{ title?: string; cwd?: string; createdAt?: number; updatedAt?: number } | null>(
        path.join(dir, 'session.json'),
        null,
      );
      if (meta)
        this.index.canvases[id] = {
          title: meta.title ?? '未命名画布',
          cwd: meta.cwd ?? '',
          dir,
          aliases: [],
          createdAt: meta.createdAt ?? Date.now(),
          updatedAt: meta.updatedAt ?? Date.now(),
        };
    }
  }

  saveIndex() {
    writeJsonAtomic(INDEX_FILE, this.index, true);
  }

  /** 画布的实际目录（项目本地目录优先，兼容旧版全局目录）。 */
  dirOf(id: string): string {
    return this.index.canvases[id]?.dir ?? canvasDir(id);
  }

  private isProjectDir(dir: string): boolean {
    return path.resolve(path.dirname(dir)) !== path.resolve(CANVASES_DIR);
  }

  exists(id: string) {
    if (!UUID_RE.test(id)) return false;
    const dir = this.dirOf(id);
    return fs.existsSync(path.join(dir, 'session.json')) || fs.existsSync(path.join(dir, 'design.json'));
  }

  /**
   * 扫描项目本地的 .penhold/canvases/ 与 .penhold/systems/，把 git 里的历史画布与设计系统同步进索引。
   * 返回解析出的项目根目录（非有效项目目录时返回 null）。
   */
  syncProject(cwd: string): string | null {
    const root = projectRoot(cwd);
    if (!root) return null;
    syncProjectSystems(root);
    const cdir = projectCanvasesDir(root);
    if (!cdir) return root;
    const resolvedCdir = path.resolve(cdir);
    const found = new Set<string>();
    let dirty = false;
    if (fs.existsSync(cdir)) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(cdir);
      } catch {}
      for (const id of entries) {
        if (!UUID_RE.test(id)) continue;
        const dir = path.join(cdir, id);
        const sessionFile = path.join(dir, 'session.json');
        const designFile = path.join(dir, 'design.json');
        const hasSession = fs.existsSync(sessionFile);
        const hasDesign = fs.existsSync(designFile);
        if (!hasSession && !hasDesign) continue;
        found.add(id);
        const meta = hasSession
          ? readJson<{ title?: string; createdAt?: number; updatedAt?: number } | null>(sessionFile, null)
          : null;
        let mtime = 0;
        try {
          if (hasDesign) mtime = Math.max(mtime, Math.floor(fs.statSync(designFile).mtimeMs));
          if (hasSession) mtime = Math.max(mtime, Math.floor(fs.statSync(sessionFile).mtimeMs));
        } catch {}
        let title = meta?.title;
        if (!title && hasDesign) {
          const doc = readJson<{ frames?: Array<{ name?: string }> } | null>(designFile, null);
          title = doc?.frames?.[0]?.name;
        }
        const prev = this.index.canvases[id];
        const next: IndexEntry = {
          title: title || prev?.title || '未命名画布',
          cwd: root,
          dir,
          aliases: prev?.aliases ?? [],
          createdAt: meta?.createdAt ?? prev?.createdAt ?? (mtime || Date.now()),
          updatedAt: Math.max(meta?.updatedAt ?? 0, mtime, prev?.updatedAt ?? 0) || Date.now(),
        };
        if (
          !prev ||
          prev.dir !== next.dir ||
          prev.cwd !== next.cwd ||
          prev.title !== next.title ||
          prev.updatedAt !== next.updatedAt
        ) {
          this.index.canvases[id] = next;
          dirty = true;
        }
      }
    }
    // 清理已被 git 删除或切分支移除的本地画布索引
    for (const [id, e] of Object.entries(this.index.canvases)) {
      if (!e.dir || path.resolve(path.dirname(e.dir)) !== resolvedCdir) continue;
      if (found.has(id)) continue;
      const open = this.open.get(id);
      if (open && !open.lock) {
        open.close();
        this.open.delete(id);
      }
      delete this.index.canvases[id];
      dirty = true;
    }
    if (dirty) this.saveIndex();
    return root;
  }

  get(id: string): Canvas {
    const c = this.open.get(id);
    if (c) {
      if (!this.exists(id)) {
        c.close();
        this.open.delete(id);
        throw new CanvasError(`画布 ${id} 不存在`, 'not_found');
      }
      if (c.reloadIfChangedOnDisk()) {
        const e = this.index.canvases[id];
        if (e) {
          e.title = c.meta.title;
          e.updatedAt = c.meta.updatedAt;
          this.scheduleIndexSave();
        }
      }
      return c;
    }
    if (!this.exists(id)) throw new CanvasError(`画布 ${id} 不存在`, 'not_found');
    const e = this.index.canvases[id];
    const dir = this.dirOf(id);
    return this.load(id, { cwd: e?.cwd, dir, projectLocal: this.isProjectDir(dir) });
  }

  private load(id: string, init?: { title?: string; cwd?: string; dir?: string; projectLocal?: boolean }): Canvas {
    const c = new Canvas(id, init);
    c.onChange = () => {
      const e = this.index.canvases[id];
      if (e) {
        e.updatedAt = Date.now();
        e.title = c.meta.title;
        this.scheduleIndexSave();
      }
      this.onActivity?.();
    };
    this.open.set(id, c);
    return c;
  }

  private indexTimer?: NodeJS.Timeout;
  private scheduleIndexSave() {
    clearTimeout(this.indexTimer);
    this.indexTimer = setTimeout(() => this.saveIndex(), 2000);
  }

  create(init: { title?: string; cwd: string }): Canvas {
    const id = crypto.randomUUID();
    const root = projectRoot(init.cwd);
    let dir: string;
    let effectiveCwd = init.cwd;
    if (root) {
      const dataDir = projectDataDir(root)!;
      ensureProjectGitignore(dataDir);
      dir = path.join(dataDir, 'canvases', id);
      effectiveCwd = root;
    } else {
      dir = canvasDir(id);
    }
    const c = this.load(id, { title: init.title, cwd: effectiveCwd, dir, projectLocal: !!root });
    this.index.canvases[id] = {
      title: c.meta.title,
      cwd: effectiveCwd,
      dir,
      aliases: [],
      createdAt: c.meta.createdAt,
      updatedAt: c.meta.updatedAt,
    };
    this.saveIndex();
    return c;
  }

  list() {
    return Object.entries(this.index.canvases)
      .filter(([id]) => this.exists(id))
      .map(([id, e]) => ({ id, ...e, online: (this.open.get(id)?.clients.size ?? 0) > 0 }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 当前工作目录（所属项目）下最近的画布；先扫描项目本地 .penhold/canvases/。 */
  recent(cwd: string, limit = 8) {
    const root = this.syncProject(cwd);
    return this.list()
      .filter((c) => c.cwd === cwd || (root !== null && (c.cwd === root || projectRoot(c.cwd) === root)))
      .slice(0, limit)
      .map(({ id, title, updatedAt }) => ({ canvas_id: id, title, updated_at: new Date(updatedAt).toISOString() }));
  }

  addAlias(hostSession: string, id: string) {
    if (this.index.aliases[hostSession] === id) return;
    this.index.aliases[hostSession] = id;
    const e = this.index.canvases[id];
    if (e && !e.aliases.includes(hostSession)) e.aliases.push(hostSession);
    const c = this.open.get(id);
    if (c && !c.meta.aliases.includes(hostSession)) {
      c.meta.aliases.push(hostSession);
      c.saveMeta();
    }
    this.saveIndex();
  }

  lookupAlias(hostSession: string): string | undefined {
    const id = this.index.aliases[hostSession];
    return id && this.exists(id) ? id : undefined;
  }

  /** 由 MCP 代理的祖先进程链找到 SessionStart hook 上报的宿主会话 id。 */
  hostSessionFor(ancestors: number[]): string | undefined {
    for (const pid of ancestors) {
      const rec = readJson<{ sessionId?: string } | null>(path.join(HOST_SESSIONS_DIR, `${pid}.json`), null);
      if (rec?.sessionId) return rec.sessionId;
    }
    return undefined;
  }

  url(id?: string) {
    const base = `http://127.0.0.1:${this.port}`;
    return id ? `${base}/c/${id}` : `${base}/`;
  }

  /** 写工具前确保画布页面在线：没有则打开浏览器并等待连接。 */
  async ensureBrowser(c: Canvas, timeoutMs = Number(process.env.DESIGN_MCP_BROWSER_TIMEOUT_MS ?? 20_000)): Promise<void> {
    if (c.clients.size) return;
    openBrowser(this.url(c.id));
    const start = Date.now();
    while (!c.clients.size) {
      if (Date.now() - start > timeoutMs)
        throw new CanvasError(`浏览器画布未在 ${Math.round(timeoutMs / 1000)} 秒内连接。请手动打开 ${this.url(c.id)} 后重试`, 'offline');
      await new Promise((r) => setTimeout(r, 200));
    }
    // 等待首帧渲染
    await new Promise((r) => setTimeout(r, 300));
  }

  rename(id: string, title: string) {
    const c = this.get(id);
    c.meta.title = title.slice(0, 120);
    c.saveMeta();
    c.broadcast({ t: 'title', title: c.meta.title });
    this.index.canvases[id].title = c.meta.title;
    this.saveIndex();
  }

  duplicate(id: string): string {
    const src = this.get(id);
    src.flush();
    const nid = crypto.randomUUID();
    const dest = path.join(path.dirname(src.dir), nid);
    const skip = new Set(['.lock', 'ui.json', 'ops.jsonl', 'changes.jsonl', 'user_base.json', 'snapshots', 'exports']);
    fs.cpSync(src.dir, dest, { recursive: true, filter: (p) => !skip.has(path.basename(p)) });
    const meta = readJson<Record<string, unknown>>(path.join(dest, 'session.json'), {});
    const doc = readJson<Record<string, unknown>>(path.join(dest, 'design.json'), {});
    const title = `${src.meta.title} 副本`;
    const now = Date.now();
    const nextMeta = src.projectLocal
      ? { ...meta, canvasId: nid, title, cwd: undefined, aliases: undefined, createdAt: now, updatedAt: now }
      : { ...meta, canvasId: nid, title, aliases: [], createdAt: now, updatedAt: now };
    writeJsonAtomic(path.join(dest, 'session.json'), nextMeta, true);
    if (doc.canvasId) writeJsonAtomic(path.join(dest, 'design.json'), { ...doc, canvasId: nid }, true);
    this.index.canvases[nid] = { ...this.index.canvases[id], title, dir: dest, aliases: [], createdAt: now, updatedAt: now };
    this.saveIndex();
    return nid;
  }

  /** 删除 = 移入回收站，不直接抹除。 */
  trash(id: string) {
    const dir = this.dirOf(id);
    const c = this.open.get(id);
    if (c) {
      if (c.clients.size) for (const ws of c.clients) ws.close(4000, 'canvas deleted');
      c.close();
      this.open.delete(id);
    }
    ensureDir(TRASH_DIR);
    moveDir(dir, path.join(TRASH_DIR, `${id}-${Date.now()}`));
    delete this.index.canvases[id];
    for (const [k, v] of Object.entries(this.index.aliases)) if (v === id) delete this.index.aliases[k];
    this.saveIndex();
  }

  totalClients() {
    let n = 0;
    for (const c of this.open.values()) n += c.clients.size;
    return n;
  }

  closeAll() {
    for (const c of this.open.values()) c.close();
    this.saveIndex();
  }

  openCanvases() {
    return [...this.open.values()];
  }
}
