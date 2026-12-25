import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAmamiKaiunSchedule,
  buildKaniyakuCargoSchedule,
  parseKyodoScheduleItems,
  carryOverFailedSources,
  findPdfLink,
  parseEffectiveFrom,
  resolvePdfLink,
} from './cargo_schedule.mjs';

test('共同組海運PDFの列と行から島・船名・翌日の入港予定を復元する', () => {
  const items = [
    { text: '2026年 ９月 運航予定表', x: 306.2, y: 556.7 },
    { text: '1', x: 150.1, y: 512.4 },
    { text: '2', x: 193.0, y: 512.4 },
    { text: '奄', x: 134.8, y: 472.9 },
    { text: '美', x: 157.9, y: 472.9 },
    { text: '徳之島', x: 134.5, y: 441.8 },
    { text: '喜界島', x: 134.5, y: 378.5 },
    { text: 'Ｔ', x: 146.9, y: 349.8 },
    { text: '奄', x: 177.6, y: 472.9 },
    { text: '美', x: 200.8, y: 472.9 },
    { text: '沖永良部', x: 177.4, y: 411.2 },
    { text: 'MⅡ', x: 185.3, y: 349.8 },
  ];

  const result = parseKyodoScheduleItems(items);

  assert.deepEqual(
    result.departures.map((entry) => ({
      date: entry.date,
      time: entry.time,
      island: entry.islands[0],
      vessel: entry.vessel,
    })),
    [
      { date: '2026-09-02', time: '06:00頃', island: '奄美大島', vessel: 'つばさ' },
      { date: '2026-09-02', time: '12:00頃', island: '徳之島', vessel: 'つばさ' },
      { date: '2026-09-02', time: '18:00頃', island: '喜界島', vessel: 'つばさ' },
      { date: '2026-09-03', time: '06:00頃', island: '奄美大島', vessel: 'みさきⅡ' },
      { date: '2026-09-03', time: '16:00頃', island: '沖永良部島', vessel: 'みさきⅡ' },
    ],
  );
});

test('鹿児島荷役は時刻未公表の島を推測せず日付だけで案内する', () => {
  const officialText = `
    鹿児島↔︎奄美
    谷山港 毎週月曜日 出港 17:00
    名瀬港 毎週火曜日 入港 10:30
    古仁屋・火曜日夕方 徳之島・水曜日
    谷山港 毎週木曜日 出港 17:00
    名瀬港 毎週金曜日 入港 10:45
    古仁屋・金曜日夕方 沖永良部・日曜日
  `;

  const result = buildKaniyakuCargoSchedule(officialText, {
    from: new Date('2026-09-10T00:00:00+09:00'),
    days: 8,
  });

  assert.deepEqual(
    result.departures.map((entry) => ({
      date: entry.date,
      time: entry.time,
      island: entry.islands[0],
    })),
    [
      { date: '2026-09-11', time: '10:45', island: '奄美大島' },
      { date: '2026-09-11', time: '時刻未公表', island: '奄美大島' },
      { date: '2026-09-13', time: '時刻未公表', island: '沖永良部島' },
      { date: '2026-09-15', time: '10:30', island: '奄美大島' },
      { date: '2026-09-15', time: '時刻未公表', island: '奄美大島' },
      { date: '2026-09-16', time: '時刻未公表', island: '徳之島' },
    ],
  );
});

test('公式ページの相対URLと全角数字を正規化してPDFリンクを返す', () => {
  const html = `
    <a href="/library/current.pdf">9月配船予定表</a>
    <a href="/schedule/amami.pdf">「フェリーきかい」週３便スケジュール（ヨコ）</a>
  `;

  assert.equal(
    resolvePdfLink(
      html,
      /週3便スケジュール（ヨコ）/,
      'https://example.com/amami/time/',
    ),
    'https://example.com/schedule/amami.pdf',
  );
});

const SUPPLY_SOURCES = [
  { id: 'kyodo_cargo', operatorName: '共同組海運', officialUrl: 'https://example.com/k/' },
  { id: 'amami_kaiun_freight_ferry', operatorName: '奄美海運（貨物取扱あり）', officialUrl: 'https://example.com/a/' },
];
const NOW = new Date('2026-12-25T00:30:00+09:00');
const fulfilledKyodo = {
  status: 'fulfilled',
  value: { id: 'kyodo_cargo', departures: [{ date: '2026-12-26' }] },
};
const rejected = { status: 'rejected', reason: new Error('official PDF changed') };

test('失敗した会社だけ前回の予定を残し、過去の便は除いて注記する', () => {
  const previous = [
    { id: 'kyodo_cargo', departures: [{ date: '2026-12-20' }] },
    {
      id: 'amami_kaiun_freight_ferry',
      note: '公式時刻表・配船表に基づく入港予定です。',
      departures: [
        { date: '2026-12-24', note: '予定' },
        { date: '2026-12-25', note: '予定' },
      ],
    },
  ];

  const { operators, failures } = carryOverFailedSources(
    [fulfilledKyodo, rejected],
    SUPPLY_SOURCES,
    previous,
    { now: NOW },
  );

  // 成功した会社は今回の結果をそのまま使う。
  assert.deepEqual(operators[0], fulfilledKyodo.value);
  assert.deepEqual(operators[1].departures.map((entry) => entry.date), ['2026-12-25']);
  assert.match(operators[1].note, /前回取得した内容/);
  assert.match(operators[1].departures[0].note, /前回取得した内容/);
  assert.deepEqual(failures, ['amami_kaiun_freight_ferry: official PDF changed']);
});

test('前回のデータが無い会社は予定を作らず取得失敗と案内する', () => {
  const { operators } = carryOverFailedSources(
    [fulfilledKyodo, rejected],
    SUPPLY_SOURCES,
    [],
    { now: NOW },
  );

  assert.equal(operators[1].id, 'amami_kaiun_freight_ferry');
  assert.equal(operators[1].officialUrl, 'https://example.com/a/');
  assert.equal(operators[1].status, 'unknown');
  assert.match(operators[1].note, /取得できませんでした/);
  assert.deepEqual(operators[1].departures, []);
});

// 公式PDF（週4便）のテキスト抽出結果から必要な部分を座標つきで再現したもの。
function kikaiItems({
  down = { フェリーあまみ: '月木火金', フェリーきかい: '火金水土' },
  up = { フェリーあまみ: '火金水土', フェリーきかい: '水土木日' },
} = {}) {
  const at = (text, x, y) => ({ text, x, y });
  const shipRow = (vessel, days, y) => [
    at('運航日', 118, y),
    at(vessel, 205, y),
    ...[...days].map((day, index) => at(day, [367, 406, 570, 609][index], y)),
  ];
  const texts = [
    '【下り便】', '【上り便】', '喜界', '名瀬', '古仁屋', '平土野',
    '04：30入港', '07：00入港', '09：40入港', '12：20入港', '12：50出港',
    '15：10入港', '17：50入港', '20：30入港', '08：30入港',
  ];
  return [
    ...texts.map((text, index) => at(text, index * 40, 20)),
    ...Object.entries(down).flatMap(([vessel, days], index) =>
      shipRow(vessel, days, 434 - index * 20),
    ),
    ...Object.entries(up).flatMap(([vessel, days], index) =>
      shipRow(vessel, days, 221 - index * 20),
    ),
  ];
}

const namenoArrivals = (result) =>
  result.departures
    .filter((entry) => entry.direction === 'arrival' && entry.time === '07:00')
    .map((entry) => [entry.date, entry.vessel]);

test('奄美海運の週4便は運航日表どおりの船で全寄港地の入出港を作る', () => {
  const result = buildAmamiKaiunSchedule(kikaiItems(), {
    from: new Date('2026-12-28T00:00:00+09:00'),
    days: 7,
  });

  assert.deepEqual(namenoArrivals(result), [
    ['2026-12-29', 'フェリーあまみ'],
    ['2026-12-30', 'フェリーきかい'],
    ['2027-01-01', 'フェリーあまみ'],
    ['2027-01-02', 'フェリーきかい'],
  ]);
  // 基準日1日につき下り便8件・上り便8件。
  assert.equal(result.departures.length, 64);
  assert.equal(
    result.departures[0].label,
    '下り便 フェリーあまみ 鹿児島 出港（予定）',
  );
});

test('運航日表の発着の曜日が食い違う場合は予定を作らない', () => {
  assert.throws(
    () =>
      buildAmamiKaiunSchedule(
        kikaiItems({
          up: { フェリーあまみ: '水土木日', フェリーきかい: '火金水土' },
        }),
      ),
    /運航日表を読み取れません/,
  );
});

test('週4便の適用開始日より前の基準日には予定を作らない', () => {
  const result = buildAmamiKaiunSchedule(kikaiItems(), {
    from: new Date('2026-10-30T00:00:00+09:00'),
    days: 8,
    baseDateFrom: '2026-11-02',
  });

  // 10-30(金)は寄港日の曜日だが、適用開始日(11-02)より前なので含めない。
  assert.deepEqual(
    namenoArrivals(result).map(([date]) => date),
    ['2026-11-03', '2026-11-04', '2026-11-06'],
  );
});

test('PDFリンク文言から週4便の適用開始日を読み取る', () => {
  const html = `
    <a href="/a.pdf">2026年11月2日から　運航スケジュール週４便（あまみ・きかい）</a>
    <a href="/b.pdf">2026年10月30日まで　運航スケジュール週３便（きかい）</a>
  `;
  const link = findPdfLink(html, /週4便/, 'https://example.com/amami/time/');

  assert.equal(link.url, 'https://example.com/a.pdf');
  assert.equal(parseEffectiveFrom(link.text), '2026-11-02');
  assert.equal(findPdfLink(html, /週5便/, 'https://example.com/'), null);
});
