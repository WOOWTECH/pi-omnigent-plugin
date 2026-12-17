import test from 'node:test';
import assert from 'node:assert/strict';
import { UPGRADE_REASONS, upgradeCommand, upgradeNotice, upgradeSentence } from '../src/upgrade-text.mjs';

// The same character and wording checks tests/issues.test.mjs makes of the static hints.
const SIMPLIFIED_ONLY = '设务号络录机终连证为错误请这个进们时间输码账网页应无认启动关闭开发现过还让对话检确处断线状态变删装载环项选择际数写读资权联员级执该体区单两实历统预览帮';
const TRADITIONAL_ONLY = '設務號絡錄機終連證為錯誤請這個進們時間輸碼帳網頁應無認啟動關閉開發現過還讓對話檢確處斷線狀態變刪裝載環項選擇際數寫讀資權聯員級執該體區單兩實歷統預覽幫';
const MAINLAND_TERMS = ['服務器', '網絡', '默認', '軟件', '信息', '賬號', '登錄', '文件', '鏈接', '插件'];
const SETTINGS_LIMIT = 512; // what the Settings page keeps of each hint

const blockers = (count, program = 'lib/python3.12/site-packages/omnigent/runner/_entry.py') =>
  Array.from({ length: count }, (_, index) => ({ pid: 4000 + index, program, ...(index === 0 ? { host: true } : {}) }));
const base = { from: '0.16.0', to: '0.23.0' };
const MIB = 1024 ** 2, GIB = 1024 ** 3;
const CASES = [
  ['no reason', {}],
  ['damaged', { damage: 'missing-core-distribution' }],
  ['damaged (stray folder)', { damage: 'unreadable-distribution' }],
  ['in-use', { reason: 'in-use', blockers: blockers(3), blockerCount: 3 }],
  ['in-use, many', { reason: 'in-use', blockers: blockers(8), blockerCount: 25 }],
  ['in-use, unknown', { reason: 'in-use', known: false }],
  ['low-disk', { reason: 'low-disk', free: 800 * MIB, needed: 2.2 * GIB }],
  ['low-disk, unknown', { reason: 'low-disk' }],
  ['newer-installed', { reason: 'newer-installed', from: '0.26.1' }],
  ['download-failed', { reason: 'download-failed', detail: "Failed to fetch: 'http://127.0.0.1:9': Connection refused (os error 111)" }],
  ['verify-failed', { reason: 'verify-failed', detail: 'the maintenance guard refused it (os-error-enoent)' }],
  ['rolled-back', { reason: 'rolled-back', detail: "Failed to download 'omnigent==0.23.0': HTTP status client error (404 Not Found)" }],
  ['rollback-failed', { reason: 'rollback-failed', detail: 'the old copy could not be put back (EACCES)' }],
  ['replacing', { reason: 'replacing' }],
  ['everything at once', { reason: 'download-failed', detail: 'x'.repeat(300), damage: 'unreadable-distribution', blockers: blockers(8), blockerCount: 40 }],
  ['in-use with damage and a long list', { reason: 'in-use', damage: 'missing-core-distribution', blockers: blockers(8, 'x'.repeat(120)), blockerCount: 40 }],
];

test('every pending reason has a text in the three languages that fits the Settings page and names the command', () => {
  assert.deepEqual([...UPGRADE_REASONS].sort(), ['download-failed', 'in-use', 'low-disk', 'newer-installed', 'replacing', 'rollback-failed', 'rolled-back', 'verify-failed']);
  for (const [name, input] of CASES) {
    const notice = upgradeNotice({ ...base, ...input });
    assert.deepEqual(Object.keys(notice.hints), ['en', 'zh-TW', 'zh-CN'], name);
    for (const [language, text] of Object.entries(notice.hints)) {
      assert.ok(text.length > 40 && text.length <= 480, `${name}/${language}: ${text.length} characters`);
      assert.ok(text.length <= SETTINGS_LIMIT);
      assert.ok(!text.includes('`'), `${name}/${language}: the page shows plain text`);
      assert.ok(text.includes(notice.command), `${name}/${language}: names ${notice.command}`);
      assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(text), `${name}/${language}: no control characters`);
    }
    assert.ok(notice.hints.en.includes(input.from ?? base.from) || input.reason === 'rollback-failed', `${name}: says which Omnigent it is about`);
    assert.equal(notice.command, ['rollback-failed', 'replacing'].includes(input.reason) ? 'pi-omnigent repair' : 'pi-omnigent repair --update', name);
    assert.equal(upgradeCommand({ ...base, ...input }), notice.command);
    assert.equal(notice.reason, input.reason ?? null, name);
    const taiwan = notice.hints['zh-TW'], mainland = notice.hints['zh-CN'];
    assert.equal([...taiwan].filter(c => SIMPLIFIED_ONLY.includes(c)).join(''), '', `${name} zh-TW uses Simplified characters`);
    assert.equal([...mainland].filter(c => TRADITIONAL_ONLY.includes(c)).join(''), '', `${name} zh-CN uses Traditional characters`);
    assert.deepEqual(MAINLAND_TERMS.filter(term => taiwan.includes(term)), [], `${name} zh-TW should use Taiwan wording`);
    assert.ok(/[一-鿿]/.test(taiwan) && /[一-鿿]/.test(mainland), name);
  }
});

test('a low disk gives the numbers, and the other reasons give their own facts', () => {
  const text = reason => upgradeNotice({ ...base, ...reason }).hints;
  const disk = text({ reason: 'low-disk', free: 800 * MIB, needed: 2.2 * GIB });
  assert.match(disk.en, /800 MiB free/);
  assert.match(disk.en, /about 2\.2 GiB needed/);
  assert.match(disk['zh-TW'], /800 MiB/);
  assert.match(disk['zh-CN'], /2\.2 GiB/);
  assert.match(disk.en, /1 GiB must remain free/);
  const using = text({ reason: 'in-use', blockers: [{ pid: 4000, program: 'bin/python', host: true }, { pid: 4001, program: 'bin/omnigent' }], blockerCount: 5 });
  assert.match(using.en, /pid 4000 \(host, bin\/python\), pid 4001 \(bin\/omnigent\), and 3 more/);
  assert.match(using['zh-TW'], /pid 4000 \(主機, bin\/python\)/);
  assert.match(using['zh-TW'], /另有 3 個/);
  assert.match(using['zh-CN'], /另有 3 个/);
  assert.match(text({ reason: 'in-use', known: false }).en, /could not be checked whether processes still run from it/);
  assert.match(text({ reason: 'download-failed', detail: 'Connection refused' }).en, /Downloading 0\.23\.0 failed before anything was changed \(Connection refused\)/);
  assert.match(text({ reason: 'verify-failed', detail: 'it reports 0.99.0' }).en, /did not pass its checks \(it reports 0\.99\.0\), so the old copy was put back/);
  assert.match(text({ reason: 'rolled-back', detail: 'uv died' }).en, /Installing 0\.23\.0 failed \(uv died\); the old copy was put back unchanged/);
  assert.match(text({ reason: 'rollback-failed' }).en, /run pi-omnigent repair, which restores it/);
  assert.match(text({ reason: 'replacing' }).en, /being replaced \(0\.16\.0 to 0\.23\.0\)/);
  assert.match(text({ reason: 'newer-installed', from: '0.26.1' }).en, /newer release, 0\.26\.1, is installed, so nothing was changed/);
  assert.match(text({ damage: 'missing-core-distribution' }).en, /damaged \(its core metadata is missing\)/);
  assert.match(text({ damage: 'unreadable-distribution' }).en, /damaged \(a metadata folder has no METADATA file\)/);
  assert.match(text({ reason: 'low-disk', free: 1, needed: 2, damage: 'missing-core-distribution' }).en, /also damaged \(its core metadata is missing\)/);
  assert.match(text({}).en, /Omnigent 0\.16\.0 is installed, but this plugin expects 0\.23\.0/);
});

test('only pids and program paths are ever put into the text, and long lists are cut, never the command', () => {
  const crowded = upgradeNotice({ ...base, reason: 'in-use', blockers: blockers(8, 'x'.repeat(120)), blockerCount: 40, detail: 'secret-token=abc' });
  for (const text of Object.values(crowded.hints)) {
    assert.ok(text.length <= 480);
    assert.ok(text.includes('pi-omnigent repair --update'), 'the command is never what is cut');
    assert.ok(!text.includes('secret-token'), 'a detail is shown only for the reasons that carry one');
  }
  const detailed = upgradeNotice({ ...base, reason: 'download-failed', detail: 'd'.repeat(400) });
  assert.ok(detailed.hints.en.length <= 480 && detailed.hints.en.includes('pi-omnigent repair --update'));
});

test('the command-line sentence is the English text and ends with the code the resume service looks for', () => {
  for (const [name, input] of CASES) {
    const sentence = upgradeSentence({ ...base, ...input });
    assert.equal(sentence, `${upgradeNotice({ ...base, ...input }).hints.en} (OMNIGENT_UPGRADE_PENDING)`, name);
    assert.ok(sentence.endsWith('(OMNIGENT_UPGRADE_PENDING)'));
  }
});

test('missing numbers and versions never print as undefined or NaN', () => {
  for (const input of [{}, { reason: 'low-disk', free: undefined, needed: NaN }, { reason: 'in-use', blockers: [] }, { reason: 'download-failed' }, { reason: 'nonsense', detail: 7 }]) {
    for (const text of Object.values(upgradeNotice(input).hints)) assert.ok(!/undefined|NaN|\[object/.test(text), JSON.stringify(input));
  }
});
