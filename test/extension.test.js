'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withDecryptedDb, rangeForSelection } = require('../src/collector');
const { detailHtml } = require('../src/metrics');
const { readUsageSettings } = require('../src/usage-quota');

test('只读快照包含已提交的 WAL 数据，源文件保持可读', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-test-'));
  const dbPath = path.join(dir, 'sample.db');
  const source = new DatabaseSync(dbPath);
  t.after(() => { source.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  source.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES(7)');
  withDecryptedDb(dbPath, (filename, snapshot) => {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT value FROM sample').get().value, 7);
      assert.ok(snapshot.committedFrames > 0);
    } finally { db.close(); }
  });
  assert.equal(source.prepare('SELECT count(*) AS n FROM sample').get().n, 1);
});

test('加密数据源在没有用户密钥时给出配置入口', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'sample.db');
  fs.writeFileSync(filename, Buffer.alloc(4096, 7));
  assert.throws(() => withDecryptedDb(filename, () => assert.fail()), /配置自己的数据库密钥/);
});

test('Git 范围合计可在 Token 数据源不可用时展示', () => {
  const range = rangeForSelection('7', new Date(2000, 0, 7));
  const commits = { kind: 'ready', aiCommitLines: 12, totalCommitLines: 16, commits: 2,
    humanLines: 3, unknownLines: 1, ratePercent: 75, range };
  const html = detailHtml(null, null, {}, null, '请选择数据源', '7', {
    queryRange: range, gitCommits: commits, contribution: commits });
  assert.match(html, /总新增 16 行 · 2 次个人提交/);
  assert.match(html, /人工 3 行 · 未归因 1 行/);
  assert.match(html, /2000-01-01 至 2000-01-07/);
});

test('默认周期与额度可用于空设置', () => {
  const settings = readUsageSettings({ get: (_, fallback) => fallback });
  assert.equal(settings.cycleStartDay, 1);
  assert.equal(settings.traeQuota, 0);
  assert.equal(settings.providerQuotas.size, 0);
  assert.deepEqual(settings.warnings, []);
});

test('加密快照只接受调用者提供的密钥', t => {
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'encrypted-sample-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(16);
  const page = Buffer.alloc(4096);
  const plain = Buffer.alloc(4000, 9);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  Buffer.concat([cipher.update(plain), cipher.final()]).copy(page, 16);
  iv.copy(page, 4016);
  const source = path.join(dir, 'input.db');
  fs.writeFileSync(source, page);
  withDecryptedDb(source, filename => {
    const result = fs.readFileSync(filename);
    assert.equal(result.subarray(0, 16).toString(), 'SQLite format 3\0');
    assert.deepEqual(result.subarray(16, 4016), plain);
  }, key.toString('hex'));
});

test('范围汇总只计入所选日期的本地个人提交', async t => {
  const { execFileSync } = require('node:child_process');
  const { dayRange } = require('../src/collector');
  const { createLocalContributionCollector } = require('../src/local-contribution');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-git-test-'));
  const repository = path.join(root, 'repository');
  const storage = path.join(root, 'ledger');
  fs.mkdirSync(repository);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (args, env = {}) => execFileSync('git', args, {
    cwd: repository, encoding: 'utf8', env: { ...process.env, ...env },
  });
  git(['init', '-q']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@invalid']);
  const yesterday = new Date((dayRange().start - 3600) * 1000).toISOString();
  const today = new Date((dayRange().start + 3600) * 1000).toISOString();
  fs.writeFileSync(path.join(repository, 'sample.txt'), 'first\n');
  git(['add', 'sample.txt']);
  git(['commit', '-q', '-m', 'first'], { GIT_AUTHOR_DATE: yesterday, GIT_COMMITTER_DATE: yesterday });
  fs.appendFileSync(path.join(repository, 'sample.txt'), 'second\n');
  git(['add', 'sample.txt']);
  git(['commit', '-q', '-m', 'second'], { GIT_AUTHOR_DATE: today, GIT_COMMITTER_DATE: today });
  const collector = createLocalContributionCollector({
    root: path.join(root, 'runtime'), storageDirectory: storage, legacyDirectory: path.join(root, 'legacy'),
  });
  const result = await collector.query(dayRange(), [repository]);
  assert.equal(result.commits, 1);
  assert.equal(result.totalCommitLines, 1);
  assert.equal(result.unknownLines, 1);
});
