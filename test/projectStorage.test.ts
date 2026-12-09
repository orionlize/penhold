// 项目本地存储与 git 协同：画布与设计系统存于 <projectRoot>/.penhold/，MCP 自动从本地读取历史数据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-proj-store-home-'));
process.env.DESIGN_MCP_HOME = home;
process.env.DESIGN_MCP_NO_BROWSER = '1';

const { createMcpServer } = await import('../src/server/mcp.ts');
const { Registry } = await import('../src/server/canvas/registry.ts');
const { CANVASES_DIR, INDEX_FILE } = await import('../src/server/paths.ts');
const { SYSTEMS_DIR, defaultSystem, loadSystem, saveSystem } = await import('../src/server/design/systems.ts');
const { blankSystem } = await import('../src/server/design/systemApi.ts');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

type R = { content: Array<{ type: string; text?: string }>; isError?: boolean };

async function session(hub: InstanceType<typeof Registry>, id: string, cwd: string) {
  const server = createMcpServer(hub, { id, cwd, ancestors: [] });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(b);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as R;
    const text = r.content.find((x) => x.type === 'text')?.text ?? '';
    return { r, text, json: r.isError ? undefined : JSON.parse(text) };
  };
}

test('画布与设计系统写入项目根 .penhold/，生成 .gitignore，且 JSON 适合 git 提交', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-git-repo-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const sub = path.join(repo, 'packages', 'web');
  fs.mkdirSync(sub, { recursive: true });

  const hub = new Registry();
  const fake = { readyState: 1, send: () => {} } as never;
  const call = await session(hub, 's1', sub);

  // 在子目录打开新画布：应落在 git 仓库根的 .penhold/canvases/<id>/
  const opened = await call('canvas_open', { new: true, title: '第一轮设计' });
  assert.ok(!opened.r.isError, opened.text);
  const id = opened.json.canvas_id as string;
  const c = hub.get(id);
  c.clients.add(fake);

  const expectedDir = path.join(repo, '.penhold', 'canvases', id);
  assert.equal(c.dir, expectedDir);
  assert.ok(!fs.existsSync(path.join(CANVASES_DIR, id)), '不应写入全局 ~/.penhold/canvases/');
  assert.ok(!fs.existsSync(path.join(sub, '.penhold')), '不应在子目录另建 .penhold/');

  // .penhold/.gitignore 应忽略运行态文件
  const gi = fs.readFileSync(path.join(repo, '.penhold', '.gitignore'), 'utf8');
  for (const pat of ['**/.lock', '**/ui.json', '**/ops.jsonl', '**/changes.jsonl', '**/user_base.json', '**/snapshots/', '**/exports/']) {
    assert.ok(gi.includes(pat), `.gitignore 应包含 ${pat}`);
  }

  // 写入设计内容与批注，然后落盘
  const plan = await call('design_plan', {
    enough_info: '单元测试：验证项目本地存储与 git 协同行为',
    user_style: '单元测试：极简浅色风格',
    pages: [{ name: '登录页', width: 390 }],
  });
  assert.ok(!plan.r.isError, plan.text);
  const fid = plan.json.pages[0].frame_id as string;
  assert.ok(!(await call('node_insert', { parent_id: fid, jsx: '<text textStyle="heading2" fontSize={28}>欢迎回来</text>' })).r.isError);
  assert.ok(!(await call('design_annotate', { add: [{ kind: 'note', frame: fid, at: [0, -140], text: '登录流程说明' }] })).r.isError);
  c.markChecked([fid]);
  c.close();

  // design.json 与 annotations.json 为多行格式化 JSON，便于 git diff
  const designRaw = fs.readFileSync(path.join(expectedDir, 'design.json'), 'utf8');
  assert.ok(designRaw.includes('\n  '), 'design.json 应缩进格式化');
  const notesRaw = fs.readFileSync(path.join(expectedDir, 'annotations.json'), 'utf8');
  assert.ok(notesRaw.includes('\n  '), 'annotations.json 应缩进格式化');

  // session.json 不含本机绝对路径 cwd 与本地会话 aliases
  const sessionJson = JSON.parse(fs.readFileSync(path.join(expectedDir, 'session.json'), 'utf8'));
  assert.equal(sessionJson.cwd, undefined, '项目本地 session.json 不应写入 cwd');
  assert.equal(sessionJson.aliases, undefined, '项目本地 session.json 不应写入 aliases');
  assert.equal(sessionJson.title, '第一轮设计');
});

test('模拟新机器 git clone：清空 ~/.penhold 索引与运行态文件后，MCP 自动从项目 .penhold/ 读取历史画布与设计系统', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-git-clone-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const sub = path.join(repo, 'src');
  fs.mkdirSync(sub, { recursive: true });

  // 机器 A：创建画布与设计系统
  const hubA = new Registry();
  const fake = { readyState: 1, send: () => {} } as never;
  const callA = await session(hubA, 'a1', repo);
  const opened = await callA('canvas_open', { new: true, title: '历史迭代 v1' });
  const id = opened.json.canvas_id as string;
  const c = hubA.get(id);
  c.clients.add(fake);

  const ds = blankSystem({ id: 'repo-ds', name: '项目系统', device: 'mobile', primary: '#2563eb' });
  saveSystem(ds, false, repo);
  const dsRes = await callA('design_system', { action: 'install', id: 'repo-ds' });
  assert.ok(!dsRes.r.isError, dsRes.text);
  const plan = await callA('design_plan', { enough_info: '单元测试：首页设计稿，用于模拟 git clone 恢复', user_style: '单元测试：使用项目默认设计系统', pages: [{ name: '首页', width: 390 }] });
  assert.ok(!plan.r.isError, plan.text);
  const fid = plan.json.pages[0].frame_id as string;
  assert.ok(!(await callA('node_insert', { parent_id: fid, jsx: '<text textStyle="body" fontSize={16}>历史内容</text>' })).r.isError);
  c.markChecked([fid]);
  c.close();

  // 验证设计系统已写入 .penhold/systems/
  assert.ok(fs.existsSync(path.join(repo, '.penhold', 'systems', 'repo-ds', 'system.json')));
  assert.ok(fs.existsSync(path.join(repo, '.penhold', 'systems', 'default.json')));

  // 模拟 git clone 到新机器 B：
  // 1) 删除全局 index.json 与 ~/.penhold/systems/
  // 2) 删除项目 .penhold/canvases/<id>/ 下所有被 .gitignore 忽略的运行态文件
  fs.rmSync(INDEX_FILE, { force: true });
  fs.rmSync(SYSTEMS_DIR, { recursive: true, force: true });
  const cdir = path.join(repo, '.penhold', 'canvases', id);
  for (const f of ['.lock', 'ui.json', 'ops.jsonl', 'changes.jsonl', 'user_base.json', 'snapshots', 'exports']) {
    fs.rmSync(path.join(cdir, f), { recursive: true, force: true });
  }

  // 机器 B：全新的 Registry，从子目录接入 MCP
  const hubB = new Registry();
  const callB = await session(hubB, 'b1', sub);

  // 1) 无参 canvas_open 应发现历史画布并提示选择
  const choose = await callB('canvas_open', {});
  assert.ok(!choose.r.isError, choose.text);
  assert.equal(choose.json.status, 'choose');
  assert.equal(choose.json.canvases.length, 1);
  assert.equal(choose.json.canvases[0].canvas_id, id);
  assert.equal(choose.json.canvases[0].title, '历史迭代 v1');

  // 2) 直接传 canvas_id 打开历史画布，应读到完整画板、内容与设计系统
  const reopened = await callB('canvas_open', { canvas_id: id });
  assert.ok(!reopened.r.isError, reopened.text);
  assert.equal(reopened.json.frames.length, 1);
  assert.equal(reopened.json.frames[0].name, '首页');
  assert.equal(reopened.json.design_system.id, 'repo-ds');
  assert.equal(defaultSystem(sub)?.id, 'repo-ds');
  assert.equal(loadSystem('repo-ds')?.name, '项目系统');

  // 3) 另一个新会话直接只读查看历史画布（未经 canvas_open）
  const hubC = new Registry();
  const callC = await session(hubC, 'c1', sub);
  const read = await callC('design_read', { canvas_id: id, node_id: fid, format: 'jsx' });
  assert.ok(!read.r.isError, read.text);
  assert.match(read.text, /历史内容/);

  // 4) 在同一项目开新画布，project_canvases 自动包含历史画布
  const next = await callC('canvas_open', { new: true, title: '迭代 v2' });
  assert.ok(!next.r.isError, next.text);
  assert.equal(next.json.project_canvases.length, 1);
  assert.equal(next.json.project_canvases[0].canvas_id, id);

  hubB.closeAll();
  hubC.closeAll();
});

test('git checkout / pull 外部修改 design.json 后自动重载，不重放过期 ops.jsonl', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-git-checkout-'));
  fs.mkdirSync(path.join(repo, '.git'));

  const hub = new Registry();
  const c = hub.create({ title: '主分支设计', cwd: repo });
  await c.acquireLock('s1');
  c.commit('ai', [{ op: 'frame_create', index: 0, frame: { id: 'f1', name: '主分支页', width: 390, height: 'auto', root: { id: 'f1', type: 'page' } } }], { session: 's1' });
  c.commit('ai', [{ op: 'insert', parent: 'f1', index: 0, node: { id: 'n1', type: 'text', text: 'v2' } }], { session: 's1' });
  c.markChecked(['f1']);
  assert.equal(c.doc.rev, 2);

  // 模拟 git checkout 到另一个分支：磁盘上的 design.json 变为 rev=1 且页面名不同，mtime 更新
  const designFile = path.join(c.dir, 'design.json');
  const checkedOut = {
    schemaVersion: 1,
    canvasId: c.id,
    rev: 1,
    tokens: {},
    components: {},
    assets: {},
    frames: [{ id: 'f1', name: '旧分支页', width: 390, height: 'auto', root: { id: 'f1', type: 'page', children: [{ id: 'n1', type: 'text', text: 'v1' }] } }],
  };
  fs.writeFileSync(designFile, JSON.stringify(checkedOut, null, 2));
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(designFile, future, future);

  // hub.get(id) 应检测到磁盘更新并重载，且不把旧的 ops.jsonl (rev=2) 重放回来
  const reloaded = hub.get(c.id);
  assert.equal(reloaded.doc.rev, 1);
  assert.equal(reloaded.doc.frames[0].name, '旧分支页');
  assert.equal(reloaded.doc.frames[0].root.children?.[0].text, 'v1');

  // 模拟 git checkout 删除该画布目录：syncProject 应清理索引
  c.close();
  fs.rmSync(c.dir, { recursive: true, force: true });
  hub.syncProject(repo);
  assert.equal(hub.exists(c.id), false);
});
