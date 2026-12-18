// The words for a pending Omnigent replacement, in the three languages of src/issues.mjs: why the
// installed Omnigent was not replaced (or is being replaced), and the command that finishes the job.
// One source for the issue text of the CLI, Settings → Omnigent (through status().issue.hints) and doctor.
// Plain text only (no Markdown code marks): the Settings page shows it verbatim, and keeps 512 characters.

/**
 * Why an upgrade is pending; `damaged` and a missing reason are described by the same builder. `rollback-requested`
 * is the upgrade held back because the person went back (pi-omnigent repair --rollback); `own-conversation` is a
 * refusal to stop the plugin's host from a command that runs inside one of its conversations; `back-failed` is
 * the swap of `repair --rollback` that could not be done; `copy-waiting` is an explicit update that finds an earlier
 * old copy still waiting beside the tool folder (nothing was downloaded or changed); `quit-by-hand` is a Mac whose
 * host was started by an earlier version of the plugin, which this one cannot prove is its own and so does not stop.
 */
export const UPGRADE_REASONS = Object.freeze(['low-disk', 'in-use', 'newer-installed', 'download-failed', 'verify-failed', 'rolled-back', 'rollback-failed', 'replacing',
  'rollback-requested', 'own-conversation', 'back-failed', 'copy-waiting', 'quit-by-hand']);

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const size = bytes => bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GiB` : `${Math.max(1, Math.round(bytes / MIB))} MiB`;
const UPDATE = 'pi-omnigent repair --update';
const REPAIR = 'pi-omnigent repair';
const ROLLBACK = 'pi-omnigent repair --rollback';
const LANGUAGES = ['en', 'zh-TW', 'zh-CN'];
const LIMIT = 480;

/**
 * The command that finishes what is pending: `repair` finishes a swap that was interrupted (whichever way it was
 * going) or that an explicit update found waiting; `back: true` marks a refusal of the rollback itself, which is run
 * again; otherwise the update.
 */
export function upgradeCommand(upgrade) {
  if (['rollback-failed', 'replacing', 'copy-waiting'].includes(upgrade?.reason)) return REPAIR;
  return upgrade?.back === true ? ROLLBACK : UPDATE;
}

const WORDS = {
  en: { host: 'host', more: n => `, and ${n} more`, detail: text => ` (${text})`,
    damage: { 'missing-core-distribution': 'its core metadata is missing', 'unreadable-distribution': 'a metadata folder has no METADATA file' } },
  'zh-TW': { host: '主機', more: n => `，另有 ${n} 個`, detail: text => `（${text}）`,
    damage: { 'missing-core-distribution': '缺少核心中繼資料', 'unreadable-distribution': '有中繼資料資料夾缺少 METADATA 檔' } },
  'zh-CN': { host: '主机', more: n => `，另有 ${n} 个`, detail: text => `（${text}）`,
    damage: { 'missing-core-distribution': '缺少核心元数据', 'unreadable-distribution': '有元数据目录缺少 METADATA 文件' } },
};

const shortened = (text, max) => typeof text === 'string' && text.length > max ? `${text.slice(0, max - 1)}…` : text;
const blockerList = (language, upgrade, shown, programMax) => {
  const words = WORDS[language];
  const all = Array.isArray(upgrade.blockers) ? upgrade.blockers : [];
  const list = all.slice(0, shown).map(item => `pid ${item.pid} (${[item.host ? words.host : '', shortened(item.program, programMax)].filter(Boolean).join(', ')})`);
  const rest = Math.max(upgrade.blockerCount ?? all.length, all.length) - list.length;
  return list.join(', ') + (rest > 0 ? words.more(rest) : '');
};

// One sentence per reason and language. `c` carries the pieces: from, to, detail (already wrapped, or ''),
// list (the blockers), free, needed, what (the damage), command.
const TEXT = {
  generic: {
    en: c => `Omnigent ${c.from} is installed, but this plugin expects ${c.to}. It is replaced at the next start of Pi Web when nothing runs from it, or now with ${c.command}, which stops the plugin's host first and starts it again.`,
    'zh-TW': c => `目前安裝的 Omnigent 是 ${c.from}，外掛預期 ${c.to}。下次啟動 Pi Web 時，若沒有程式從舊版執行就會自動更換；要現在更換，請執行 ${c.command}（會先停止外掛的主機，換好後再啟動）。`,
    'zh-CN': c => `当前安装的 Omnigent 是 ${c.from}，插件预期 ${c.to}。下次启动 Pi Web 时，若没有程序从旧版运行就会自动更换；要现在更换，请执行 ${c.command}（会先停止插件的主机，换好后再启动）。`,
  },
  damaged: {
    en: c => `The plugin's own copy of Omnigent ${c.from} is damaged (${c.what}), and its conversation-history protection cannot be verified until it is reinstalled. It is reinstalled at the next start of Pi Web when nothing runs from it, or now with ${c.command}.`,
    'zh-TW': c => `外掛自己的 Omnigent ${c.from} 已損毀（${c.what}），重新安裝前無法確認對話紀錄保護。下次啟動 Pi Web 時，若沒有程式從它執行就會自動重裝；要現在重裝，請執行 ${c.command}。`,
    'zh-CN': c => `插件自己的 Omnigent ${c.from} 已损坏（${c.what}），重新安装前无法确认对话记录保护。下次启动 Pi Web 时，若没有程序从它运行就会自动重装；要现在重装，请执行 ${c.command}。`,
  },
  'in-use': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not installed because processes still run from it: ${c.list}. They end when the running conversations end; then run ${c.command}, which stops the plugin's own host first.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換成 ${c.to}，因為還有程式從舊版執行：${c.list}。待執行中的對話結束後，請執行 ${c.command}（會先停止外掛自己的主機）。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换成 ${c.to}，因为还有程序从旧版运行：${c.list}。待运行中的对话结束后，请执行 ${c.command}（会先停止插件自己的主机）。`,
  },
  'in-use-unknown': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not installed because it could not be checked whether processes still run from it. Stop the host and any omnigent command, then run ${c.command}.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換成 ${c.to}，因為無法確認是否還有程式從舊版執行。請先停止主機與所有 omnigent 指令，再執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换成 ${c.to}，因为无法确认是否还有程序从旧版运行。请先停止主机与所有 omnigent 命令，再执行 ${c.command}。`,
  },
  'back-in-use': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not put back because processes still run from it: ${c.list}. They end when the running conversations end; then run ${c.command}, which stops the plugin's own host first.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換回 ${c.to}，因為還有程式從目前的版本執行：${c.list}。待執行中的對話結束後，請執行 ${c.command}（會先停止外掛自己的主機）。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换回 ${c.to}，因为还有程序从当前的版本运行：${c.list}。待运行中的对话结束后，请执行 ${c.command}（会先停止插件自己的主机）。`,
  },
  'back-in-use-unknown': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not put back because it could not be checked whether processes still run from it. Stop the host and any omnigent command, then run ${c.command}.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換回 ${c.to}，因為無法確認是否還有程式從目前的版本執行。請先停止主機與所有 omnigent 指令，再執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换回 ${c.to}，因为无法确认是否还有程序从当前的版本运行。请先停止主机与所有 omnigent 命令，再执行 ${c.command}。`,
  },
  'own-conversation': {
    en: c => `Omnigent ${c.from} is still installed and working, and nothing was stopped or changed. This command was started inside a conversation that runs on the plugin's own host, and replacing Omnigent stops that host, which would end the command half way. Run ${c.command} in an ordinary terminal window instead.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中，沒有停止或更動任何東西。這個指令是在外掛自己主機上的對話裡執行的，而更換 Omnigent 必須先停止該主機，指令會因此在途中被中斷。請改在一般的終端機視窗執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行，没有停止或改动任何东西。这个命令是在插件自己主机上的对话里执行的，而更换 Omnigent 必须先停止该主机，命令会因此在途中被中断。请改在普通的终端窗口执行 ${c.command}。`,
  },
  'copy-waiting': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not installed because an earlier replacement was not finished: its old copy still waits beside the tool folder. Run ${c.command}, which finishes or undoes it, then run ${UPDATE} again.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換成 ${c.to}，因為先前的更換尚未完成：舊版仍放在工具資料夾旁。請先執行 ${c.command}（會完成或還原先前的更換），再執行 ${UPDATE}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换成 ${c.to}，因为之前的更换尚未完成：旧版仍放在工具目录旁。请先执行 ${c.command}（会完成或还原之前的更换），再执行 ${UPDATE}。`,
  },
  'quit-by-hand': {
    en: c => `Omnigent ${c.from} is still installed and working, and nothing was stopped or changed. The plugin's host on this Mac was started by an earlier version of the plugin, which this version cannot safely recognize as its own. Quit it by hand once (the "omnigent host" process, for example in Activity Monitor), then run ${c.command} again.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中，沒有停止或更動任何東西。這台 Mac 上的外掛主機是舊版外掛啟動的，這個版本無法安全認出它是自己的。請先手動結束它一次（名為 omnigent host 的程式，例如在「活動監視器」中），再重新執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行，没有停止或改动任何东西。这台 Mac 上的插件主机是旧版插件启动的，这个版本无法安全识别它是自己的。请先手动结束它一次（名为 omnigent host 的进程，例如在“活动监视器”中），再重新执行 ${c.command}。`,
  },
  'back-failed': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} could not be put back${c.detail}. Run ${c.command} to try again; if it keeps failing, report it.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。無法換回 ${c.to}${c.detail}。請再執行 ${c.command}；若持續失敗請回報。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。无法换回 ${c.to}${c.detail}。请再执行 ${c.command}；若持续失败请反馈。`,
  },
  'rollback-requested': {
    en: c => `Omnigent ${c.from} was put back at your request and keeps serving. The plugin expects ${c.to}, but does not install it again by itself: run ${c.command} when you want it.`,
    'zh-TW': c => `已依你的要求換回 Omnigent ${c.from}，目前使用的就是它。外掛預期 ${c.to}，但不會自動再裝；需要時請執行 ${c.command}。`,
    'zh-CN': c => `已按你的要求换回 Omnigent ${c.from}，当前使用的就是它。插件预期 ${c.to}，但不会自动再装；需要时请执行 ${c.command}。`,
  },
  'low-disk': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not installed: ${c.free} free where the plugin keeps it, about ${c.needed} needed (the old copy stays until the new one is checked and has connected once, and 1 GiB must remain free). Free some space, then run ${c.command}.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換成 ${c.to}：外掛存放 Omnigent 的位置只剩 ${c.free} 可用，約需 ${c.needed}（新版檢查完成並連線一次前會保留舊版，且需另外留下 1 GiB）。請先釋出空間，再執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换成 ${c.to}：插件存放 Omnigent 的位置只剩 ${c.free} 可用，约需 ${c.needed}（新版检查完成并连接一次前会保留旧版，且需另外留下 1 GiB）。请先释放空间，再执行 ${c.command}。`,
  },
  'low-disk-unknown': {
    en: c => `Omnigent ${c.from} is still installed and working. ${c.to} was not installed because the disk has too little free space (the old copy stays until the new one is checked and has connected once, and 1 GiB must remain free). Free some space, then run ${c.command}.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。尚未換成 ${c.to}，因為磁碟可用空間不足（新版檢查完成並連線一次前會保留舊版，且需另外留下 1 GiB）。請先釋出空間，再執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。尚未换成 ${c.to}，因为磁盘可用空间不足（新版检查完成并连接一次前会保留旧版，且需另外留下 1 GiB）。请先释放空间，再执行 ${c.command}。`,
  },
  'newer-installed': {
    en: c => `This plugin pins Omnigent ${c.to}, but a newer release, ${c.from}, is installed, so nothing was changed. ${c.command} installs ${c.to} anyway, and running conversations end.`,
    'zh-TW': c => `外掛固定使用 Omnigent ${c.to}，但目前安裝的是較新的 ${c.from}，所以沒有更動。執行 ${c.command} 仍會換成 ${c.to}，執行中的對話會結束。`,
    'zh-CN': c => `插件固定使用 Omnigent ${c.to}，但当前安装的是较新的 ${c.from}，所以没有改动。执行 ${c.command} 仍会换成 ${c.to}，运行中的对话会结束。`,
  },
  'download-failed': {
    en: c => `Omnigent ${c.from} is still installed and working. Downloading ${c.to} failed before anything was changed${c.detail}. Check the network and the package index, then run ${c.command}.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。下載 ${c.to} 失敗，尚未更動任何檔案${c.detail}。請檢查網路與套件來源，再執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。下载 ${c.to} 失败，尚未改动任何文件${c.detail}。请检查网络与软件包源，再执行 ${c.command}。`,
  },
  'verify-failed': {
    en: c => `Omnigent ${c.from} is still installed and working. The new copy of ${c.to} did not pass its checks${c.detail}, so the old copy was put back. Run ${c.command} to try again; if it keeps failing, report it.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。${c.to} 的新安裝沒有通過檢查${c.detail}，已放回舊版。請再執行 ${c.command}；若持續失敗請回報。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。${c.to} 的新安装没有通过检查${c.detail}，已放回旧版。请再执行 ${c.command}；若持续失败请反馈。`,
  },
  'rolled-back': {
    en: c => `Omnigent ${c.from} is still installed and working. Installing ${c.to} failed${c.detail}; the old copy was put back unchanged. Run ${c.command} to try again.`,
    'zh-TW': c => `Omnigent ${c.from} 仍在運作中。安裝 ${c.to} 失敗${c.detail}，已原樣放回舊版。請再執行 ${c.command}。`,
    'zh-CN': c => `Omnigent ${c.from} 仍在运行。安装 ${c.to} 失败${c.detail}，已原样放回旧版。请再执行 ${c.command}。`,
  },
  'rollback-failed': {
    en: c => `Omnigent could not be put back automatically after a failed replacement${c.detail}. The old copy is kept; run ${c.command}, which restores it.`,
    'zh-TW': c => `更換失敗後無法自動放回 Omnigent${c.detail}。舊版仍保留；請執行 ${c.command}，它會還原舊版。`,
    'zh-CN': c => `更换失败后无法自动放回 Omnigent${c.detail}。旧版仍保留；请执行 ${c.command}，它会还原旧版。`,
  },
  replacing: {
    en: c => `Omnigent is being replaced (${c.from} to ${c.to}). Wait for it to finish; if Pi Web was restarted meanwhile, run ${c.command}, which puts the old copy back or finishes the check.`,
    'zh-TW': c => `正在更換 Omnigent（${c.from} 換成 ${c.to}）。請等它完成；若期間 Pi Web 已重新啟動，請執行 ${c.command}，它會放回舊版或完成檢查。`,
    'zh-CN': c => `正在更换 Omnigent（${c.from} 换成 ${c.to}）。请等它完成；若期间 Pi Web 已重新启动，请执行 ${c.command}，它会放回旧版或完成检查。`,
  },
};
// Said after the text of every reason whose command stops the plugin's host (repair --update, repair --rollback):
// the command ends the conversations of that host, so it cannot be run from one.
const TERMINAL_NOTE = {
  en: ' Run it in an ordinary terminal, not inside a conversation on the plugin\'s host.',
  'zh-TW': '請在一般的終端機視窗執行，不要在外掛主機上的對話裡執行。',
  'zh-CN': '请在普通的终端窗口执行，不要在插件主机上的对话里执行。',
};
const DAMAGE_NOTE = {
  en: what => ` The installed copy is also damaged (${what}).`,
  'zh-TW': what => `目前安裝的版本也已損毀（${what}）。`,
  'zh-CN': what => `当前安装的版本也已损坏（${what}）。`,
};

function kind(upgrade) {
  const reason = upgrade.reason;
  if (reason === 'in-use') {
    const base = upgrade.known === false || !upgrade.blockers?.length ? 'in-use-unknown' : 'in-use';
    return upgrade.back === true ? `back-${base}` : base;
  }
  if (reason === 'low-disk') return Number.isFinite(upgrade.free) && Number.isFinite(upgrade.needed) ? 'low-disk' : 'low-disk-unknown';
  if (UPGRADE_REASONS.includes(reason)) return reason;
  return upgrade.damage ? 'damaged' : 'generic';
}

function compose(language, upgrade, { detailMax, blockersShown, programMax }) {
  const words = WORDS[language];
  const detail = typeof upgrade.detail === 'string' && upgrade.detail && detailMax > 0 ? upgrade.detail.slice(0, detailMax) : '';
  const context = { from: upgrade.from || '?', to: upgrade.to || '?', command: upgradeCommand(upgrade), detail: detail ? words.detail(detail) : '',
    list: blockerList(language, upgrade, blockersShown, programMax), free: size(upgrade.free), needed: size(upgrade.needed),
    what: words.damage[upgrade.damage] ?? upgrade.damage ?? '' };
  const key = kind(upgrade);
  const note = upgrade.damage && !['damaged', 'generic', 'replacing', 'rollback-failed', 'copy-waiting', 'quit-by-hand'].includes(key) ? DAMAGE_NOTE[language](context.what) : '';
  const terminal = [UPDATE, ROLLBACK].includes(context.command) && key !== 'own-conversation' ? TERMINAL_NOTE[language] : '';
  // The notes go after the instruction: a short last sentence each.
  return TEXT[key][language](context) + terminal + note;
}

/**
 * The notice for an upgrade `{ from, to, reason?, damage?, detail?, blockers?, blockerCount?, free?, needed?, known?, back? }`:
 * { reason, command, hints: { en, 'zh-TW', 'zh-CN' } }. Each hint names the command and fits the Settings
 * page's 512 characters: the free-text pieces (uv's summary, the list of processes and their paths) shrink first.
 */
export function upgradeNotice(upgrade = {}) {
  const hints = Object.fromEntries(LANGUAGES.map(language => {
    let text = '';
    for (const budget of [{ detailMax: 120, blockersShown: 3, programMax: 120 }, { detailMax: 60, blockersShown: 2, programMax: 80 }, { detailMax: 0, blockersShown: 1, programMax: 40 }]) {
      text = compose(language, upgrade, budget);
      if (text.length <= LIMIT) break;
    }
    return [language, text];
  }));
  return { reason: UPGRADE_REASONS.includes(upgrade.reason) ? upgrade.reason : null, command: upgradeCommand(upgrade), hints };
}

/**
 * The English sentence the command line prints for a refused or failed explicit update. It ends with the issue
 * code, because the kit's resume service recognizes a retryable pending upgrade by that code in an issue text.
 */
export function upgradeSentence(upgrade) { return `${upgradeNotice(upgrade).hints.en} (OMNIGENT_UPGRADE_PENDING)`; }
