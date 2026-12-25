import { load } from 'cheerio';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const UA =
  'amami-unkou-navi-bot/1.0 (+https://github.com/yunosukeyoshioka/amami-unkou-navi-config)';

const PORTS = {
  奄美大島: '名瀬港',
  喜界島: '湾港',
  徳之島: '亀徳港',
  沖永良部島: '和泊港',
};

const ARRIVAL_TIMES = {
  奄美大島: '06:00頃',
  徳之島: '12:00頃',
  沖永良部島: '16:00頃',
  喜界島: '18:00頃',
};

function asciiDigits(value) {
  return value.replace(/[０-９]/g, (digit) =>
    String.fromCharCode(digit.charCodeAt(0) - 0xfee0),
  );
}

function isoDate(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day))
    .toISOString()
    .slice(0, 10);
}

function addDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function tokyoDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = (type) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
  };
}

function dateRange(from, days) {
  const { year, month, day } = tokyoDateParts(from);
  const start = new Date(Date.UTC(year, month - 1, day));
  return Array.from({ length: days }, (_, index) => addDays(start, index));
}

function scheduledArrival({
  operatorName,
  vessel,
  routeName,
  island,
  port,
  date,
  time,
  officialUrl,
  mode = 'cargo',
}) {
  return {
    label: `${vessel ?? operatorName} ${port} 入港（予定）`,
    time,
    date,
    status: 'unknown',
    note: '公式時刻表・配船表に基づく予定です。実際の運航状況は公式サイトでご確認ください。',
    direction: 'arrival',
    islands: [island],
    arrivalLocation: port,
    isScheduled: true,
    vessel: vessel ?? null,
    routeName,
    officialUrl,
    mode,
  };
}

// scheduledArrivalの汎用版。入港・出港どちらのイベントも生成でき、
// 「下り便」「上り便」ラベル接頭辞と区間の出発地・到着地（前後の寄港地）を
// 指定できる。往復・寄港地別に入出港時刻が公開されている航路
// （奄美海運のフェリーきかい等）向け。
function scheduledEvent({
  operatorName,
  vessel,
  routeName,
  islands,
  port,
  date,
  time,
  officialUrl,
  mode = 'cargo',
  direction,
  labelPrefix,
  departureLocation,
  arrivalLocation,
}) {
  const directionLabel = direction === 'arrival' ? '入港' : '出港';
  const prefix = labelPrefix ? `${labelPrefix} ` : '';
  return {
    label: `${prefix}${vessel ?? operatorName} ${port} ${directionLabel}（予定）`,
    time,
    date,
    status: 'unknown',
    note: '公式時刻表・配船表に基づく予定です。実際の運航状況は公式サイトでご確認ください。',
    direction,
    islands,
    departureLocation,
    arrivalLocation,
    isScheduled: true,
    vessel: vessel ?? null,
    routeName,
    officialUrl,
    mode,
  };
}

function operatorResult({
  id,
  operatorName,
  routeName,
  mode = 'cargo',
  officialUrl,
  departures,
}) {
  return {
    id,
    operatorName,
    routeName,
    mode,
    status: 'unknown',
    note: '公式時刻表・配船表に基づく入港予定です。',
    officialUrl,
    departures: departures.sort((a, b) =>
      `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`),
    ),
  };
}

export function parseKyodoScheduleItems(items) {
  const normalized = items.map((item) => ({
    ...item,
    text: asciiDigits(item.text),
  }));

  // タイトル部分は「2026年」「運航予定表」「10月」のように複数の
  // テキストアイテムへ分かれて格納されることがあり、PDF内部の並び順は
  // 見た目のx座標順とは限らない。そのため文字列を単純結合して正規表現
  // マッチするのではなく、「年」を含むアイテムを起点に、同じ行（yが
  // 最も近い）にある「M月」単体のアイテムを探して年月を特定する。
  const yearItem = normalized.find((item) => /\d{4}年/.test(item.text));
  if (!yearItem) {
    throw new Error('共同組海運の配船表から年月を特定できません');
  }
  const year = Number(yearItem.text.match(/(\d{4})年/)[1]);

  const sameItemMonth = yearItem.text.match(/(\d{1,2})月/);
  let month;
  if (sameItemMonth) {
    month = Number(sameItemMonth[1]);
  } else {
    const monthItem = normalized
      .filter((item) => /^\d{1,2}月$/.test(item.text.trim()))
      .sort((a, b) => Math.abs(a.y - yearItem.y) - Math.abs(b.y - yearItem.y))[0];
    if (!monthItem) {
      throw new Error('共同組海運の配船表から年月を特定できません');
    }
    month = Number(monthItem.text.trim().match(/(\d{1,2})月/)[1]);
  }

  const headers = items
    .filter((item) => /^\d{1,2}$/.test(asciiDigits(item.text.trim())))
    .map((item) => ({ ...item, day: Number(asciiDigits(item.text.trim())) }))
    .filter(
      (item) =>
        (item.y > 490 && item.y < 525) ||
        (item.y > 300 && item.y < 330),
    );
  const vesselItems = items.filter(
    (item) =>
      /^(?:Ｔ|T|MⅡ|Ｍ\s*Ⅱ)$/.test(item.text.trim()) &&
      ((item.y > 335 && item.y < 365) ||
        (item.y > 145 && item.y < 175)),
  );

  const destinations = [];
  for (const item of items) {
    let island;
    if (item.text.trim() === '徳之島') island = '徳之島';
    if (item.text.trim() === '沖永良部') island = '沖永良部島';
    if (item.text.trim() === '喜界島') island = '喜界島';
    if (
      item.text.trim() === '奄' &&
      items.some(
        (other) =>
          other.text.trim() === '美' &&
          Math.abs(other.y - item.y) < 1 &&
          other.x > item.x &&
          other.x - item.x < 30,
      )
    ) {
      island = '奄美大島';
    }
    if (!island) continue;
    const isTop = item.y > 330;
    const panelHeaders = headers.filter((header) =>
      isTop ? header.y > 490 : header.y < 330,
    );
    const header = panelHeaders.reduce(
      (nearest, candidate) =>
        !nearest ||
        Math.abs(candidate.x - item.x) < Math.abs(nearest.x - item.x)
          ? candidate
          : nearest,
      null,
    );
    if (!header || Math.abs(header.x - item.x) > 22) continue;
    const panelVessels = vesselItems.filter((vessel) =>
      isTop ? vessel.y > 330 : vessel.y < 200,
    );
    const vesselItem = panelVessels.reduce(
      (nearest, candidate) =>
        !nearest ||
        Math.abs(candidate.x - header.x) < Math.abs(nearest.x - header.x)
          ? candidate
          : nearest,
      null,
    );
    if (!vesselItem || Math.abs(vesselItem.x - header.x) > 22) continue;
    const vessel = /M|Ｍ/.test(vesselItem.text) ? 'みさきⅡ' : 'つばさ';
    destinations.push({ island, day: header.day, vessel });
  }

  const seen = new Set();
  const departures = destinations
    .filter(({ island, day, vessel }) => {
      const key = `${island}-${day}-${vessel}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ island, day, vessel }) =>
      scheduledArrival({
        operatorName: '共同組海運',
        vessel,
        routeName: '鹿児島谷山港〜奄美群島',
        island,
        port: PORTS[island],
        date: isoDate(year, month, day + 1),
        time: ARRIVAL_TIMES[island],
        officialUrl: 'https://www.kyoudougumikaiun.co.jp/',
      }),
    );

  return operatorResult({
    id: 'kyodo_cargo',
    operatorName: '共同組海運',
    routeName: 'みさきⅡ・つばさ／鹿児島谷山港〜奄美群島',
    officialUrl: 'https://www.kyoudougumikaiun.co.jp/',
    departures,
  });
}

export function buildKaniyakuCargoSchedule(
  officialText,
  { from = new Date(), days = 14 } = {},
) {
  const text = officialText.replace(/\s+/g, '');
  const required = [
    '毎週月曜日',
    '毎週火曜日',
    '毎週木曜日',
    '毎週金曜日',
    '古仁屋・火曜日夕方',
    '古仁屋・金曜日夕方',
    '徳之島・水曜日',
    '沖永良部・日曜日',
  ];
  if (!required.every((marker) => text.includes(marker))) {
    throw new Error('鹿児島荷役の公式週間ダイヤを確認できません');
  }
  const tuesdayTime = text.match(
    /名瀬港毎週火曜日入港(\d{1,2}:\d{2})/,
  )?.[1];
  const fridayTime = text.match(
    /名瀬港毎週金曜日入港(\d{1,2}:\d{2})/,
  )?.[1];
  if (!tuesdayTime || !fridayTime) {
    throw new Error('鹿児島荷役の名瀬港入港時刻を確認できません');
  }

  const departures = [];
  for (const date of dateRange(from, days)) {
    const day = date.getUTCDay();
    const iso = date.toISOString().slice(0, 10);
    if (day === 2 || day === 5) {
      departures.push(
        scheduledArrival({
          operatorName: '鹿児島荷役海陸運輸',
          routeName: '鹿児島谷山港〜奄美',
          island: '奄美大島',
          port: '名瀬港',
          date: iso,
          time: day === 2 ? tuesdayTime : fridayTime,
          officialUrl: 'https://www.kaniyaku.co.jp/passage/',
        }),
      );
      departures.push(
        scheduledArrival({
          operatorName: '鹿児島荷役海陸運輸',
          routeName: '鹿児島谷山港〜奄美',
          island: '奄美大島',
          port: '古仁屋港',
          date: iso,
          time: '時刻未公表',
          officialUrl: 'https://www.kaniyaku.co.jp/passage/',
        }),
      );
    }
    if (day === 3) {
      departures.push(
        scheduledArrival({
          operatorName: '鹿児島荷役海陸運輸',
          routeName: '鹿児島谷山港〜奄美',
          island: '徳之島',
          port: '亀徳港',
          date: iso,
          time: '時刻未公表',
          officialUrl: 'https://www.kaniyaku.co.jp/passage/',
        }),
      );
    }
    if (day === 0) {
      departures.push(
        scheduledArrival({
          operatorName: '鹿児島荷役海陸運輸',
          routeName: '鹿児島谷山港〜奄美',
          island: '沖永良部島',
          port: '和泊港',
          date: iso,
          time: '時刻未公表',
          officialUrl: 'https://www.kaniyaku.co.jp/passage/',
        }),
      );
    }
  }

  return operatorResult({
    id: 'kaniyaku_cargo',
    operatorName: '鹿児島荷役海陸運輸',
    routeName: '貨物船／鹿児島谷山港〜奄美',
    officialUrl: 'https://www.kaniyaku.co.jp/passage/',
    departures,
  });
}

// フェリーきかいの寄港地→島。鹿児島（鹿児島本港北埠頭）はどの島にも
// 属さないため、この対応表には含めない。
const KIKAI_PORT_ISLAND = {
  湾港: '喜界島',
  名瀬港: '奄美大島',
  古仁屋港: '奄美大島',
  平土野港: '徳之島',
};
const KIKAI_ROUTE_ISLANDS = ['喜界島', '奄美大島', '徳之島'];

// 運航スケジュール（公式PDF）から復元した寄港地別テンプレート。
// dayOffsetは「基準日（下り便は平土野入港日、上り便は平土野出港日）」
// からの相対日数。
const KIKAI_DOWN_TEMPLATE = [
  { port: '鹿児島', dayOffset: -1, dep: '17:30' },
  { port: '湾港', dayOffset: 0, arr: '04:30', dep: '05:00' },
  { port: '名瀬港', dayOffset: 0, arr: '07:00', dep: '07:30' },
  { port: '古仁屋港', dayOffset: 0, arr: '09:40', dep: '10:00' },
  { port: '平土野港', dayOffset: 0, arr: '12:20' },
];
const KIKAI_UP_TEMPLATE = [
  { port: '平土野港', dayOffset: 0, dep: '12:50' },
  { port: '古仁屋港', dayOffset: 0, arr: '15:10', dep: '15:30' },
  { port: '名瀬港', dayOffset: 0, arr: '17:50', dep: '18:20' },
  { port: '湾港', dayOffset: 0, arr: '20:30', dep: '21:00' },
  { port: '鹿児島', dayOffset: 1, arr: '08:30' },
];

const KIKAI_VESSELS = ['フェリーあまみ', 'フェリーきかい'];
const KIKAI_MARKERS = [
  '【下り便】',
  '【上り便】',
  '喜界',
  '名瀬',
  '古仁屋',
  '平土野',
  '04:30',
  '07:00',
  '09:40',
  '12:20',
  '12:50',
  '15:10',
  '17:50',
  '20:30',
  '08:30',
];

function normalizeKikaiText(value) {
  return asciiDigits(value)
    .replace(/[⽉月]/g, '月')
    .replace(/[⽔水]/g, '水')
    .replace(/[⾦金]/g, '金')
    .replace(/[⽕火]/g, '火')
    .replace(/[⽊木]/g, '木')
    .replace(/[⼟土]/g, '土')
    .replace(/[⿅鹿]/g, '鹿')
    .replace(/[⼊入]/g, '入')
    .replace(/[：:]/g, ':')
    .replace(/\s+/g, '');
}

// 公式PDFの運航日表から、奄美各島に寄港する曜日（日=0）ごとの担当船を読み取る。
// 表は下り便・上り便の順に上下に並び、船の行ごとに「発の曜日2つ・着の曜日2つ」が
// 船名の右に並ぶ。割り当ては改定で入れ替わるため固定値にせず、発着の曜日が
// 1日ずれていること、下り便と上り便の寄港日が一致することまで確認する。
export function parseKikaiShipDays(items) {
  const fail = () => {
    throw new Error('奄美海運の運航日表を読み取れません');
  };
  const shipDays = {};
  for (const vessel of KIKAI_VESSELS) {
    const rows = items
      .filter((item) => normalizeKikaiText(item.text) === vessel)
      .sort((a, b) => b.y - a.y)
      .map((label) => {
        const text = items
          .filter((item) => item.x > label.x && Math.abs(item.y - label.y) <= 4)
          .sort((a, b) => a.x - b.x)
          .map((item) => normalizeKikaiText(item.text))
          .join('');
        return (text.match(/[日月火水木金土]/g) ?? []).map((day) =>
          '日月火水木金土'.indexOf(day),
        );
      });
    if (rows.length !== 2 || rows.some((row) => row.length !== 4)) fail();
    const isNextDay = ([a, b, c, d]) => c === (a + 1) % 7 && d === (b + 1) % 7;
    if (!rows.every(isNextDay)) fail();
    const [down, up] = rows;
    const islandDays = down.slice(2);
    if (islandDays.join() !== up.slice(0, 2).join()) fail();
    for (const day of islandDays) {
      if (shipDays[day]) fail();
      shipDays[day] = vessel;
    }
  }
  return shipDays;
}

// baseDateFrom（以上）は、基準日（奄美各島寄港日）を絞り込むISO日付。
export function buildAmamiKaiunSchedule(
  pdfItems,
  { from = new Date(), days = 14, baseDateFrom } = {},
) {
  const text = normalizeKikaiText(pdfItems.map((item) => item.text).join(' '));
  if (!KIKAI_MARKERS.every((marker) => text.includes(marker))) {
    throw new Error('奄美海運の運航ダイヤを確認できません');
  }
  const shipDays = parseKikaiShipDays(pdfItems);

  const departures = [];
  for (const date of dateRange(from, days)) {
    const vessel = shipDays[date.getUTCDay()];
    if (!vessel) continue;
    const baseIso = isoDate(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
    );
    if (baseDateFrom && baseIso < baseDateFrom) continue;
    for (const [template, labelPrefix] of [
      [KIKAI_DOWN_TEMPLATE, '下り便'],
      [KIKAI_UP_TEMPLATE, '上り便'],
    ]) {
      template.forEach((stop, index) => {
        const stopDate = addDays(date, stop.dayOffset);
        const iso = isoDate(
          stopDate.getUTCFullYear(),
          stopDate.getUTCMonth() + 1,
          stopDate.getUTCDate(),
        );
        const island = KIKAI_PORT_ISLAND[stop.port];
        const islands = island ? [island] : KIKAI_ROUTE_ISLANDS;
        const prevPort = index > 0 ? template[index - 1].port : null;
        const nextPort =
          index < template.length - 1 ? template[index + 1].port : null;
        const common = {
          operatorName: '奄美海運',
          vessel,
          routeName: '鹿児島〜喜界〜名瀬〜古仁屋〜平土野',
          islands,
          port: stop.port,
          date: iso,
          officialUrl: 'https://www.aline-ferry.com/amami/time/',
          mode: 'ferry',
          labelPrefix,
        };

        if (stop.arr) {
          departures.push(
            scheduledEvent({
              ...common,
              time: stop.arr,
              direction: 'arrival',
              departureLocation: prevPort,
              arrivalLocation: stop.port,
            }),
          );
        }
        if (stop.dep) {
          departures.push(
            scheduledEvent({
              ...common,
              time: stop.dep,
              direction: 'departure',
              departureLocation: stop.port,
              arrivalLocation: nextPort,
            }),
          );
        }
      });
    }
  }

  return operatorResult({
    id: 'amami_kaiun_freight_ferry',
    operatorName: '奄美海運（貨物取扱あり）',
    routeName: 'フェリーあまみ・きかい／鹿児島〜喜界〜奄美〜徳之島',
    mode: 'ferry',
    officialUrl: 'https://www.aline-ferry.com/amami/time/',
    departures,
  });
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.text();
}

async function fetchPdfItems(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  const document = await getDocument({
    data,
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
  }).promise;
  const items = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    for (const item of content.items) {
      if (!item.str.trim()) continue;
      items.push({
        text: item.str,
        x: item.transform[4],
        y: item.transform[5],
      });
    }
  }
  return items;
}

export function findPdfLink(html, linkText, baseUrl) {
  const $ = load(html);
  const link = $('a')
    .toArray()
    .map((element) => ({
      href: $(element).attr('href'),
      text: asciiDigits($(element).text()).replace(/\s+/g, ''),
    }))
    .find(
      (candidate) =>
        candidate.href?.toLowerCase().includes('.pdf') &&
        linkText.test(candidate.text),
    );
  if (!link) return null;
  return { url: new URL(link.href, baseUrl).href, text: link.text };
}

export function resolvePdfLink(html, linkText, baseUrl) {
  const link = findPdfLink(html, linkText, baseUrl);
  if (!link) throw new Error('公式ページから配船表PDFを特定できません');
  return link.url;
}

// リンク文言「2026年11月2日から…」の適用開始日をISO日付で返す。
export function parseEffectiveFrom(linkText) {
  const match = /(\d{4})年(\d{1,2})月(\d{1,2})日から/.exec(linkText);
  if (!match) return null;
  return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

// 週4便のPDFは適用開始日（リンク文言）より前の日には使えないため、
// その日以降の基準日だけを作る。
export async function scrapeAmamiKaiun(baseUrl, options = {}) {
  const html = await fetchText(baseUrl);
  const link = findPdfLink(html, /週4便/, baseUrl);
  if (!link) throw new Error('公式ページから配船表PDFを特定できません');
  const baseDateFrom = parseEffectiveFrom(link.text);
  if (!baseDateFrom) {
    throw new Error('奄美海運の週4便の適用開始日を確認できません');
  }
  return buildAmamiKaiunSchedule(await fetchPdfItems(link.url), {
    ...options,
    baseDateFrom,
  });
}

// 取得に失敗した会社は、前回公開した予定のうち今日以降の分だけを残す。
// 古い内容であることが分かるように注記し、前回分が無ければ予定は作らない。
export function carryOverFailedSources(
  settled,
  sources,
  previousOperators,
  { now = new Date() } = {},
) {
  const { year, month, day } = tokyoDateParts(now);
  const today = isoDate(year, month, day);
  const failures = [];
  const operators = settled.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    const source = sources[index];
    failures.push(`${source.id}: ${result.reason?.message ?? result.reason}`);
    const previous = previousOperators.find((entry) => entry.id === source.id);
    if (!previous) {
      return {
        ...source,
        status: 'unknown',
        note: '予定を取得できませんでした。公式サイトでご確認ください。',
        departures: [],
      };
    }
    return {
      ...previous,
      note: '最新の予定を取得できないため、前回取得した内容です。',
      departures: previous.departures
        .filter((entry) => entry.date >= today)
        .map((entry) => ({
          ...entry,
          note: '前回取得した内容に基づく予定です。最新の情報は公式サイトでご確認ください。',
        })),
    };
  });
  return { operators, failures };
}

const KYODO_URL = 'https://www.kyoudougumikaiun.co.jp/';
const KANIYAKU_URL = 'https://www.kaniyaku.co.jp/passage/';
const AMAMI_KAIUN_URL = 'https://www.aline-ferry.com/amami/time/';

// scrapeAdditionalSupplyServicesのtasksと同じ順に並べる。
const SUPPLY_SOURCES = [
  {
    id: 'kyodo_cargo',
    operatorName: '共同組海運',
    routeName: '貨物船／鹿児島〜奄美',
    mode: 'cargo',
    officialUrl: KYODO_URL,
  },
  {
    id: 'kaniyaku_cargo',
    operatorName: '鹿児島荷役海陸運輸',
    routeName: '貨物船／鹿児島谷山港〜奄美',
    mode: 'cargo',
    officialUrl: KANIYAKU_URL,
  },
  {
    id: 'amami_kaiun_freight_ferry',
    operatorName: '奄美海運（貨物取扱あり）',
    routeName: 'フェリーあまみ・きかい／鹿児島〜喜界〜奄美〜徳之島',
    mode: 'ferry',
    officialUrl: AMAMI_KAIUN_URL,
  },
];

export async function scrapeAdditionalSupplyServices(previousOperators = []) {
  const tasks = [
    (async () => {
      const html = await fetchText(KYODO_URL);
      const url = resolvePdfLink(html, /配船予定表/, KYODO_URL);
      return parseKyodoScheduleItems(await fetchPdfItems(url));
    })(),
    (async () => {
      const html = await fetchText(KANIYAKU_URL);
      return buildKaniyakuCargoSchedule(load(html).text());
    })(),
    scrapeAmamiKaiun(AMAMI_KAIUN_URL),
  ];

  const settled = await Promise.allSettled(tasks);
  return carryOverFailedSources(settled, SUPPLY_SOURCES, previousOperators);
}
