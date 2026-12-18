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
  ['replacing, going back', { reason: 'replacing', back: true }],
  ['back-failed', { reason: 'back-failed', back: true, detail: 'the earlier copy could not be moved back (EACCES); nothing was changed' }],
  ['rollback-requested', { reason: 'rollback-requested' }],
  ['own-conversation', { reason: 'own-conversation' }],
  ['own-conversation, going back', { reason: 'own-conversation', back: true }],
  ['in-use, going back', { reason: 'in-use', back: true, blockers: blockers(3), blockerCount: 3 }],
  ['in-use, going back, unknown', { reason: 'in-use', back: true, known: false }],
  ['in-use, going back, a long list', { reason: 'in-use', back: true, damage: 'missing-core-distribution', blockers: blockers(8, 'x'.repeat(120)), blockerCount: 40 }],
  ['own-conversation with damage', { reason: 'own-conversation', damage: 'unreadable-distribution' }],
  ['copy-waiting', { reason: 'copy-waiting' }],
  ['copy-waiting with damage', { reason: 'copy-waiting', damage: 'missing-core-distribution' }],
  ['quit-by-hand', { reason: 'quit-by-hand' }],
  ['quit-by-hand, going back', { reason: 'quit-by-hand', back: true }],
  ['quit-by-hand with damage', { reason: 'quit-by-hand', damage: 'unreadable-distribution' }],
  ['everything at once', { reason: 'download-failed', detail: 'x'.repeat(300), damage: 'unreadable-distribution', blockers: blockers(8), blockerCount: 40 }],
  ['in-use with damage and a long list', { reason: 'in-use', damage: 'missing-core-distribution', blockers: blockers(8, 'x'.repeat(120)), blockerCount: 40 }],
];

test('every pending reason has a text in the three languages that fits the Settings page and names the command', () => {
  assert.deepEqual([...UPGRADE_REASONS].sort(), ['back-failed', 'copy-waiting', 'download-failed', 'in-use', 'low-disk', 'newer-installed', 'own-conversation', 'quit-by-hand', 'replacing', 'rollback-failed', 'rollback-requested', 'rolled-back', 'verify-failed']);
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
    // An interrupted swap is finished by plain repair, whichever way it was going; a refusal of the rollback is run again.
    assert.equal(notice.command, ['rollback-failed', 'replacing', 'copy-waiting'].includes(input.reason) ? 'pi-omnigent repair' : input.back ? 'pi-omnigent repair --rollback' : 'pi-omnigent repair --update', name);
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

test('a command that stops the plugin host says it is not to be run from a conversation of that host, and the others do not', () => {
  const NOTE = { en: /ordinary terminal, not inside a conversation on the plugin's host/, 'zh-TW': /請在一般的終端機視窗執行，不要在外掛主機上的對話裡執行/, 'zh-CN': /请在普通的终端窗口执行，不要在插件主机上的对话里执行/ };
  for (const [name, input] of CASES) {
    const notice = upgradeNotice({ ...base, ...input });
    for (const [language, text] of Object.entries(notice.hints)) {
      const stops = notice.command !== 'pi-omnigent repair';
      // The own-conversation refusal says the same thing in its own words, once.
      const says = NOTE[language].test(text);
      assert.equal(says, stops && input.reason !== 'own-conversation', `${name}/${language}`);
      if (input.reason === 'own-conversation') assert.match(text, /ordinary terminal|一般的終端機視窗|普通的终端窗口/, `${name}/${language}`);
    }
  }
});

test('going back has its own words: what was put back, what holds it, and what the held upgrade needs', () => {
  const text = reason => upgradeNotice({ ...base, ...reason }).hints;
  const held = text({ reason: 'rollback-requested' });
  assert.match(held.en, /Omnigent 0\.16\.0 was put back at your request and keeps serving\. The plugin expects 0\.23\.0, but does not install it again by itself: run pi-omnigent repair --update when you want it\./);
  assert.match(held['zh-TW'], /已依你的要求換回 Omnigent 0\.16\.0.*外掛預期 0\.23\.0，但不會自動再裝.*pi-omnigent repair --update/);
  assert.match(held['zh-CN'], /已按你的要求换回 Omnigent 0\.16\.0.*插件预期 0\.23\.0，但不会自动再装/);
  const own = text({ reason: 'own-conversation' });
  assert.match(own.en, /nothing was stopped or changed.*inside a conversation that runs on the plugin's own host.*Run pi-omnigent repair --update in an ordinary terminal window instead/);
  assert.match(own['zh-TW'], /沒有停止或更動任何東西.*外掛自己主機上的對話.*一般的終端機視窗執行 pi-omnigent repair --update/);
  assert.match(text({ reason: 'own-conversation', back: true }).en, /Run pi-omnigent repair --rollback in an ordinary terminal window instead/);
  const using = text({ reason: 'in-use', back: true, blockers: [{ pid: 4000, program: 'bin/python', host: true }], blockerCount: 1 });
  assert.match(using.en, /0\.23\.0 was not put back because processes still run from it: pid 4000 \(host, bin\/python\)\..*then run pi-omnigent repair --rollback, which stops the plugin's own host first/);
  assert.match(using['zh-TW'], /尚未換回 0\.23\.0.*pid 4000 \(主機, bin\/python\).*pi-omnigent repair --rollback/);
  assert.match(text({ reason: 'in-use', back: true, known: false }).en, /was not put back because it could not be checked whether processes still run from it\..*then run pi-omnigent repair --rollback/);
  const failed = text({ reason: 'back-failed', back: true, detail: 'the earlier copy could not be moved back (EACCES); nothing was changed' });
  assert.match(failed.en, /^Omnigent 0\.16\.0 is still installed and working\. 0\.23\.0 could not be put back \(the earlier copy could not be moved back \(EACCES\); nothing was changed\)\. Run pi-omnigent repair --rollback to try again/);
  assert.match(failed['zh-TW'], /無法換回 0\.23\.0.*pi-omnigent repair --rollback/);
  // a swap that was interrupted is finished by plain repair, even when it was the way back that was interrupted
  assert.match(text({ reason: 'replacing', back: true }).en, /run pi-omnigent repair, which puts the old copy back or finishes the check\.$/);
  // Where the old copy stays, and for how long, is part of what a low disk costs.
  assert.match(text({ reason: 'low-disk', free: 1, needed: 2 }).en, /the old copy stays until the new one is checked and has connected once/);
});

test('a Mac whose host an earlier version of the plugin started is told to quit it by hand once, and which command to run again', () => {
  const text = reason => upgradeNotice({ ...base, ...reason }).hints;
  const update = text({ reason: 'quit-by-hand' }), back = text({ reason: 'quit-by-hand', back: true });
  assert.match(update.en, /^Omnigent 0\.16\.0 is still installed and working, and nothing was stopped or changed\. The plugin's host on this Mac was started by an earlier version of the plugin/);
  assert.match(update.en, /Quit it by hand once \(the "omnigent host" process, for example in Activity Monitor\), then run pi-omnigent repair --update again\./);
  assert.match(back.en, /then run pi-omnigent repair --rollback again\./);
  assert.match(update['zh-TW'], /^Omnigent 0\.16\.0 仍在運作中，沒有停止或更動任何東西。這台 Mac 上的外掛主機是舊版外掛啟動的.*請先手動結束它一次（名為 omnigent host 的程式，例如在「活動監視器」中），再重新執行 pi-omnigent repair --update。/);
  assert.match(back['zh-TW'], /再重新執行 pi-omnigent repair --rollback。/);
  assert.match(update['zh-CN'], /^Omnigent 0\.16\.0 仍在运行，没有停止或改动任何东西。这台 Mac 上的插件主机是旧版插件启动的.*请先手动结束它一次（名为 omnigent host 的进程，例如在“活动监视器”中），再重新执行 pi-omnigent repair --update。/);
  assert.match(back['zh-CN'], /再重新执行 pi-omnigent repair --rollback。/);
  for (const hints of [update, back]) for (const value of Object.values(hints)) assert.ok(!/container|容器/.test(value), 'nothing of the generic text that speaks of a container');
  // An update that finds an earlier old copy still waiting says what to run first, and then what to run again.
  const waiting = text({ reason: 'copy-waiting', from: '0.23.0', to: '0.23.0' });
  assert.match(waiting.en, /^Omnigent 0\.23\.0 is still installed and working\. 0\.23\.0 was not installed because an earlier replacement was not finished: its old copy still waits beside the tool folder\. Run pi-omnigent repair, which finishes or undoes it, then run pi-omnigent repair --update again\.$/);
  assert.match(waiting['zh-TW'], /先前的更換尚未完成：舊版仍放在工具資料夾旁。請先執行 pi-omnigent repair（會完成或還原先前的更換），再執行 pi-omnigent repair --update。$/);
  assert.match(waiting['zh-CN'], /之前的更换尚未完成：旧版仍放在工具目录旁。请先执行 pi-omnigent repair（会完成或还原之前的更换），再执行 pi-omnigent repair --update。$/);
});

test('a very long program path is shortened in the last resort, never the command or the note', () => {
  const crowded = upgradeNotice({ ...base, reason: 'in-use', damage: 'missing-core-distribution', blockers: blockers(8, 'x'.repeat(200)), blockerCount: 40 });
  for (const text of Object.values(crowded.hints)) {
    assert.ok(text.length <= 480, `${text.length} characters`);
    assert.ok(!text.includes('x'.repeat(100)), 'a path that long is cut');
    assert.ok(text.includes('…'), 'and the cut is shown');
  }
  assert.match(crowded.hints.en, /pi-omnigent repair --update/);
  assert.match(crowded.hints.en, /ordinary terminal/);
  const normal = upgradeNotice({ ...base, reason: 'in-use', blockers: blockers(1, 'bin/python'), blockerCount: 1 });
  assert.ok(!normal.hints.en.includes('…'), 'a normal path is not touched');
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
