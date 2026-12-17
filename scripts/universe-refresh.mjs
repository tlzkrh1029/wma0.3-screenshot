// Summarize a weekly universe refresh (run by .github/workflows/refresh-universe.yml after build-universe,
// resolve-tickers --new-only and check-tickers --json) and decide what of it to apply.
//
// Compares the new data/universe.json and data/tickers.json with the previous ones. A coin that is new, matched to
// another CoinGecko coin, or given other TradingView tickers is applied only when its TradingView price was checked
// and matches the exchange price (CoinGecko's for a coin on no exchange). Any other such coin is held back: a new
// coin stays out, a re-matched or re-tickered coin keeps its previous entry, and all of them are tried again the next
// week. Held coins and the other things that need a person go to "pending" in data/mapping-log.json, which the page
// shows; applied re-matches and ticker changes get an entry in its log. data/universe.json and data/tickers.json are
// rewritten without the held changes.
// - structural=no: no coin was added, removed, re-matched or re-tickered (market caps and ranks moved); commit
//   directly.
// - structural=yes: open a pull request, which the workflow merges right away.
// Writes the summary (Korean, for the owner) to --body, and structural/title to $GITHUB_OUTPUT when set.
//
// Usage: node scripts/universe-refresh.mjs --old-universe old.json --old-tickers old.json --universe-report r.json
//          --resolve-report r.json --check check.json --body body.md
import { readFile, writeFile, appendFile } from 'node:fs/promises';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const readJson = async (p, def = null) => { if (!p) return def; try { return JSON.parse(await readFile(p, 'utf8')); } catch { return def; } };
const oldU = await readJson(opt('--old-universe'), { coins: [], excluded: [], unmatched: [] });
const oldT = await readJson(opt('--old-tickers'), { coins: [] });
const newU = JSON.parse(await readFile('data/universe.json', 'utf8'));
const newT = JSON.parse(await readFile('data/tickers.json', 'utf8'));
const uRep = await readJson(opt('--universe-report'), { differs: [], duplicates: [] });
const rRep = { resolved: [], manualChanged: [], restored: [], retired: [], ...(await readJson(opt('--resolve-report'), {})) };
// null when check-tickers failed: then nothing was compared, and the text must say so
const check = await readJson(opt('--check'), null), checked = Array.isArray(check);
const exclusions = await readJson('data/exclusions.json', { ids: {} });
const today = new Date().toISOString().slice(0, 10);

const oldBy = new Map(oldU.coins.map((c) => [c.sym, c])), newBy = new Map(newU.coins.map((c) => [c.sym, c]));
const oldTick = new Map(oldT.coins.map((c) => [c.sym, c])), tickBy = new Map(newT.coins.map((c) => [c.sym, c]));
const checkBy = new Map((check || []).map((c) => [c.sym, c]));
const tickers = (t) => [t?.usd, t?.cap].filter(Boolean).join(' · ');
const addedAll = newU.coins.filter((c) => !oldBy.has(c.sym));
const removed = oldU.coins.filter((c) => !newBy.has(c.sym));
const rematchedAll = newU.coins.filter((c) => oldBy.has(c.sym) && oldBy.get(c.sym).id !== c.id);
// same coin, other TradingView tickers (a coin that was missing a ticker and was searched again)
const retickeredAll = newU.coins.filter((c) => oldBy.get(c.sym)?.id === c.id && oldTick.has(c.sym) && tickers(oldTick.get(c.sym)) !== tickers(tickBy.get(c.sym)));
const pinDiffers = uRep.differs.filter((d) => d.pin);
// coins added by hand that an exchange now lists, or that CoinGecko gives no market cap; and existing added coins
// whose TradingView price left CoinGecko's (they have no exchange price to compare with)
const addNotes = uRep.differs.filter((d) => d.add);
const addedOff = (check || []).filter((c) => c.tvOff && oldBy.has(c.sym) && newBy.get(c.sym)?.ex === '' && !rematchedAll.some((r) => r.sym === c.sym)
  && !retickeredAll.some((r) => r.sym === c.sym));

const EX = { U: '업비트', B: '빗썸', N: '바이낸스' };
const ADDED = '업비트·빗썸·바이낸스 미상장(직접 추가한 종목)';
const exName = (x) => [...(x || '')].map((k) => EX[k]).filter(Boolean).join('·') || ADDED;
const unlisted = (sym) => newBy.get(sym)?.ex === '';
// plain digits, never exponent form: $65,430, $0.523, $0.00000024
const usd = (v) => (v == null ? '-' : `$${v.toLocaleString('en-US', { maximumSignificantDigits: v >= 1 ? 4 : 3 })}`);
const cell = (s) => String(s ?? '-').replace(/\|/g, '\\|');
const priceText = (sym) => {
  const p = checkBy.get(sym)?.price; if (!p) return '';
  return p.exchange == null ? `TradingView ${usd(p.tradingview)} / CoinGecko ${usd(p.coingecko)}` : `거래소 ${usd(p.exchange)} / TradingView ${usd(p.tradingview)} / CoinGecko ${usd(p.coingecko)}`;
};
const priceNote = (sym) => {
  if (!checked) return '가격 대조 못 함 (점검 실패)';
  const c = checkBy.get(sym); if (!c) return unlisted(sym) ? 'CoinGecko 가격과 일치(세 거래소 미상장)' : '거래소 가격과 일치';
  if (c.priceOff) return `**${priceText(sym)}**`;
  return c.notes.join('; ');
};

// Why a new, re-matched or re-tickered coin cannot be applied yet; null when its TradingView price matches (a low
// resolver confidence or a market-cap gap alone does not hold a coin back: the price check is what counts).
function holdReason(c) {
  const t = tickBy.get(c.sym) || {}, k = checkBy.get(c.sym);
  if (!t.usd && !t.cap) return ['TradingView 티커 없음', 'TradingView 티커를 찾지 못했습니다. TradingView에 이 코인의 티커가 생기면 다음 갱신에서 들어옵니다.'];
  if (!checked) return ['가격 점검 실패', '가격 점검(check-tickers)이 실패해서 TradingView 가격을 대조하지 못했습니다. 다음 갱신에서 다시 대조합니다.'];
  if (!k) return null;
  const ref = unlisted(c.sym) ? 'CoinGecko' : '거래소', fix = `맞는 티커를 직접 넣으려면 data/tickers.json "retired"에 이 코인(${c.id})의 항목을 "manual": true로 넣습니다.`;
  if (k.tvOff && k.cgOff) return ['TradingView·CoinGecko 가격 불일치', `TradingView와 CoinGecko 가격이 모두 거래소와 다릅니다 (${priceText(c.sym)}). CoinGecko 매칭이 다른 코인이고, 이름으로 찾은 TradingView 티커도 그 코인을 따라갔을 가능성이 큽니다. data/exclusions.json "ids"에 맞는 코인을 고정하면 다음 갱신에서 들어옵니다.`];
  if (k.tvOff) return ['TradingView 가격 불일치', `TradingView 티커 ${t.usd || t.cap}의 가격이 ${ref}와 다릅니다 (${priceText(c.sym)}). 다른 코인의 티커일 가능성이 큽니다. 다음 갱신에서 티커를 다시 찾습니다. ${fix}`];
  if (k.cgOff) return ['CoinGecko 가격 불일치', `CoinGecko 가격이 거래소와 다릅니다 (${priceText(c.sym)}). CoinGecko 매칭이 다른 코인일 가능성이 큽니다. data/exclusions.json "ids"에 맞는 코인을 고정하면 다음 갱신에서 들어옵니다.`];
  if (k.noData) return ['일봉 없음', `TradingView 티커(${tickers(t)})에서 일봉을 받지 못해 가격을 대조하지 못했습니다 (${k.notes.join('; ')}). 다음 갱신에서 다시 대조합니다.`];
  if (k.stale) return ['마지막 봉이 오래됨', `TradingView 티커(${tickers(t)})의 마지막 봉이 오래되었습니다 (${k.notes.join('; ')}). 거래가 끝난 다른 코인의 티커일 수 있습니다. ${fix}`];
  if (k.notes.includes('no exchange price')) return ['거래소 가격 없음', '거래소 가격을 얻지 못해 TradingView 가격을 대조하지 못했습니다. 다음 갱신에서 다시 대조합니다.'];
  if (k.notes.includes('no exchange or CoinGecko price')) return ['CoinGecko 가격 없음', '세 거래소에 없는 코인인데 CoinGecko 가격도 얻지 못해 TradingView 가격을 대조하지 못했습니다. 다음 갱신에서 다시 대조합니다.'];
  return null;
}
const held = [];
for (const [kind, list] of [['added', addedAll], ['rematched', rematchedAll], ['retickered', retickeredAll]]) {
  for (const c of list) { const r = holdReason(c); if (r) held.push({ kind, c, why: r[0], text: r[1], t: tickBy.get(c.sym) || null }); }
}
const heldSyms = new Set(held.map((h) => h.c.sym));
const added = addedAll.filter((c) => !heldSyms.has(c.sym));
const rematched = rematchedAll.filter((c) => !heldSyms.has(c.sym));
const retickered = retickeredAll.filter((c) => !heldSyms.has(c.sym));
const structural = added.length + removed.length + rematched.length + retickered.length > 0;

// take the held changes back out of the lists: a new coin is dropped (a manual fix restored for it goes back to
// "retired"), a re-matched or re-tickered coin gets its previous entries back
if (held.length) {
  const dropU = new Set(), dropT = new Set();
  for (const h of held) {
    const sym = h.c.sym;
    if (h.kind === 'added') {
      dropU.add(sym); dropT.add(sym);
      if (h.t?.manual && h.t.cg) (newT.retired ||= {})[h.t.cg] = h.t;
      continue;
    }
    newU.coins[newU.coins.findIndex((c) => c.sym === sym)] = { ...oldBy.get(sym) };
    const i = newT.coins.findIndex((c) => c.sym === sym);
    if (oldTick.has(sym)) { if (i >= 0) newT.coins[i] = oldTick.get(sym); else newT.coins.push(oldTick.get(sym)); } else if (i >= 0) dropT.add(sym);
  }
  newU.coins = newU.coins.filter((c) => !dropU.has(c.sym)).map((c, i) => ({ ...c, rank: i + 1 }));
  const rankOf = new Map(newU.coins.map((c) => [c.sym, c.rank]));
  newT.coins = newT.coins.filter((c) => !dropT.has(c.sym)).map((c) => (rankOf.has(c.sym) ? { ...c, rank: rankOf.get(c.sym) } : c));
  await writeFile('data/universe.json', JSON.stringify(newU));
  await writeFile('data/tickers.json', JSON.stringify(newT, null, 1));
}
const rankNow = new Map(newU.coins.map((c) => [c.sym, c.rank]));

const aliasOf = new Map(Object.entries(exclusions.ids || {}).flatMap(([sym, o]) => (o.also || []).map((a) => [a, sym])));
const whyRemoved = (c) => {
  const ex = newU.excluded.find((e) => e.sym === c.sym);
  if (ex) return ex.kind === 'stablecoin' ? '스테이블코인으로 분류됨' : '증권형 토큰으로 분류됨';
  const dup = uRep.duplicates.find((d) => d.dropped === c.sym);
  if (dup) return `${dup.kept}와 같은 코인(${dup.id})이라 빠짐 ('확인이 필요한 것' 참고)`;
  if (aliasOf.has(c.sym)) return `${aliasOf.get(c.sym)}의 별칭("also")으로 합쳐짐`;
  const far = uRep.differs.find((d) => d.sym === c.sym && d.matched === null);
  if (far) return `거래소 티커가 가리키는 코인(${far.exchange.id})이 CoinGecko ${far.exchange.rank ?? '?'}위로 3,000위 밖`;
  if (newU.unmatched.includes(c.sym)) return 'CoinGecko 3,000위 밖이거나 매칭되는 코인이 없음';
  if (c.match === 'add') return exclusions.add?.[c.sym] ? 'CoinGecko에 시가총액이 없어 빠짐(직접 추가 목록에는 남아 있음)' : '직접 추가 목록(data/exclusions.json "add")에서 빠짐';
  return '세 거래소 모두에서 상장 폐지';
};

// held coins and the things that need a person: in the summary and, as "pending", on the page
const pending = held.map((h) => {
  const o = oldBy.get(h.c.sym);
  const lead = h.kind === 'rematched' ? `CoinGecko 매칭이 ${o.name} (${o.id})에서 ${h.c.name} (${h.c.id})로 바뀌었지만 이전 매칭을 유지했습니다. `
    : h.kind === 'retickered' ? `TradingView 티커를 ${tickers(oldTick.get(h.c.sym)) || '없음'}에서 ${tickers(h.t) || '없음'}로 바꾸려 했지만 이전 티커를 유지했습니다. ` : '';
  return { sym: h.c.sym, name: h.c.name, kind: 'held', why: h.why, text: lead + h.text };
});
const note = (sym, why, text) => pending.push({ sym, kind: 'note', why, text });
for (const d of uRep.duplicates) {
  const named = (d.droppedNames || []).filter((id) => id !== d.id);
  if (d.how?.[d.kept] === 'add') { note(d.dropped, '직접 추가한 코인과 같은 코인', `직접 추가한 ${d.kept}와 같은 코인(${d.name}, ${d.id})이 이 심볼로 거래소에 상장되어 빠졌습니다. 같은 코인이면 data/exclusions.json의 ${d.kept} 항목을 "add"에서 "ids"로 옮기고 "also": ["${d.dropped}"]를 넣어야 합니다.`); continue; }
  if (named.length) note(d.dropped, '다른 코인일 가능성', `${d.kept}와 같은 코인(${d.name}, ${d.id})으로 매칭되어 빠졌지만, ${d.dropped}의 거래소 티커는 ${named.join(', ')}를 가리킵니다. 다른 코인일 가능성이 크니 별칭으로 합치지 말고 data/exclusions.json "ids"에 맞는 코인을 고정해야 합니다.`);
  else note(d.dropped, '같은 코인의 다른 심볼', `${d.kept}와 같은 코인(${d.name}, ${d.id})을 가리켜서 빠졌습니다. 같은 코인이면 data/exclusions.json "ids"의 ${d.kept} 항목에 "also": ["${d.dropped}"]를 넣어야 합니다.`);
}
for (const d of addNotes) {
  if (d.noCap) note(d.sym, 'CoinGecko 시가총액 없음', `직접 추가한 코인(${d.add})의 CoinGecko 시가총액이 없어서 이번 목록에서 빠졌습니다. data/exclusions.json "add"의 CoinGecko id가 맞는지 확인해야 합니다.`);
  else if (d.exchange) note(d.sym, '거래소 상장 코인과 다를 수 있음', `직접 추가한 코인(${d.add})과 같은 심볼이 거래소에 상장되었는데, 그 거래소 티커는 다른 코인(${d.exchange.id})을 가리킵니다. 지금은 "add" 항목이 고정(pin)처럼 ${d.add}를 유지하지만, 거래소 상장 표시와 가격 대조는 다른 코인의 것일 수 있으니 확인해야 합니다.`);
  else note(d.sym, '거래소에 상장됨', `직접 추가한 코인(${d.add})이 이제 세 거래소 가운데 한 곳 이상에 상장되었습니다. data/exclusions.json "add" 항목은 "ids"의 고정(pin)과 똑같이 작동하므로 그대로 두어도 됩니다. 정리하려면 이 항목을 "ids"로 옮기면 됩니다.`);
}
for (const c of addedOff) note(c.sym, 'TradingView 가격 불일치', `직접 추가한 코인의 TradingView 가격이 CoinGecko와 다릅니다 (${priceText(c.sym)}). 티커가 다른 코인으로 바뀌었는지 확인해야 합니다.`);
for (const d of pinDiffers) note(d.sym, '고정과 거래소 티커가 다름', `고정(pin)한 코인은 ${d.pin}인데, 이 심볼의 거래소 티커는 어느 것도 그 코인을 가리키지 않고 ${d.exchange.id}를 가리킵니다.`);
for (const m of rRep.manualChanged) note(m.sym, '수동 티커의 코인이 바뀜', `손으로 고친 티커(${[m.usd, m.cap].filter(Boolean).join(' · ')})인데 CoinGecko 코인이 ${m.was}에서 ${m.now}로 바뀌었습니다. 티커가 여전히 맞으면 data/tickers.json의 "cg"를 ${m.now}로 바꾸고, 아니면 티커를 고쳐야 합니다. 그때까지 매주 다시 알립니다.`);
const heldItems = pending.filter((p) => p.kind === 'held'), notes = pending.filter((p) => p.kind === 'note');
// manual fixes that moved with their coin (informational; a restored fix passed the same price check)
const info = [
  ...rRep.restored.filter((r) => !heldSyms.has(r.sym)).map((r) => `- **${r.sym}**: 전에 손으로 고친 티커(${[r.usd, r.cap].filter(Boolean).join(' · ')}, 이전 심볼 ${r.from})를 다시 적용했습니다.`),
  ...rRep.retired.map((r) => `- **${r.sym}**: 종목이 빠져서 손으로 고친 티커(${[r.usd, r.cap].filter(Boolean).join(' · ')})를 data/tickers.json "retired"에 보관했습니다. 이 코인(${r.cg})이 돌아오면 다시 적용됩니다.`),
];

const lines = [];
lines.push(`CoinGecko 기준으로 종목 목록(업비트·빗썸·바이낸스 상장 코인과 직접 추가한 코인)을 다시 만들고, 새로 들어온 종목의 TradingView 티커를 찾아 ${checked ? '거래소 가격(세 거래소에 없는 코인은 CoinGecko 가격)과 대조했습니다' : '거래소 가격과 대조하려 했지만 점검이 실패했습니다'}. 가격이 맞는 변경만 반영했고, 맞지 않거나 대조하지 못한 종목은 보류했습니다. (${today})`, '');
lines.push('| 항목 | 값 |', '|---|---|',
  `| 종목 수 | ${oldU.coins.length} → ${newU.coins.length} |`, `| 새 종목 | ${added.length} |`, `| 빠진 종목 | ${removed.length} |`,
  `| CoinGecko 매칭이 바뀐 종목 | ${rematched.length} |`, `| 티커만 바뀐 종목 | ${retickered.length} |`, `| 보류한 종목 | ${heldItems.length} |`,
  `| 확인이 필요한 것 | ${notes.length} |`, '');
if (added.length) {
  lines.push('### 새 종목', '', '| 순위 | 심볼 | 이름 | 거래소 | TradingView 티커 | 해석 확신도 | 가격 대조 |', '|---|---|---|---|---|---|---|');
  for (const c of added) {
    const t = tickBy.get(c.sym) || {};
    lines.push(`| ${rankNow.get(c.sym) ?? c.rank} | ${cell(c.sym)} | ${cell(c.name)} | ${exName(c.ex)} | ${cell(tickers(t) || '없음')} | ${cell(t.confidence)} | ${cell(priceNote(c.sym))} |`);
  }
  lines.push('');
}
if (removed.length) {
  lines.push('### 빠진 종목', '', '| 심볼 | 이름 | 이유 |', '|---|---|---|');
  for (const c of removed) lines.push(`| ${cell(c.sym)} | ${cell(c.name)} | ${cell(whyRemoved(c))} |`);
  lines.push('', '빠진 종목의 일봉 파일은 다음 매일 수집에서 지워집니다(한 번에 10% 넘게 지우게 되면 수집이 멈추고 알립니다).', '');
}
if (rematched.length) {
  lines.push('### CoinGecko 매칭이 바뀐 종목', '', '같은 심볼이 다른 CoinGecko 코인을 가리키게 되었습니다. 매핑 기록(data/mapping-log.json)에 자동으로 추가했습니다. 매칭 방식: exchange = 거래소 티커, symbol = 같은 심볼 중 시가총액 최대, pin = 고정, add = 직접 추가(세 거래소 미상장).', '',
    '| 심볼 | 이전 | 현재 | 매칭 방식 | 새 TradingView 티커 | 가격 대조 |', '|---|---|---|---|---|---|');
  for (const c of rematched) {
    const o = oldBy.get(c.sym), t = tickBy.get(c.sym) || {};
    lines.push(`| ${cell(c.sym)} | ${cell(`${o.name} (${o.id})`)} | ${cell(`${c.name} (${c.id})`)} | ${cell(c.match)} | ${cell(tickers(t) || '없음')} | ${cell(priceNote(c.sym))} |`);
  }
  lines.push('');
}
if (retickered.length) {
  lines.push('### 티커만 바뀐 종목', '', '같은 CoinGecko 코인의 TradingView 티커를 다시 찾아 바꿨습니다. 매핑 기록(data/mapping-log.json)에 자동으로 추가했습니다.', '',
    '| 심볼 | 이전 티커 | 새 티커 | 가격 대조 |', '|---|---|---|---|');
  for (const c of retickered) lines.push(`| ${cell(c.sym)} | ${cell(tickers(oldTick.get(c.sym)) || '없음')} | ${cell(tickers(tickBy.get(c.sym)) || '없음')} | ${cell(priceNote(c.sym))} |`);
  lines.push('');
}
if (heldItems.length) {
  lines.push('### 보류한 종목', '', '가격 대조를 통과하지 못해서 이번에는 반영하지 않았습니다. 새 종목은 목록에서 빼고, 매칭이나 티커가 바뀐 종목은 이전 상태로 두었습니다. 모두 다음 갱신에서 다시 대조하며, 사이트 맨 위의 티커 매핑 기록에도 표시됩니다.', '');
  for (const p of heldItems) lines.push(`- **${p.sym}** (${p.name}, ${p.why}): ${p.text}`);
  lines.push('');
}
if (notes.length) lines.push('### 확인이 필요한 것', '', ...notes.map((p) => `- **${p.sym}**: ${p.text}`), '');
if (info.length) lines.push('### 손으로 고친 티커', '', ...info, '');
const others = (check || []).filter((c) => c.priceOff && oldBy.has(c.sym) && !unlisted(c.sym) && ![...rematchedAll, ...retickeredAll].some((r) => r.sym === c.sym));
if (others.length) {
  lines.push(`<details><summary>기존 종목 중 가격이 거래소와 1.5배 넘게 다른 것 (${others.length}종, 거래량이 적은 거래소 시세 탓일 수 있음)</summary>`, '',
    '| 심볼 | 거래소 | 거래소 가격 | TradingView | CoinGecko |', '|---|---|---|---|---|');
  for (const c of others) lines.push(`| ${cell(c.sym)} | ${cell(c.price.ex)} | ${usd(c.price.exchange)} | ${usd(c.price.tradingview)} | ${usd(c.price.coingecko)} |`);
  lines.push('', '</details>', '');
}
lines.push(structural ? '이 PR은 갱신 워크플로가 바로 병합합니다. 다음 매일 수집이 새 티커의 전체 이력을 받고 사이트에 반영합니다.' : '반영할 구조 변화가 없어서 시가총액과 순위만 바로 반영했습니다.');
lines.push('', '종목 목록과 시가총액: Data provided by CoinGecko (https://www.coingecko.com/)');

// record applied re-matches and ticker changes in the mapping log, the date of this check, and what is pending
{
  const log = await readJson('data/mapping-log.json', null);
  if (log) {
    for (const c of rematched) {
      const o = oldBy.get(c.sym);
      log.entries.unshift({ date: today, sym: c.sym, kind: 'coingecko', was: `${o.name} (${o.id})`, now: `${c.name} (${c.id})`,
        why: `주간 갱신에서 ${c.match === 'exchange' ? 'CoinGecko 거래소 티커' : c.match === 'pin' ? '고정(pin)' : c.match === 'add' ? '직접 추가(고정)' : '같은 심볼 중 시가총액 최대'} 기준으로 매칭이 바뀜` });
    }
    // same CoinGecko coin, other TradingView tickers (applied only when the price check passed)
    const named = (t) => `${tickers(t) || '없음'}${t?.tvName ? ` (${t.tvName})` : ''}`;
    for (const c of retickered) {
      log.entries.unshift({ date: today, sym: c.sym, kind: 'tradingview', was: named(oldTick.get(c.sym)), now: named(tickBy.get(c.sym)),
        why: `주간 갱신에서 TradingView 티커를 다시 찾아 바꿈 (${priceNote(c.sym).replace(/\*\*/g, '')})` });
    }
    if (checked) log.checkedAt = today; // the date of the last check that actually ran
    if (pending.length) log.pending = { date: today, items: pending };
    else delete log.pending;
    await writeFile('data/mapping-log.json', JSON.stringify(log, null, 1) + '\n');
  }
}
const parts = [added.length && `새 종목 ${added.length}`, removed.length && `빠진 종목 ${removed.length}`, rematched.length && `매칭 변경 ${rematched.length}`,
  retickered.length && `티커 변경 ${retickered.length}`, heldItems.length && `보류 ${heldItems.length}`,
  notes.length && `확인 ${notes.length}`].filter(Boolean);
const title = `주간 종목 갱신 (${today}): ${parts.join(', ') || '구조 변화 없음'}`;
const body = lines.join('\n');
if (opt('--body')) await writeFile(opt('--body'), body);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `structural=${structural ? 'yes' : 'no'}\ntitle=${title}\n`);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `## ${title}\n\n${body}\n`);
console.log(title);
