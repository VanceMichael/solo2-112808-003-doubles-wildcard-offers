// 外卡办公室的事实存储。
// 所有事实只追加、不改写；派生状态全部交给 engine 在读取时按指定时点重算。
import { readFile } from 'node:fs/promises';

const TABLES = [
  'draws',
  'players',
  'results',
  'replace_pool',
  'registrar',
  'appeals',
  'draw_versions',
  'offer_answers',
  'submitted_pairs',
  // 办公室运行期产生的事实
  'offers',
  'substitution_requests',
  'appeal_resolutions',
];

export class DomainError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
  }
}

export function createStore() {
  const facts = Object.fromEntries(TABLES.map((name) => [name, []]));
  const counters = new Map([
    ['offer', 100],
    ['request', 100],
    ['entry', 100],
    ['registrar', 100],
  ]);

  return {
    tables: TABLES,
    facts: () => facts,
    append(table, row) {
      if (!facts[table]) throw new DomainError(500, `未知事实表 ${table}`);
      facts[table].push({ ...row });
      return { ...row };
    },
    nextId(kind, prefix) {
      const next = (counters.get(kind) ?? 100) + 1;
      counters.set(kind, next);
      return `${prefix}${next}`;
    },
  };
}

// 从演练资料引导：样本只记录了答复与提交，邀请本身由办公室按答复痕迹重建。
export async function bootstrapFromSamples(store, sampleDir = new URL('../samples/', import.meta.url)) {
  const load = async (name) =>
    JSON.parse(await readFile(new URL(`${name}.json`, sampleDir), 'utf8'));

  for (const name of [
    'draws',
    'players',
    'results',
    'replace_pool',
    'registrar',
    'appeals',
    'draw_versions',
    'offer_answers',
    'submitted_pairs',
  ]) {
    for (const row of await load(name)) {
      store.append(name, row);
    }
  }

  const facts = store.facts();
  const groups = new Map();
  for (const answer of facts.offer_answers) {
    if (!groups.has(answer.offer_ref)) groups.set(answer.offer_ref, []);
    groups.get(answer.offer_ref).push(answer);
  }

  for (const [offerRef, answers] of groups) {
    const ordered = [...answers].sort((a, b) => a.entered_at.localeCompare(b.entered_at));
    const first = ordered[0];
    const pair = [first.left, first.right];
    const resultRow = facts.results.find(
      (row) =>
        row.draw === first.draw &&
        ((row.left === pair[0] && row.right === pair[1]) ||
          (row.left === pair[1] && row.right === pair[0])),
    );

    const offer = {
      id: offerRef,
      draw: first.draw,
      left: pair[0],
      right: pair[1],
      issued_at: ordered[0].entered_at,
      basis: resultRow ? 'result' : 'substitution',
      source_result: resultRow?.id ?? null,
      request_id: null,
      bootstrap: true,
    };

    // 样本里的 K66 是原冠军组合一人失去资格后的补配邀请，重建对应的替补申请事实。
    if (!resultRow) {
      const source = facts.results.find(
        (row) => row.draw === first.draw && pair.includes(row.left) !== pair.includes(row.right),
      );
      const remaining = pair.find((person) => source && (source.left === person || source.right === person));
      const request = {
        id: `Q-BOOT-${offerRef}`,
        draw: first.draw,
        source_result: source?.id ?? null,
        original_offer_ref: null,
        remaining_person: remaining ?? null,
        new_partner: pair.find((person) => person !== remaining) ?? null,
        requested_at: ordered[0].entered_at,
        bootstrap: true,
      };
      store.append('substitution_requests', request);
      offer.source_result = request.source_result;
      offer.request_id = request.id;
    }
    store.append('offers', offer);
  }
}
