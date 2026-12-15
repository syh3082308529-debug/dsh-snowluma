/**
 * 脑内星图即数据源：nodes / edges / drawers 三表 + 三层注入 + 带来源检索。
 *
 * 一切都从 SQLite 读，Markdown 只作为迁移来源；星图、注入、检索共用同一份表。
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type BrainNodeType = 'account' | 'person' | 'session' | 'event' | 'promise' | 'rule' | 'material';
export type BrainRel = 'member_of' | 'alias_of' | 'promise_of' | 'happened_in' | 'material_from';

export interface BrainNode {
  id: string;
  type: BrainNodeType;
  name: string;
  aliases: string[];
  attrs: Record<string, unknown>;
  scope: string;
  supersedes: string[];
  importance: number;
  updated_at: string;
}

export interface BrainEdge {
  src: string;
  dst: string;
  rel: BrainRel;
  weight: number;
  created_at: string;
}

export interface SearchHit {
  id: string;
  type: BrainNodeType;
  name: string;
  summary: string;
  score: number;
  matched: string[];
  path: string;
  related?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  attrs TEXT NOT NULL DEFAULT '{}',
  scope TEXT NOT NULL DEFAULT 'global',
  supersedes TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
CREATE INDEX IF NOT EXISTS idx_nodes_scope ON nodes(type, scope);
CREATE INDEX IF NOT EXISTS idx_nodes_updated ON nodes(updated_at);
CREATE TABLE IF NOT EXISTS edges (
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  rel TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (src, dst, rel)
);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst, rel);
CREATE TABLE IF NOT EXISTS drawers (
  brain TEXT PRIMARY KEY,
  types TEXT NOT NULL,
  strategy TEXT NOT NULL,
  capacity INTEGER NOT NULL
);
`;

const DRAWERS: Array<{ brain: string; types: string; strategy: string; capacity: number }> = [
  { brain: '控制中枢', types: 'session', strategy: 'state-slot:overwrite', capacity: 400 },
  { brain: '语言中枢', types: 'session,person', strategy: 'always:full', capacity: 1600 },
  { brain: '硬规则', types: 'rule', strategy: 'always:full', capacity: 1200 },
  { brain: '海马体', types: 'event,promise', strategy: 'summary:one-line', capacity: 800 },
  { brain: '运动输出', types: 'session', strategy: 'summary:quota', capacity: 120 },
  { brain: '枕叶', types: 'material', strategy: 'search-only', capacity: 0 },
  { brain: '颞叶', types: 'event', strategy: 'search-only', capacity: 0 },
];

const NOW = () => new Date().toISOString();

/** 归一化：去标点空白，供相似度用。 */
export function normalize(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’（）()【】\[\]…—\-·~`|/\\]/g, '');
}

function bigrams(text: string): Set<string> {
  const s = normalize(text);
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

/** 相似度：字符二元组 Jaccard。 */
export function similarity(a: string, b: string): number {
  const x = bigrams(a);
  const y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter += 1;
  return inter / (x.size + y.size - inter);
}

function sha(text: string, len = 12): string {
  return createHash('sha1').update(text).digest('hex').slice(0, len);
}

function oneLine(text: string, max: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  // 不截半句：优先断在标点
  const cut = s.slice(0, max);
  const lastPunct = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf('；'), cut.lastIndexOf(' '));
  return (lastPunct > max * 0.5 ? cut.slice(0, lastPunct) : cut) + '…';
}

/** 记忆库：所有读写都走这张表。 */
export class Brain {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec(SCHEMA);
    for (const d of DRAWERS) {
      this.db.prepare('INSERT OR IGNORE INTO drawers(brain, types, strategy, capacity) VALUES (?,?,?,?)').run(d.brain, d.types, d.strategy, d.capacity);
    }
  }

  close(): void {
    this.db.close();
  }

  private rowToNode(row: Record<string, unknown>): BrainNode {
    return {
      id: String(row.id),
      type: String(row.type) as BrainNodeType,
      name: String(row.name),
      aliases: JSON.parse(String(row.aliases ?? '[]')) as string[],
      attrs: JSON.parse(String(row.attrs ?? '{}')) as Record<string, unknown>,
      scope: String(row.scope ?? 'global'),
      supersedes: JSON.parse(String(row.supersedes ?? '[]')) as string[],
      importance: Number(row.importance ?? 0.5),
      updated_at: String(row.updated_at ?? ''),
    };
  }

  get(id: string): BrainNode | undefined {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (row) return this.rowToNode(row);
    const short = id.replace(/^dsh:/, '');
    if (/^[0-9a-f]{8}$/i.test(short)) {
      const byDs = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(`dsh:${short}`) as Record<string, unknown> | undefined;
      if (byDs) return this.rowToNode(byDs);
      const any = this.db.prepare('SELECT * FROM nodes WHERE aliases LIKE ? LIMIT 1').get(`%${short}%`) as Record<string, unknown> | undefined;
      if (any) return this.rowToNode(any);
    }
    return undefined;
  }

  /** 合并两个节点：保留 keepId，正文与 supersedes 归并，边重挂，删除被合节点。 */
  mergeNodes(keepId: string, dropId: string): boolean {
    if (keepId === dropId) return false;
    const keep = this.get(keepId);
    const drop = this.get(dropId);
    if (!keep || !drop) return false;
    const keepText = String(keep.attrs.text ?? '');
    const dropText = String(drop.attrs.text ?? '');
    if (dropText && !normalize(keepText).includes(normalize(dropText))) {
      keep.attrs.text = keepText ? `${keepText}\n${dropText}` : dropText;
    }
    keep.supersedes = Array.from(new Set([...keep.supersedes, dropId, ...drop.supersedes]));
    keep.aliases = Array.from(new Set([...keep.aliases, ...drop.aliases]));
    keep.importance = Math.max(keep.importance, drop.importance);
    keep.updated_at = NOW();
    this.save(keep);
    for (const e of this.edgesOf(dropId)) {
      const src = e.src === dropId ? keepId : e.src;
      const dst = e.dst === dropId ? keepId : e.dst;
      this.addEdge({ src, dst, rel: e.rel, weight: e.weight });
    }
    this.db.prepare('DELETE FROM edges WHERE src = ? OR dst = ?').run(dropId, dropId);
    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(dropId);
    return true;
  }

  /** 迁旧 memory 库（JSONL）：kind 映射到 rule/event，保留旧 id（dsh:<8位>）。 */
  migrateDsh(files: string[]): { total: number; migrated: number; byKind: Record<string, number> } {
    const entries: Array<Record<string, any>> = [];
    for (const file of files) {
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { entries.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
      }
    }
    entries.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
    this.upsert({ type: 'session', name: '旧 memory 库', body: '从 DSH memory 插件迁入的历史记忆。', id: 'session:dsh-memory', importance: 0.5 });
    const byKind: Record<string, number> = {};
    let migrated = 0;
    for (const e of entries) {
      const id = String(e.id ?? '');
      if (!id) continue;
      const short = id.slice(0, 8);
      const kind = String(e.kind ?? 'note');
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      const isRule = /^(rule|preference|procedure|decision)$/.test(kind);
      const content = String(e.content ?? '').trim();
      if (!content) continue;
      const node = this.upsert({
        type: isRule ? 'rule' : 'event',
        name: oneLine(content, 40),
        body: content,
        id: `dsh:${short}`,
        scope: String(e.scope ?? 'global'),
        aliases: [id, short, ...(Array.isArray(e.tags) ? e.tags.map((t: unknown) => String(t)) : [])],
        attrs: { subtype: isRule ? 'rule' : kind === 'note' ? 'note' : 'fact', dshId: id, dshKind: kind, tags: e.tags ?? [], source: 'dsh-memory' },
        importance: Number(e.importance ?? 0.6),
      });
      if (!isRule) this.addEdge({ src: node.id, dst: 'session:dsh-memory', rel: 'happened_in' });
      migrated += 1;
    }
    return { total: entries.length, migrated, byKind };
  }

  /** 旧库条数核对：JSONL 行数 vs 库里 dsh 节点数。 */
  verifyDshStore(files: string[]): { expected: number; actual: number; ok: boolean } {
    let expected = 0;
    for (const file of files) {
      try { expected += readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length; } catch { /* ignore */ }
    }
    const row = this.db.prepare("SELECT COUNT(*) c FROM nodes WHERE id LIKE 'dsh:%'").get() as { c: number };
    const actual = Number(row.c);
    return { expected, actual, ok: expected === actual };
  }

  /** 冲突检测：同类型、共享话题且语义相反的两条，标 attrs.conflicts，不删除。 */
  detectConflicts(): Array<{ a: string; b: string; type: string; reason: string; textA: string; textB: string }> {
    // 只在强对立词组上判冲突，避免「要/别」这种泛词误报
    const OPPOSITES: Array<[RegExp, RegExp, string]> = [
      [/喜欢|偏爱|爱吃|爱看/, /不喜欢|讨厌|嫌|不爱/, '偏好相反'],
      [/可以|允许/, /不许|禁止|不可以/, '许可相反'],
      [/多发|多贴|随便发/, /少发|别发|不许发/, '发图口径相反'],
      [/记得|记住/, /忘了|别记|不用记/, '记性相反'],
      [/开着|打开|启用/, /关掉|关闭|停用/, '开关口径相反'],
    ];
    const grams = (t: string) => {
      const s = normalize(t).replace(/\d+/g, '');
      const out = new Set<string>();
      for (let i = 0; i + 3 <= s.length; i += 1) out.add(s.slice(i, i + 3));
      return out;
    };
    const tagSet = (n: BrainNode) => new Set(((n.attrs.tags as string[]) ?? []).map((t) => normalize(String(t))));
    // 只扫规则和事实类事件，聊天流水不参与冲突
    const rows = this.db.prepare("SELECT * FROM nodes WHERE type = 'rule' OR (type = 'event' AND json_extract(attrs,'$.subtype') IN ('fact','note'))").all() as Array<Record<string, unknown>>;
    const nodes = rows.map((r) => this.rowToNode(r)).filter((n) => String(n.attrs.text ?? '').length >= 8);
    // 人物名/别名当实体
    const entities = new Set<string>();
    for (const row of this.db.prepare("SELECT name, aliases FROM nodes WHERE type = 'person'").all() as Array<Record<string, unknown>>) {
      entities.add(normalize(String(row.name)));
      for (const a of JSON.parse(String(row.aliases ?? '[]')) as string[]) entities.add(normalize(a));
    }
    const out: Array<{ a: string; b: string; type: string; reason: string; textA: string; textB: string }> = [];
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const A = nodes[i]!;
        const B = nodes[j]!;
        if (A.type !== B.type) continue;
        const ta = String(A.attrs.text ?? '');
        const tb = String(B.attrs.text ?? '');
        // 共享话题：tags 有交集，或去掉数字后至少 2 个 3-gram 相同，或同一人物实体
        const tagsA = tagSet(A); const tagsB = tagSet(B);
        let sharedTags = 0;
        for (const t of tagsA) if (tagsB.has(t)) sharedTags += 1;
        const ga = grams(ta); const gb = grams(tb);
        let sharedGrams = 0;
        for (const g of ga) if (gb.has(g)) { sharedGrams += 1; if (sharedGrams >= 2) break; }
        const na = normalize(ta); const nb = normalize(tb);
        if (sharedTags === 0 && sharedGrams < 4) continue;
        void entities;
        for (const [pos, neg, reason] of OPPOSITES) {
          const aPos = pos.test(na); const aNeg = neg.test(na);
          const bPos = pos.test(nb); const bNeg = neg.test(nb);
          if (!((aPos && bNeg) || (aNeg && bPos))) continue;
          const mark = (node: BrainNode, other: BrainNode) => {
            const list = ((node.attrs.conflicts as Array<{ with: string; reason: string }>) ?? []).filter((c) => c.with !== other.id);
            list.push({ with: other.id, reason });
            node.attrs.conflicts = list;
            this.save(node);
          };
          mark(A, B); mark(B, A);
          out.push({ a: A.id, b: B.id, type: A.type, reason, textA: ta.slice(0, 120), textB: tb.slice(0, 120) });
          break;
        }
      }
    }
    return out;
  }

  /** 规则冲突（必须升级给主人裁决，不许自动选）。 */
  ruleConflicts(): Array<{ a: BrainNode; b: BrainNode; reason: string }> {
    const rows = this.db.prepare("SELECT * FROM nodes WHERE type = 'rule'").all() as Array<Record<string, unknown>>;
    const nodes = rows.map((r) => this.rowToNode(r));
    const out: Array<{ a: BrainNode; b: BrainNode; reason: string }> = [];
    const seen = new Set<string>();
    for (const n of nodes) {
      for (const c of ((n.attrs.conflicts as Array<{ with?: string; reason?: string }>) ?? [])) {
        if (!c.with) continue;
        const other = this.get(c.with);
        if (!other || other.type !== 'rule') continue;
        const key = [n.id, other.id].sort().join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ a: n, b: other, reason: c.reason ?? '冲突' });
      }
    }
    return out;
  }

  private insert(node: BrainNode): void {
    if (this.get(node.id)) console.error('[brain] 插入前已存在同 id：', node.id, node.type);
    this.db
      .prepare('INSERT INTO nodes(id,type,name,aliases,attrs,scope,supersedes,importance,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(node.id, node.type, node.name, JSON.stringify(node.aliases), JSON.stringify(node.attrs), node.scope, JSON.stringify(node.supersedes), node.importance, node.updated_at);
  }

  private save(node: BrainNode): void {
    this.db
      .prepare('UPDATE nodes SET name=?, aliases=?, attrs=?, scope=?, supersedes=?, importance=?, updated_at=? WHERE id=?')
      .run(node.name, JSON.stringify(node.aliases), JSON.stringify(node.attrs), node.scope, JSON.stringify(node.supersedes), node.importance, node.updated_at, node.id);
  }

  addEdge(edge: Omit<BrainEdge, 'created_at' | 'weight'> & { weight?: number; created_at?: string }): void {
    if (!edge.src || !edge.dst || edge.src === edge.dst) return;
    this.db
      .prepare('INSERT OR IGNORE INTO edges(src,dst,rel,weight,created_at) VALUES (?,?,?,?,?)')
      .run(edge.src, edge.dst, edge.rel, edge.weight ?? 1, edge.created_at ?? NOW());
  }

  edgesOf(id: string): BrainEdge[] {
    const rows = this.db.prepare('SELECT * FROM edges WHERE src = ? OR dst = ?').all(id, id) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ src: String(r.src), dst: String(r.dst), rel: String(r.rel) as BrainRel, weight: Number(r.weight), created_at: String(r.created_at) }));
  }

  count(type?: BrainNodeType): number {
    const row = type
      ? (this.db.prepare('SELECT COUNT(*) c FROM nodes WHERE type = ?').get(type) as { c: number })
      : (this.db.prepare('SELECT COUNT(*) c FROM nodes').get() as { c: number });
    return Number(row.c);
  }

  stats(): Record<string, number> {
    const out: Record<string, number> = { nodes: this.count(), edges: Number((this.db.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c) };
    for (const t of ['account', 'person', 'session', 'event', 'promise', 'rule', 'material'] as BrainNodeType[]) out[t] = this.count(t);
    return out;
  }

  /**
   * 写入一个节点：同 type 同 scope 且相似度 >= 0.9 就合并进旧节点（保留旧 id，记 supersedes），否则新增。
   */
  upsert(input: {
    type: BrainNodeType;
    name: string;
    body?: string;
    scope?: string;
    aliases?: string[];
    attrs?: Record<string, unknown>;
    importance?: number;
    id?: string;
  }): { id: string; merged: boolean; superseded?: string } {
    const scope = input.scope ?? 'global';
    const text = [input.name, input.body ?? ''].join(' ');
    const candidates = this.db
      .prepare('SELECT * FROM nodes WHERE type = ? AND scope = ? ORDER BY updated_at DESC LIMIT 300')
      .all(input.type, scope) as Array<Record<string, unknown>>;
    let best: { node: BrainNode; score: number } | undefined;
    for (const row of candidates) {
      const node = this.rowToNode(row);
      if (normalize(node.name) === normalize(input.name)) {
        best = { node, score: 1 };
        break;
      }
      const score = similarity(text, `${node.name} ${String(node.attrs.text ?? '')}`);
      const threshold = input.type === "material" ? 0.6 : 0.9;
      if (score >= threshold && (!best || score > best.score)) best = { node, score };
    }
    const newId = input.id ?? `${input.type}:${sha(normalize(input.name) || text)}`;
    if (!best) {
      const byId = this.get(newId);
      if (byId) best = { node: byId, score: 1 };
    }
    if (best) {
      const old = best.node;
      const oldText = String(old.attrs.text ?? '');
      if (input.body && !normalize(oldText).includes(normalize(input.body))) {
        old.attrs.text = oldText && !oldText.endsWith('\n') ? `${oldText}\n${input.body}` : `${oldText}${input.body}`;
      }
      if (input.attrs) old.attrs = { ...old.attrs, ...input.attrs, text: old.attrs.text };
      old.aliases = Array.from(new Set([...old.aliases, ...(input.aliases ?? [])]));
      if (!old.supersedes.includes(newId)) old.supersedes.push(newId);
      old.importance = Math.max(old.importance, input.importance ?? 0.5);
      old.updated_at = NOW();
      this.save(old);
      return { id: old.id, merged: true, superseded: newId };
    }
    const node: BrainNode = {
      id: newId,
      type: input.type,
      name: input.name,
      aliases: input.aliases ?? [],
      attrs: { ...(input.attrs ?? {}), ...(input.body ? { text: input.body } : {}) },
      scope,
      supersedes: [],
      importance: input.importance ?? 0.5,
      updated_at: NOW(),
    };
    this.insert(node);
    return { id: node.id, merged: false };
  }

  /** 解析平台账号到 person id（走 alias_of 边）。 */
  personOfAccount(platform: string, accountId: string): string | undefined {
    const accountNode = `account:${platform}:${accountId}`;
    const row = this.db.prepare("SELECT dst FROM edges WHERE src = ? AND rel = 'alias_of'").get(accountNode) as { dst: string } | undefined;
    return row?.dst;
  }

  private personName(id: string): string {
    return this.get(id)?.name ?? id;
  }

  private edgePath(id: string): string {
    const edges = this.edgesOf(id).slice(0, 3);
    if (!edges.length) return '';
    return edges
      .map((e) => {
        const other = e.src === id ? e.dst : e.src;
        const dir = e.src === id ? '→' : '←';
        return `${dir}${e.rel} ${this.get(other)?.name ?? other}`;
      })
      .join('；');
  }

  /** 检索：带命中词、相似度、边路径；每条摘要 <= 120 字。 */
  /** 检索：默认屏蔽 material 和 state，分数 <0.35 不回；命中冲突方时把裁决排在原文前面。 */
  /** 检索：实体名/别名精确匹配强制置顶；前缀 ×2；正文命中 ×0.5；纯实体名只给卡片+承诺+5 条事件。 */
  search(query: string, options: { limit?: number; type?: BrainNodeType; includeChat?: boolean; includeMaterial?: boolean; minScore?: number } = {}): SearchHit[] {
    const limit = options.limit ?? 5;
    const minScore = options.minScore ?? 0.35;
    const raw = String(query ?? '').trim();
    if (!raw) return [];
    const normRaw = normalize(raw);
    const spaced = raw.split(/\s+/).filter(Boolean);
    const tokens = spaced.length > 1 ? spaced.map((t) => normalize(t)) : Array.from(new Set([normRaw, ...Array.from({ length: Math.max(0, normRaw.length - 1) }, (_, i) => normRaw.slice(i, i + 2))])).filter(Boolean);
    const short = raw.length <= 4;

    // ── 实体识别：person / account / session 的 name 或 aliases 精确/前缀匹配 ──
    const entRows = this.db.prepare("SELECT * FROM nodes WHERE type IN ('person','account','session') ORDER BY importance DESC LIMIT 800").all() as Array<Record<string, unknown>>;
    let exactEntity: BrainNode | undefined;
    let prefixEntity: BrainNode | undefined;
    for (const row of entRows) {
      const node = this.rowToNode(row);
      const names = [node.name, ...node.aliases].map((n) => normalize(n));
      if (names.includes(normRaw)) { if (!exactEntity) exactEntity = node; }
      else if (!prefixEntity && names.some((n) => n.startsWith(normRaw))) prefixEntity = node;
    }
    // 纯实体名（≤8 字）只给：实体卡 + 承诺 + 最近 5 条事件
    if (exactEntity && exactEntity.type === 'person' && raw.length <= 8) {
      return this.entityBundle(exactEntity.id, limit);
    }

    const sql = options.type
      ? 'SELECT * FROM nodes WHERE type = ? ORDER BY importance DESC, updated_at DESC LIMIT 3000'
      : options.includeMaterial
        ? "SELECT * FROM nodes WHERE id NOT LIKE 'state:%' ORDER BY importance DESC, updated_at DESC LIMIT 3000"
        : "SELECT * FROM nodes WHERE type NOT IN ('material') AND id NOT LIKE 'state:%' ORDER BY importance DESC, updated_at DESC LIMIT 3000";
    const rows = this.db.prepare(sql).all(...(options.type ? [options.type] : [])) as Array<Record<string, unknown>>;
    const hits: Array<SearchHit & { importance: number }> = [];
    for (const row of rows) {
      const node = this.rowToNode(row);
      if (!options.type && !options.includeMaterial && node.type === 'material') continue;
      if (!options.type && node.id.startsWith('state:')) continue;
      if (!options.includeChat && node.attrs.subtype === 'chat') continue;
      const nameN = normalize(node.name);
      const aliasN = node.aliases.map((a) => normalize(a));
      const bodyN = normalize(String(node.attrs.text ?? ''));
      const titleExact = short && (nameN === normRaw || aliasN.some((a) => a === normRaw));
      const titleHit = nameN.includes(normRaw) || aliasN.some((a) => a.includes(normRaw));
      const prefixHit = nameN.startsWith(normRaw) || aliasN.some((a) => a.startsWith(normRaw));
      const bodyHits = tokens.filter((t) => t && bodyN.includes(t));
      if (!titleExact && !titleHit && bodyHits.length === 0) continue;
      const matched = Array.from(new Set([titleHit ? raw : '', ...tokens.filter((t) => bodyHits.includes(t) || (titleHit && normRaw.includes(t)))]));
      let score: number;
      if (titleHit || titleExact) {
        const base = titleExact ? 1.2 : 0.7;
        score = prefixHit ? base * 2 : base;
        score += Math.min(0.45, bodyHits.length * 0.15);
      } else {
        // 只有正文顺带提到：打折，压不过实体和标题命中
        score = Math.min(0.45, bodyHits.length * 0.15) * 0.5;
      }
      score = Number(score.toFixed(3));
      if (score < minScore) continue;
      hits.push({ id: node.id, type: node.type, name: node.name, summary: oneLine(`${node.name} ${bodyN ? String(node.attrs.text ?? '') : ''}`, 120), score, matched: matched.filter(Boolean), path: this.edgePath(node.id), importance: node.importance });
    }
    hits.sort((a, b) => b.score - a.score || b.importance - a.importance);
    const kept: Array<SearchHit & { importance: number; related: number }> = [];
    for (const hit of hits) {
      const dup = kept.find((k) => k.type === hit.type && similarity(k.summary, hit.summary) >= 0.85);
      if (dup) { dup.related += 1; continue; }
      kept.push({ ...hit, related: 0 });
      if (kept.length >= limit) break;
    }
    // 精确实体强制第一（不参与分数比较）；前缀实体排最前
    const forced = exactEntity ?? prefixEntity;
    let head: SearchHit[] = [];
    if (forced) {
      head = [{ id: forced.id, type: forced.type, name: forced.name, summary: oneLine(String(forced.attrs.text ?? forced.name), 120), score: exactEntity ? 2 : 1.6, matched: [raw], path: this.edgePath(forced.id), related: 0 }];
    }
    // 裁决节点：命中任何一方时，把裁决排在原文前面
    const ids = kept.map((h) => h.id);
    if (ids.length) {
      const rulings = (this.db.prepare("SELECT * FROM nodes WHERE type = 'event' AND json_extract(attrs,'$.subtype') = 'ruling'").all() as Array<Record<string, unknown>>)
        .map((r) => this.rowToNode(r))
        .filter((n) => ((n.attrs.parties as string[]) ?? []).some((p) => ids.includes(p) || head.some((h) => h.id === p)));
      for (const n of rulings) {
        head.push({ id: n.id, type: n.type, name: n.name, summary: oneLine(String(n.attrs.text ?? n.name), 120), score: 1.5, matched: [raw], path: this.edgePath(n.id), related: 0 });
        for (const p of ((n.attrs.parties as string[]) ?? [])) {
          if (head.some((h) => h.id === p)) continue;
          const pn = this.get(p);
          if (!pn) continue;
          head.push({ id: pn.id, type: pn.type, name: pn.name, summary: oneLine(String(pn.attrs.text ?? pn.name), 120), score: 1.4, matched: [raw], path: this.edgePath(pn.id), related: 0 });
        }
      }
    }
    const headIds = new Set(head.map((h) => h.id));
    return [...head, ...kept.filter((k) => !headIds.has(k.id)).map(({ importance: _i, ...h }) => h)].slice(0, Math.max(limit, head.length));
  }

  /** 实体卡包：本人 + 身上承诺 + 最近 5 条事件（纯实体名查询专用）。 */
  entityBundle(id: string, limit = 7): SearchHit[] {
    const person = this.get(id);
    if (!person) return [];
    const out: SearchHit[] = [{ id: person.id, type: person.type, name: person.name, summary: oneLine(String(person.attrs.text ?? person.name), 120), score: 2, matched: [person.name], path: this.edgePath(person.id), related: 0 }];
    const promises = (this.db.prepare("SELECT n.* FROM nodes n JOIN edges e ON e.src = n.id WHERE e.rel = 'promise_of' AND e.dst = ? AND n.type = 'promise'").all(id) as Array<Record<string, unknown>>).map((r) => this.rowToNode(r));
    for (const p of promises) out.push({ id: p.id, type: p.type, name: p.name, summary: oneLine(String(p.attrs.text ?? p.name), 120), score: 1.3, matched: [person.name], path: this.edgePath(p.id), related: 0 });
    const sessions = (this.db.prepare("SELECT dst FROM edges WHERE rel = 'member_of' AND src = ?").all(id) as Array<{ dst: string }>).map((r) => r.dst);
    // 会话名里带本人名字的也算（群/记录文件常这样）
    for (const row of this.db.prepare("SELECT id, name FROM nodes WHERE type = 'session'").all() as Array<{ id: string; name: string }>) {
      if (normalize(row.name).includes(normalize(person.name)) && !sessions.includes(row.id)) sessions.push(row.id);
    }
    const whoNames = new Set([person.name, ...person.aliases].map((x) => String(x)));
    let events: BrainNode[] = [];
    if (sessions.length) {
      const marks = sessions.map(() => '?').join(',');
      const sql = "SELECT * FROM nodes WHERE type = 'event' AND json_extract(attrs,'$.session') IN (" + marks + ') ORDER BY updated_at DESC LIMIT 80';
      const rows = this.db.prepare(sql).all(...sessions) as Array<Record<string, unknown>>;
      events = rows
        .map((r) => this.rowToNode(r))
        .filter((n) => whoNames.has(String(n.attrs.who ?? '')) || normalize(String(n.attrs.text ?? '')).includes(normalize(person.name)))
        .slice(0, 5);
      if (!events.length) events = rows.map((r) => this.rowToNode(r)).slice(0, 5);
    }
    if (!events.length) {
      const name = normalize(person.name);
      const rows = this.db.prepare("SELECT * FROM nodes WHERE type = 'event' ORDER BY updated_at DESC LIMIT 200").all() as Array<Record<string, unknown>>;
      events = rows.map((r) => this.rowToNode(r)).filter((n) => normalize(String(n.attrs.text ?? '')).includes(name)).slice(0, 5);
    }
    for (const e of events) out.push({ id: e.id, type: e.type, name: e.name, summary: oneLine(String(e.attrs.text ?? e.name), 120), score: 1.1, matched: [person.name], path: this.edgePath(e.id), related: 0 });
    return out.slice(0, Math.max(limit, out.length));
  }
  /** 状态槽：覆盖式更新。 */
  saveState(slots: Record<string, string>): void {
    const body = ['当前任务', '进度', '下一步', '阻塞', '未兑现承诺']
      .filter((k) => slots[k]?.trim())
      .map((k) => `${k}：${(slots[k] ?? '').trim()}`)
      .join('\n');
    const existing = this.get('state:control');
    if (existing) {
      existing.attrs.slots = slots;
      existing.attrs.text = oneLine(body, 400);
      existing.updated_at = NOW();
      this.save(existing);
      return;
    }
    this.insert({
      id: 'state:control',
      type: 'session',
      name: '控制中枢状态',
      aliases: [],
      attrs: { slots, text: oneLine(body, 400) },
      scope: 'global',
      supersedes: [],
      importance: 1,
      updated_at: NOW(),
    });
  }

  stateText(): string {
    const node = this.get('state:control');
    return String(node?.attrs.text ?? '').slice(0, 400);
  }

  private drawerCapacity(brain: string): number {
    const row = this.db.prepare('SELECT capacity FROM drawers WHERE brain = ?').get(brain) as { capacity: number } | undefined;
    return Number(row?.capacity ?? 0);
  }

  private rulesText(): string {
    const cap = this.drawerCapacity('硬规则');
    const rows = this.db.prepare("SELECT * FROM nodes WHERE type = 'rule' ORDER BY importance DESC, updated_at DESC").all() as Array<Record<string, unknown>>;
    const lines: string[] = [];
    let used = 0;
    for (const row of rows) {
      const node = this.rowToNode(row);
      const line = `- ${String(node.attrs.text ?? node.name).replace(/\s+/g, ' ').trim()}`;
      if (used + line.length + 1 > cap) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }

  private summaryText(): string {
    const cap = this.drawerCapacity('海马体');
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE (type = 'event' AND json_extract(attrs,'$.subtype') = 'fact')
            OR (type = 'promise' AND json_extract(attrs,'$.done') = 0)
         ORDER BY importance DESC, updated_at DESC LIMIT 200`,
      )
      .all() as Array<Record<string, unknown>>;
    const nodes = rows.map((r) => this.rowToNode(r));
    const withState = nodes.map((node) => {
      const conflicts = (node.attrs.conflicts as Array<{ with?: string }>) ?? [];
      const others = conflicts.map((c) => this.get(c.with ?? '')).filter(Boolean) as BrainNode[];
      const newer = others.filter((o) => o.updated_at > node.updated_at).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
      return { node, newer };
    });
    withState.sort((a, b) => Number(Boolean(a.newer)) - Number(Boolean(b.newer)) || b.node.importance - a.node.importance);
    const lines: string[] = [];
    let used = 0;
    for (const { node, newer } of withState) {
      const text = String(node.attrs.text ?? node.name).replace(/\s+/g, ' ').trim();
      const anno = newer ? `（已被 ${oneLine(newer.name, 12)} 更新）` : '';
      const line = `- [${node.id}] ${anno}${oneLine(text, 70)}`;
      if (used + line.length + 1 > cap) break;
      lines.push(line);
      used += line.length + 1;
    }
    const out = lines.join('\n');
    return out.length >= cap ? out.slice(0, cap) : out + '\n'.repeat(cap - out.length);
  }

  /** 主 agent（非 QQ 会话）用的注入块：控制中枢状态 + 全部硬规则。 */
  mainContext(): { text: string; chars: number } {
    const state = this.stateText();
    const rules = this.rulesText();
    const parts: string[] = [];
    if (state) parts.push(`【控制中枢·当前状态】\n${state}`);
    if (rules) parts.push(`【硬规则（脑内星图）】\n${rules}`);
    const text = parts.join('\n\n');
    return { text, chars: text.length };
  }

  /** 三层注入：全量固定开销与库容量无关（每层都有硬预算）。 */
  buildContext(peerId: string, peerName?: string): { text: string; chars: number; layers: { state: number; person: number; rules: number; summary: number } } {
    const personId = this.personOfAccount('qq', peerId) ?? `person:${peerId}`;
    const person = this.get(personId);
    const card = String(person?.attrs.text ?? '');
    const personCap = this.drawerCapacity('语言中枢');
    const personText = card.length > personCap ? card.slice(0, personCap) : card;

    const state = this.stateText();
    const rules = this.rulesText();
    const summary = this.summaryText();

    const sections: string[] = [];
    if (state) sections.push(`【控制中枢·当前状态】\n${state}`);
    if (personText) sections.push(`【语言中枢·${peerName ?? this.personName(personId)}】\n${personText}`);
    if (rules) sections.push(`【硬规则】\n${rules}`);
    if (summary) sections.push(`【海马体摘要】\n${summary}`);
    const rc = this.ruleConflicts();
    if (rc.length) {
      const q = rc.slice(0, 3).map(({ a, b, reason }) =>
        `- 冲突（${reason}）\n  A ${a.id}：${oneLine(String(a.attrs.text ?? a.name), 90)}\n  B ${b.id}：${oneLine(String(b.attrs.text ?? b.name), 90)}`,
      ).join('\n');
      sections.push(`【待裁决·规则冲突】\n${q}\n这两条互相矛盾，不要自己裁决；把原文摆出来问主人保留哪一条。`);
    }
    const text = sections.join('\n\n');
    return {
      text,
      chars: text.length,
      layers: { state: state.length, person: personText.length, rules: rules.length, summary: summary.length },
    };
  }

  /** 写入记忆标记（她回复里的 [记:]/[人物:]/[承诺:]/[日记:]）。 */
  write(kind: 'fact' | 'rule' | 'person' | 'promise' | 'diary', text: string, peerId: string, peerName?: string): string {
    const body = text.replace(/\s+/g, ' ').trim();
    if (!body) return '';
    const today = new Date().toISOString().slice(0, 10);
    if (kind === 'person') {
      const personId = this.personOfAccount('qq', peerId) ?? `person:${peerId}`;
      const person = this.get(personId);
      if (person) {
        const old = String(person.attrs.text ?? '');
        person.attrs.text = `${old}\n- ${today} ${body}`;
        person.updated_at = NOW();
        this.save(person);
        return person.id;
      }
      return this.upsert({ type: 'person', name: peerName ?? peerId, body: `- ${today} ${body}`, id: `person:${peerId}`, importance: 0.8 }).id;
    }
    if (kind === 'rule') {
      const r = this.upsert({ type: 'rule', name: oneLine(body, 30), body: `- ${today} ${body}`, attrs: { source: 'marker' }, importance: 0.9 });
      return r.id;
    }
    if (kind === 'promise') {
      const owner = this.personOfAccount('qq', peerId) ?? 'person:self';
      const r = this.upsert({ type: 'promise', name: oneLine(body, 40), body: `- ${today} ${body}`, attrs: { done: 0 }, importance: 0.85 });
      this.addEdge({ src: r.id, dst: owner, rel: 'promise_of', weight: 1 });
      return r.id;
    }
    // event 只记发生过的事；带指令性的内容一律落 rule
    const imperative = kind === 'fact' && /不许|禁止|不要|必须|应当|应该|别老|别再|记得要/.test(body);
    if (imperative) {
      const r = this.upsert({ type: 'rule', name: oneLine(body, 30), body: `- ${today} ${body}`, attrs: { source: 'marker' }, importance: 0.9 });
      return r.id;
    }
    const subtype = kind === 'diary' ? 'diary' : 'fact';
    const sessionId = kind === 'diary' ? `session:diary:${today}` : 'session:facts';
    const r = this.upsert({ type: 'event', name: oneLine(body, 40), body: `- ${today} ${body}`, attrs: { subtype }, importance: kind === 'fact' ? 0.7 : 0.6 });
    this.addEdge({ src: r.id, dst: sessionId, rel: 'happened_in' });
    return r.id;
  }

  /** 读 drawers 给星图/调试用。 */
  drawers(): Array<{ brain: string; types: string; strategy: string; capacity: number }> {
    return this.db.prepare('SELECT * FROM drawers').all() as Array<{ brain: string; types: string; strategy: string; capacity: number }>;
  }

  /** 星图数据：节点+边，全部来自表。 */
  graph(limit = 800): { nodes: Array<{ id: string; type: string; name: string; importance: number }>; edges: BrainEdge[]; stats: Record<string, number> } {
    const nodes = this.db.prepare('SELECT id, type, name, importance FROM nodes ORDER BY importance DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    const ids = new Set(nodes.map((n) => String(n.id)));
    const edges = (this.db.prepare('SELECT * FROM edges').all() as Array<Record<string, unknown>>)
      .map((r) => ({ src: String(r.src), dst: String(r.dst), rel: String(r.rel) as BrainRel, weight: Number(r.weight), created_at: String(r.created_at) }))
      .filter((e) => ids.has(e.src) && ids.has(e.dst));
    return {
      nodes: nodes.map((n) => ({ id: String(n.id), type: String(n.type), name: String(n.name), importance: Number(n.importance) })),
      edges,
      stats: this.stats(),
    };
  }

  /**
  /** 落一条裁决节点：冲突双方、结果、裁决人、时间、理由；双方打上 rulingId。 */
  addRuling(parties: string[], input: { decision: string; decider?: string; reason?: string }): string {
    const at = NOW();
    const decider = input.decider ?? '大肥鱼';
    const reason = input.reason ?? '';
    const name = `裁决：${oneLine(input.decision, 30)}`;
    const text = `裁决人 ${decider}；时间 ${at}；冲突方 ${parties.join(' / ')}；结果：${input.decision}${reason ? `；理由：${reason}` : ''}`;
    const r = this.upsert({ type: 'event', name, body: text, attrs: { subtype: 'ruling', parties, decision: input.decision, decider, reason, at }, importance: 0.95 });
    for (const p of parties) {
      const n = this.get(p);
      if (!n) continue;
      n.attrs.rulingId = r.id;
      n.attrs.conflicts = [];
      this.save(n);
    }
    return r.id;
  }

  /**
   * 平台巡看流水：原文按天归档到 记忆/归档/巡看流水-YYYY-MM-DD.md，
   * 每天只留一条摘要事件；material 不再存 OCR 流水。
   */
  archivePlatformFeed(feedFile: string, archiveDir: string): { days: number; lines: number; removed: number } {
    let text = '';
    try { text = readFileSync(feedFile, 'utf8'); } catch { return { days: 0, lines: 0, removed: 0 }; }
    const byDay = new Map<string, string[]>();
    for (const raw of text.split('\n')) {
      const line = raw.replace(/^-\s*/, '').trim();
      if (!line) continue;
      const m = line.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
      const day = m ? `${m[1]}-${(m[2] ?? '').padStart(2, '0')}-${(m[3] ?? '').padStart(2, '0')}` : 'unknown';
      const arr = byDay.get(day) ?? [];
      arr.push(line);
      byDay.set(day, arr);
    }
    mkdirSync(archiveDir, { recursive: true });
    let total = 0;
    let days = 0;
    for (const [day, arr] of byDay) {
      const file = join(archiveDir, `巡看流水-${day}.md`);
      writeFileSync(file, `# 巡看流水 ${day}\n\n` + arr.join('\n\n') + '\n', 'utf8');
      const platforms = Array.from(new Set(arr.map((l) => (l.match(/\[([^\]]+)\]/) ?? [])[1]).filter(Boolean)));
      const first = arr[0] ?? '';
      const last = arr[arr.length - 1] ?? '';
      const span = arr.length ? `${(first.match(/\d{1,2}:\d{2}/) ?? [''])[0]} ~ ${(last.match(/\d{1,2}:\d{2}/) ?? [''])[0]}` : '';
      this.upsert({
        type: 'event',
        name: `巡看流水 ${day}`,
        body: `${day} 自动巡看 ${arr.length} 次（${platforms.join('/') || '未知'}）${span ? `，${span}` : ''}；原文：记忆/归档/巡看流水-${day}.md`,
        id: `event:platform-feed:${day}`,
        attrs: { subtype: 'platform-feed', day, count: arr.length, platforms, archive: `记忆/归档/巡看流水-${day}.md` },
        importance: 0.3,
      });
      days += 1;
      total += arr.length;
    }
    const removed = this.db.prepare("DELETE FROM nodes WHERE type = 'material' AND json_extract(attrs,'$.subtype') = 'platform'").run();
    this.db.prepare("DELETE FROM edges WHERE src NOT IN (SELECT id FROM nodes)").run();
    return { days, lines: total, removed: Number(removed.changes ?? 0) };
  }

  /**
   * 从 记忆/ Markdown 迁移。可重复跑：重复条目会被合并（相似度 >= 0.9）。
   */
  migrate(memoryDir: string, diaryDir: string): Record<string, number> {
    const counts = { person: 0, account: 0, promise: 0, rule: 0, fact: 0, diary: 0, session: 0, event: 0, material: 0, merged: 0 };
    const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
    const self = this.upsert({ type: 'person', name: '大肥鱼', body: '我自己：QQ 100000002，鱼腚本腚。', id: 'person:self', importance: 1 }).id;
    const platformSession = this.upsert({ type: 'event', name: '平台自动巡看', body: '抖音/微信自动巡看产生的素材来源。', id: 'event:platform:auto', attrs: { subtype: 'platform' }, importance: 0.3 }).id;

    // 1) 人物 + 账号 + alias_of
    const index = JSON.parse(read(join(memoryDir, 'people', 'index.json')) || '{"people":{}}') as {
      people?: Record<string, { name?: string; kind?: string; accounts?: Array<{ platform?: string; id?: string; nick?: string }> }>;
    };
    for (const [personId, person] of Object.entries(index.people ?? {})) {
      const cardPath = join(memoryDir, 'people', `${personId}.md`);
      const card = read(cardPath);
      const r = this.upsert({
        type: 'person',
        name: person.name ?? personId,
        body: card,
        id: `person:${personId}`,
        attrs: { kind: person.kind ?? 'person', personId },
        importance: 0.9,
      });
      counts.person += 1;
      if (r.merged) counts.merged += 1;
      for (const acc of person.accounts ?? []) {
        if (!acc.platform || !acc.id) continue;
        const accNode = this.upsert({
          type: 'account',
          name: `${acc.platform}:${acc.id}`,
          body: `${acc.nick ?? ''}（${acc.platform} ${acc.id}）`,
          id: `account:${acc.platform}:${acc.id}`,
          attrs: { platform: acc.platform, accountId: acc.id, nick: acc.nick ?? '' },
          importance: 0.6,
        });
        counts.account += 1;
        this.addEdge({ src: accNode.id, dst: r.id, rel: 'alias_of' });
      }
    }
    // 没有 index 的人物卡也要进
    const peopleDir = join(memoryDir, 'people');
    if (existsSync(peopleDir)) {
      for (const file of readdirSync(peopleDir).filter((f) => f.endsWith('.md'))) {
        const personId = file.replace(/\.md$/, '');
        if (index.people?.[personId]) continue;
        const card = read(join(peopleDir, file));
        this.upsert({ type: 'person', name: card.match(/^#\s*(.+?)（/)?.[1] ?? personId, body: card, id: `person:${personId}`, importance: 0.8 });
        counts.person += 1;
      }
    }

    // 2) 承诺
    const promises = read(join(memoryDir, 'promises.md'));
    for (const line of promises.split('\n')) {
      const m = line.match(/^-\s*\[([ x])\]\s*(\d{4}-\d{2}-\d{2})?\s*(.+)$/);
      if (!m) continue;
      const done = m[1] === 'x';
      const text = (m[3] ?? '').trim();
      const r = this.upsert({ type: 'promise', name: oneLine(text, 40), body: text, attrs: { done: done ? 1 : 0, date: m[2] ?? '' }, importance: 0.85 });
      if (r.merged) counts.merged += 1;
      const owner = Object.entries(index.people ?? {}).find(([pid, p]) => text.includes(p.name ?? pid))?.[0];
      this.addEdge({ src: r.id, dst: owner ? `person:${owner}` : self, rel: 'promise_of' });
      counts.promise += 1;
    }

    // 3) 事实与规则（facts.md 按小节分）
    const facts = read(join(memoryDir, 'facts.md'));
    let section = '';
    for (const raw of facts.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('## ')) { section = line.slice(3); continue; }
      if (!line.startsWith('- ')) continue;
      const text = line.slice(2).trim();
      if (!text) continue;
      if (/规矩|规则|原则|禁令|不要|不许/.test(section)) {
        this.upsert({ type: 'rule', name: oneLine(text, 30), body: text, attrs: { section }, importance: 0.95 });
        counts.rule += 1;
      } else {
        const r = this.upsert({ type: 'event', name: oneLine(text, 30), body: text, attrs: { subtype: 'fact', section }, importance: 0.75 });
        if (r.merged) counts.merged += 1;
        this.addEdge({ src: r.id, dst: 'session:facts', rel: 'happened_in' });
        counts.fact += 1;
      }
    }
    this.upsert({ type: 'session', name: '长期事实', body: '由 [记:] 标记写入的事实集合。', id: 'session:facts', importance: 0.5 });

    // 4) 日记 → event + session:diary:<date>
    if (existsSync(diaryDir)) {
      for (const file of readdirSync(diaryDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))) {
        const date = file.replace(/\.md$/, '');
        const sessionId = this.upsert({ type: 'session', name: `日记 ${date}`, body: `# ${date}`, id: `session:diary:${date}`, importance: 0.45 }).id;
        for (const raw of read(join(diaryDir, file)).split('\n')) {
          const line = raw.replace(/^-\s*/, '').trim();
          if (!line || line.startsWith('#')) continue;
          const r = this.upsert({ type: 'event', name: oneLine(line, 30), body: line, attrs: { subtype: 'diary', date }, importance: 0.6 });
          if (r.merged) counts.merged += 1;
          this.addEdge({ src: r.id, dst: sessionId, rel: 'happened_in' });
          counts.diary += 1;
        }
      }
    }

    // 5) 会话记录 → session + event + member_of
    const recordsDir = join(memoryDir, '记录');
    const accountMap = new Map<string, string>();
    for (const [personId, person] of Object.entries(index.people ?? {})) {
      for (const acc of person.accounts ?? []) if (acc.id) accountMap.set(String(acc.id), `person:${personId}`);
    }
    if (existsSync(recordsDir)) {
      for (const file of readdirSync(recordsDir).filter((f) => f.endsWith('.md'))) {
        const stem = file.replace(/\.md$/, '');
        const sessionId = `session:record:${stem}`;
        const title = (read(join(recordsDir, file)).split('\n')[0] ?? '').replace(/^#\s*/, '') || stem;
        this.upsert({ type: 'session', name: title, body: `记录文件：${file}`, id: sessionId, importance: 0.55 });
        counts.session += 1;
        const members = new Set<string>([self]);
        for (const raw of read(join(recordsDir, file)).split('\n')) {
          const line = raw.trim();
          const m = line.match(/^(\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2})\s+([^:：]{1,20})[:：]\s*(.+)$/);
          if (!m) continue;
          const who = (m[2] ?? '').trim();
          const text = (m[3] ?? '').trim();
          if (!text) continue;
          const personId = /^我$/.test(who) ? self : accountMap.get(who) ?? (Object.entries(index.people ?? {}).find(([pid, p]) => p.name === who)?.[0] ? `person:${Object.entries(index.people ?? {}).find(([pid, p]) => p.name === who)?.[0]}` : undefined);
          if (personId) members.add(personId);
          const r = this.upsert({
            type: 'event',
            name: oneLine(text, 30),
            body: `${m[1]} ${who}：${text}`,
            attrs: { subtype: 'chat', who, at: m[1], session: sessionId },
            scope: sessionId,
            importance: 0.5,
          });
          if (r.merged) counts.merged += 1;
          this.addEdge({ src: r.id, dst: sessionId, rel: 'happened_in' });
          counts.event += 1;
        }
        for (const member of members) this.addEdge({ src: member, dst: sessionId, rel: 'member_of' });
      }
    }

    // 6) 素材：平台见闻是流水 → 归档 + 每天一条摘要事件；只有抖音候选这种具体内容进 material
    const archived = this.archivePlatformFeed(join(memoryDir, '平台见闻.md'), join(memoryDir, '归档'));
    counts.material += 0;
    void archived;
    for (const raw of read(join(memoryDir, '抖音-候选.md')).split('\n')) {
      const line = raw.replace(/^-\s*/, '').trim();
      if (!line || line.startsWith('#')) continue;
      const r = this.upsert({ type: 'material', name: oneLine(line, 30), body: line, attrs: { subtype: 'douyin-candidate', file: '抖音-候选.md' }, importance: 0.5 });
      if (r.merged) counts.merged += 1;
      this.addEdge({ src: r.id, dst: platformSession, rel: 'material_from' });
      counts.material += 1;
    }

    // 7) 往事摘要 → event
    for (const raw of read(join(memoryDir, '往事摘要.md')).split('\n')) {
      const line = raw.replace(/^-\s*/, '').trim();
      if (!line || line.startsWith('#') || line.startsWith('>')) continue;
      const r = this.upsert({ type: 'event', name: oneLine(line, 30), body: line, attrs: { subtype: 'retro' }, importance: 0.6 });
      if (r.merged) counts.merged += 1;
      this.addEdge({ src: r.id, dst: 'session:retro', rel: 'happened_in' });
    }
    this.upsert({ type: 'session', name: '往事摘要', body: '过去几天的聊天摘要。', id: 'session:retro', importance: 0.4 });

    // 确保自指节点存在
    this.upsert({ type: 'person', name: '大肥鱼', body: '我自己：QQ 100000002，鱼腚本腚。', id: 'person:self', importance: 1 });
    return counts;
  }
}
