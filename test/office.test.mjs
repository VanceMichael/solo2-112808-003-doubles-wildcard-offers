import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startServer, T0, CUTOFF } from './helpers.mjs';

test('引导状态：样本事实重建出待核实冻结、暂停与并行候选', async () => {
  const server = await startServer();
  try {
    const { json: roster } = await server.get('/registrar/roster', T0);
    assert.deepEqual(roster.receivable, []);
    assert.equal(roster.frozen.length, 1);
    assert.equal(roster.frozen[0].offer_ref, 'K66');
    assert.equal(roster.frozen[0].entry_code, 'MAIN63');
    assert.equal(roster.integrity_violations.length, 0);

    const qs1 = (await server.get('/regions/QS1/board', T0)).json;
    assert.equal(qs1.suspended, true);
    assert.equal(qs1.appeal.id, 'A9');
    const k66 = qs1.slots[0].attempts.find((row) => row.offer_ref === 'K66');
    assert.equal(k66.state, 'pending_verification');
    assert.equal(k66.frozen, true);
    // 冠军组合里的 K2 已直通录取，组合永久跳过并写明原因。
    const rank1 = qs1.slots[0].attempts.find((row) => row.rank === 1);
    assert.equal(rank1.verdict.status, 'ineligible');
    assert.ok(rank1.verdict.blockers.some((b) => b.reason === 'direct_listed' && b.person === 'K2'));

    const qs2 = (await server.get('/regions/QS2/board', T0)).json;
    // QS1 暂停不影响另一赛事；QS2 第三顺位无人被约束，启动时即发出邀请。
    const offer = qs2.slots[0].attempts.find((row) => row.kind === 'offer');
    assert.deepEqual(offer.pair, ['K3', 'K8']);
    assert.equal(offer.state, 'awaiting');
    // 第二顺位 K6+K7 因 K6 被冻结中的 K66 排他约束，停在候选序列而非被拒绝。
    const rank2 = qs2.slots[0].attempts.find((row) => row.rank === 2);
    assert.equal(rank2.verdict.status, 'blocked');
    assert.equal(rank2.verdict.blockers[0].reason, 'exclusive_offer');

    const k6 = (await server.get('/players/K6/portal', T0)).json;
    assert.equal(k6.invitations[0].offer_ref, 'K66');
    assert.ok(k6.candidate_sequence.some((row) => row.draw === 'QS2'));
  } finally {
    await server.close();
  }
});

test('待核实期间冻结：注册处未确认前不回收、不递补同一张卡', async () => {
  const server = await startServer();
  try {
    const resolve = await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    assert.equal(resolve.status, 201);
    const qs1 = (await server.get('/regions/QS1/board', T0)).json;
    assert.equal(qs1.suspended, false);
    const k66 = qs1.slots[0].attempts.find((row) => row.offer_ref === 'K66');
    assert.equal(k66.state, 'pending_verification');
    // 冻结期间后续名次仍只是候选，没有新邀请占同一张卡。
    assert.ok(!qs1.slots[0].attempts.some((row) => row.kind === 'offer' && row.offer_ref !== 'K66'));

    // 注册处确认未编入 → 回收卡片。QS1 的递补者此时被 QS2 在途邀请排他约束，
    // 因此只能停在候选（blocked），不能在同一张卡上重复占位。
    const refused = await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'refused', declared_at: '2026-12-03T10:00:00Z',
    });
    assert.equal(refused.status, 201);
    const after = (await server.get('/regions/QS1/board', '2026-12-03T10:05:00Z')).json;
    const dead = after.slots[0].attempts.find((row) => row.offer_ref === 'K66');
    assert.equal(dead.state, 'recycled');
    assert.ok(!after.slots[0].attempts.some((row) => row.kind === 'offer' && row.offer_ref !== 'K66'));
    const nextCandidate = after.slots[0].attempts.find((row) => row.rank === 2);
    assert.equal(nextCandidate.verdict.status, 'blocked');
  } finally {
    await server.close();
  }
});

test('注册处确认已入册：按正赛退出处理，名额记录保留、不再外卡递补', async () => {
  const server = await startServer();
  try {
    await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    const listed = await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'listed', declared_at: '2026-12-03T10:00:00Z',
    });
    assert.equal(listed.status, 201);
    const qs1 = (await server.get('/regions/QS1/board', '2026-12-03T10:05:00Z')).json;
    const k66 = qs1.slots[0].attempts.find((row) => row.offer_ref === 'K66');
    assert.equal(k66.state, 'listed');
    assert.equal(k66.entry_code, 'MAIN63');
    // 卡已入册，后续名次不得再收到该卡的邀请。
    assert.ok(!qs1.slots[0].attempts.some((row) => row.kind === 'offer' && row.offer_ref !== 'K66'));

    const roster = (await server.get('/registrar/roster', '2026-12-03T10:05:00Z')).json;
    assert.equal(roster.listed[0].offer_ref, 'K66');
    assert.equal(roster.integrity_violations.length, 0);
  } finally {
    await server.close();
  }
});

test('入册后退出正赛：名额记录保留，不回收外卡、不二次递补', async () => {
  const server = await startServer();
  try {
    await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'listed', declared_at: '2026-12-03T10:00:00Z',
    });
    // 入册之后允许按正赛退出手续登记 withdrawn_main；其他改写仍被拒绝。
    const bad = await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'refused', declared_at: '2026-12-05T09:00:00Z',
    });
    assert.equal(bad.status, 409);
    const exit = await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'withdrawn_main', declared_at: '2026-12-05T09:00:00Z',
    });
    assert.equal(exit.status, 201);

    const qs1 = (await server.get('/regions/QS1/board', '2026-12-05T09:05:00Z')).json;
    const k66 = qs1.slots[0].attempts.find((row) => row.offer_ref === 'K66');
    assert.equal(k66.state, 'withdrawn_main');
    // 名额已使用并保留记录，该卡不再发新外卡。
    assert.ok(!qs1.slots[0].attempts.some((row) => row.kind === 'offer' && row.offer_ref !== 'K66'));

    const roster = (await server.get('/registrar/roster', '2026-12-05T09:05:00Z')).json;
    assert.equal(roster.withdrawn_from_main[0].offer_ref, 'K66');
    assert.equal(roster.receivable.length, 0);
    assert.equal(roster.integrity_violations.length, 0);
  } finally {
    await server.close();
  }
});

test('完整外卡生命周期：双方时限内接受形成占位并送交，注册处可接收', async () => {
  const server = await startServer();
  try {
    const before = (await server.get('/regions/QS2/board', T0)).json;
    const offer = before.slots[0].attempts.find((row) => row.kind === 'offer');
    assert.equal(offer.state, 'awaiting');
    const ref = offer.offer_ref;

    await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'accept', entered_at: '2026-12-03T11:00:00Z',
    });
    // 只接受一方时仍是排他邀请，注册处还不能接收。
    let roster = (await server.get('/registrar/roster', '2026-12-03T11:01:00Z')).json;
    assert.ok(!roster.receivable.some((row) => row.offer_ref === ref));

    await server.post('/answers', {
      offer_ref: ref, person: 'K8', answer: 'accept', entered_at: '2026-12-03T11:05:00Z',
    });
    roster = (await server.get('/registrar/roster', '2026-12-03T11:06:00Z')).json;
    const receivable = roster.receivable.find((row) => row.offer_ref === ref);
    assert.ok(receivable);
    assert.deepEqual([receivable.left, receivable.right], ['K3', 'K8']);

    const ack = await server.post('/acknowledgements', {
      entry_code: receivable.entry_code, state: 'listed', declared_at: '2026-12-04T08:00:00Z',
    });
    assert.equal(ack.status, 201);
    const finalRoster = (await server.get('/registrar/roster', '2026-12-04T08:05:00Z')).json;
    assert.equal(finalRoster.listed.some((row) => row.offer_ref === ref), true);
    assert.equal(finalRoster.receivable.length, 0);
  } finally {
    await server.close();
  }
});

test('一人接受另一人拒绝：接受只对原组合有效，卡片按成绩继续找下一名', async () => {
  const server = await startServer();
  try {
    const ref = (await server.get('/regions/QS2/board', T0)).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;

    await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'accept', entered_at: '2026-12-03T11:00:00Z',
    });
    await server.post('/answers', {
      offer_ref: ref, person: 'K8', answer: 'decline', entered_at: '2026-12-03T11:06:00Z',
    });

    const after = (await server.get('/regions/QS2/board', '2026-12-03T11:07:00Z')).json;
    const dead = after.slots[0].attempts.find((row) => row.offer_ref === ref);
    assert.equal(dead.state, 'lapsed');
    // K6 仍被 QS1 的冻结卡约束，下一名 K6+K7 停在候选而不是被跳过或被拒绝。
    const rank2 = after.slots[0].attempts.find((row) => row.rank === 2);
    assert.equal(rank2.verdict.status, 'blocked');
    assert.equal(rank2.verdict.blockers[0].reason, 'exclusive_offer');
  } finally {
    await server.close();
  }
});

test('排他邀请解除后续发：并行候选保留在序列，约束消失才轮到自己', async () => {
  const server = await startServer();
  try {
    // 先让 QS2 在途的 K3+K8 失效，腾出 K3；QS1 的 K66 仍冻结，K6+K7 继续等待。
    const ref = (await server.get('/regions/QS2/board', T0)).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;
    await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'decline', entered_at: '2026-12-03T12:00:00Z',
    });

    await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    let qs2 = (await server.get('/regions/QS2/board', '2026-12-03T12:05:00Z')).json;
    // K6 仍被冻结的 K66 占着，K6+K7 不能发；K3+K8 已失效，R6 同样在等。
    const rank2 = qs2.slots[0].attempts.find((row) => row.rank === 2);
    assert.equal(rank2.verdict.status, 'blocked');

    // 注册处回收 K66 → K6 恢复自由，下一张邀请落到 K6+K7。
    await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'refused', declared_at: '2026-12-03T12:10:00Z',
    });
    qs2 = (await server.get('/regions/QS2/board', '2026-12-03T12:15:00Z')).json;
    const next = qs2.slots[0].attempts.find(
      (row) => row.kind === 'offer' && row.pair.join() === 'K6,K7',
    );
    assert.ok(next);
    assert.equal(next.state, 'awaiting');
  } finally {
    await server.close();
  }
});

test('替补：规章允许且新搭档在替补池、具备组别资格时才能补配', async () => {
  const server = await startServer();
  try {
    await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    // QS2 不允许替补。
    const forbidden = await server.post('/substitution-requests', {
      draw: 'QS2', source_result: 'R4', remaining_person: 'K5',
      new_partner: 'K6', requested_at: '2026-12-03T10:00:00Z',
    });
    assert.equal(forbidden.status, 422);

    // QS1 允许，但 K3 不在替补池（池内为 K5、K6）。
    const outside = await server.post('/substitution-requests', {
      draw: 'QS1', source_result: 'R1', remaining_person: 'K1',
      new_partner: 'K3', requested_at: '2026-12-03T10:00:00Z',
    });
    assert.equal(outside.status, 422);

    // 合规申请：K1 保留，池内 K5 补配。
    const ok = await server.post('/substitution-requests', {
      draw: 'QS1', source_result: 'R1', remaining_person: 'K1',
      new_partner: 'K5', requested_at: '2026-12-03T10:01:00Z',
    });
    assert.equal(ok.status, 201);

    // K66 仍冻结同一张卡，新补配只能排队，不能提前发出。
    let qs1 = (await server.get('/regions/QS1/board', '2026-12-03T10:02:00Z')).json;
    const pending = qs1.slots[0].attempts.find((row) => row.kind === 'substitution_request');
    assert.ok(pending);
    assert.ok(['blocked', 'ready'].includes(pending.verdict.status));
    assert.ok(!qs1.slots[0].attempts.some(
      (row) => row.kind === 'offer' && row.basis === 'substitution' && row.offer_ref !== 'K66',
    ));

    // 回收 K66 后，补配邀请按申请顺序发出（K5 不受其他在途邀请约束）。
    await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'refused', declared_at: '2026-12-03T10:05:00Z',
    });
    qs1 = (await server.get('/regions/QS1/board', '2026-12-03T10:06:00Z')).json;
    const subOffer = qs1.slots[0].attempts.find(
      (row) => row.kind === 'offer' && row.basis === 'substitution' && row.offer_ref !== 'K66',
    );
    assert.deepEqual(subOffer.pair, ['K1', 'K5']);
  } finally {
    await server.close();
  }
});

test('异议暂停期间不向下一名发有效外卡，解除且约束消失后继续通知', async () => {
  const server = await startServer();
  try {
    // 让 QS2 的在途邀请失效，制造 QS1 本可递补却被暂停压住的局面。
    const ref = (await server.get('/regions/QS2/board', T0)).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;
    await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'decline', entered_at: '2026-12-03T12:00:00Z',
    });

    let suspended = (await server.get('/regions/QS1/board', '2026-12-03T12:05:00Z')).json;
    assert.equal(suspended.suspended, true);
    assert.ok(!suspended.slots[0].attempts.some((row) => row.kind === 'offer' && row.offer_ref !== 'K66'));

    const resolve = await server.post('/appeal-resolutions', {
      appeal: 'A9', resolved_at: '2026-12-03T13:00:00Z',
    });
    assert.equal(resolve.status, 201);
    const resumed = (await server.get('/regions/QS1/board', '2026-12-03T13:05:00Z')).json;
    assert.equal(resumed.suspended, false);
    // K66 仍冻结占卡，新邀请仍不能发；等注册处回收后才续发（由回收用例覆盖）。
    assert.equal(resumed.slots[0].attempts.find((row) => row.offer_ref === 'K66').state, 'pending_verification');
  } finally {
    await server.close();
  }
});

test('资格文件更正只影响对应组别与引用旧成绩的邀请', async () => {
  const server = await startServer();
  try {
    const correction = await server.post('/results', {
      draw: 'QS2', revision: 2, official_at: '2026-12-04T09:00:00Z', registration_seq: 460,
      rankings: [
        { rank: 1, left: 'K4', right: 'K5' },
        { rank: 2, left: 'K6', right: 'K7' },
        { rank: 3, left: 'K3', right: 'K8' },
      ],
    });
    assert.equal(correction.status, 201);

    const duplicate = await server.post('/results', {
      draw: 'QS2', revision: 2, official_at: '2026-12-04T09:00:00Z', registration_seq: 461,
      rankings: [{ rank: 1, left: 'K4', right: 'K5' }],
    });
    assert.equal(duplicate.status, 409);

    // 新版本在其生效时刻之后才成为有效版本。
    const before = (await server.get('/regions/QS2/board', '2026-12-04T08:59:00Z')).json;
    assert.equal(before.active_revision, 1);
    // 生效后由办公室定时推进，按新版本成绩发出邀请。
    await server.post('/office/advance', {}, '2026-12-04T10:00:00Z');
    const qs2 = (await server.get('/regions/QS2/board', '2026-12-04T10:00:00Z')).json;
    assert.equal(qs2.active_revision, 2);
    // 旧版本邀请归入历史；新版本首名 K4+K5 无人受约束，已成为在途邀请。
    assert.ok(qs2.historical_offers.some((row) => row.pair.join() === 'K3,K8'));
    const top = qs2.slots[0].attempts.find((row) => row.kind === 'offer');
    assert.deepEqual(top.pair, ['K4', 'K5']);
    assert.equal(top.state, 'awaiting');

    // QS1 完全不受另一赛事更正影响。
    const qs1 = (await server.get('/regions/QS1/board', '2026-12-04T10:00:00Z')).json;
    assert.equal(qs1.active_revision, 1);
    assert.equal(qs1.suspended, true);
  } finally {
    await server.close();
  }
});

test('通知顺序：生效更早的资格文件优先，同时生效按登记顺序裁定', async () => {
  const server = await startServer();
  try {
    // 场景一：不同生效时刻。两组球员互不重叠，只比较资格文件的生效先后。
    for (const id of ['QSA', 'QSB']) {
      await server.post('/draws', {
        id, category: 'open', card_count: 1, alternate_depth: 0,
        replacement: false, roster_cutoff: CUTOFF,
      });
    }
    for (const [id, name] of [['P1', '公甲'], ['P2', '公乙'], ['P3', '公丙'], ['P4', '公丁']]) {
      await server.post('/players', { id, name, category: 'open' });
    }
    // QSB 文件生效更早（07:00 < 08:00），即便登记号更大也应先通知。
    // 两份文件都先登记、再用一次推进，保证它们在同一轮全局排序里比较。
    await server.post('/results', {
      draw: 'QSB', revision: 1, official_at: '2026-12-02T07:00:00Z', registration_seq: 502,
      rankings: [{ rank: 1, left: 'P3', right: 'P4' }],
    });
    await server.post('/results', {
      draw: 'QSA', revision: 1, official_at: '2026-12-02T08:00:00Z', registration_seq: 501,
      rankings: [{ rank: 1, left: 'P1', right: 'P2' }],
    });
    // 上述提交的生效时刻早于当前墙钟，已各自触发推进；这里用全新赛事做一次干净的同轮比较。
    for (const id of ['QSE', 'QSF']) {
      await server.post('/draws', {
        id, category: 'open', card_count: 1, alternate_depth: 0,
        replacement: false, roster_cutoff: CUTOFF,
      });
    }
    for (const [id, name] of [['P9', '公壬'], ['P10', '公癸'], ['P11', '公子'], ['P12', '公丑']]) {
      await server.post('/players', { id, name, category: 'open' });
    }
    // 用尚未生效的文件登记，再统一推进到生效之后，确保同轮排序。
    await server.post('/results', {
      draw: 'QSF', revision: 1, official_at: '2026-12-04T07:00:00Z', registration_seq: 702,
      rankings: [{ rank: 1, left: 'P11', right: 'P12' }],
    });
    await server.post('/results', {
      draw: 'QSE', revision: 1, official_at: '2026-12-04T08:00:00Z', registration_seq: 701,
      rankings: [{ rank: 1, left: 'P9', right: 'P10' }],
    });
    server.setNow('2026-12-04T09:00:00Z');
    await server.post('/office/advance', {}, '2026-12-04T09:00:00Z');
    const orderedByOfficial = (await server.get('/offers', '2026-12-04T09:00:00Z')).json.offers
      .filter((row) => ['QSE', 'QSF'].includes(row.draw));
    assert.deepEqual(orderedByOfficial.map((row) => row.draw), ['QSF', 'QSE']);
    server.setNow(T0);

    // 场景二：同一时刻生效，按 registration_seq 裁定，登记号小的先通知。
    for (const id of ['QSC', 'QSD']) {
      await server.post('/draws', {
        id, category: 'open', card_count: 1, alternate_depth: 0,
        replacement: false, roster_cutoff: CUTOFF,
      });
    }
    for (const [id, name] of [['P5', '公戊'], ['P6', '公己'], ['P7', '公庚'], ['P8', '公辛']]) {
      await server.post('/players', { id, name, category: 'open' });
    }
    await server.post('/results', {
      draw: 'QSD', revision: 1, official_at: '2026-12-05T08:30:00Z', registration_seq: 610,
      rankings: [{ rank: 1, left: 'P7', right: 'P8' }],
    });
    await server.post('/results', {
      draw: 'QSC', revision: 1, official_at: '2026-12-05T08:30:00Z', registration_seq: 600,
      rankings: [{ rank: 1, left: 'P5', right: 'P6' }],
    });
    server.setNow('2026-12-05T09:00:00Z');
    await server.post('/office/advance', {}, '2026-12-05T09:00:00Z');
    const offersAfterTie = (await server.get('/offers', '2026-12-05T09:00:00Z')).json.offers
      .filter((row) => ['QSC', 'QSD'].includes(row.draw));
    assert.deepEqual(offersAfterTie.map((row) => row.draw), ['QSC', 'QSD']);
  } finally {
    await server.close();
  }
});

test('时限：截止后不再发新邀请，逾期答复被拒绝', async () => {
  const server = await startServer();
  try {
    server.setNow('2026-12-06T12:00:01Z');
    const advanced = await server.post('/office/advance', {});
    assert.equal(advanced.status, 200);
    assert.deepEqual(advanced.json.issued, []);

    // 回到截止前，制造一张新的待答邀请（回收 K66 后由成绩链续发）。
    server.setNow(T0);
    await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'refused', declared_at: '2026-12-03T10:00:00Z',
    });
    // QS1 候选被 QS2 在途邀请约束；先结束 QS2 在途邀请，让 QS1 能续发出干净的一张。
    const qs2ref = (await server.get('/regions/QS2/board', '2026-12-03T10:20:00Z')).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;
    await server.post('/answers', {
      offer_ref: qs2ref, person: 'K3', answer: 'decline', entered_at: '2026-12-03T10:25:00Z',
    });
    const qs1 = (await server.get('/regions/QS1/board', '2026-12-03T10:26:00Z')).json;
    const fresh = qs1.slots[0].attempts.find(
      (row) => row.kind === 'offer' && row.offer_ref !== 'K66' && row.state === 'awaiting',
    );
    assert.ok(fresh);
    const ref = fresh.offer_ref;

    const late = await server.post('/answers', {
      offer_ref: ref, person: fresh.pair[0], answer: 'accept', entered_at: '2026-12-06T12:00:01Z',
    });
    assert.equal(late.status, 422);

    const onTime = await server.post('/answers', {
      offer_ref: ref, person: fresh.pair[0], answer: 'accept', entered_at: CUTOFF,
    });
    assert.equal(onTime.status, 201);

    // 截止后无人完成双方接受，邀请按超时失效。
    server.setNow('2026-12-06T12:00:01Z');
    const after = (await server.get('/regions/QS1/board', '2026-12-06T12:00:01Z')).json;
    assert.equal(after.slots[0].attempts.find((row) => row.offer_ref === ref).state, 'lapsed');
  } finally {
    await server.close();
  }
});

test('直通约束持续更新：新出现的直通录取锁住候选，wildcard 渠道不构成约束', async () => {
  const server = await startServer();
  try {
    const qs2ref = (await server.get('/regions/QS2/board', T0)).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;
    await server.post('/answers', {
      offer_ref: qs2ref, person: 'K3', answer: 'decline', entered_at: '2026-12-03T12:00:00Z',
    });
    await server.post('/appeal-resolutions', { appeal: 'A9', resolved_at: T0 });
    await server.post('/acknowledgements', {
      entry_code: 'MAIN63', state: 'refused', declared_at: '2026-12-03T12:10:00Z',
    });
    const before = (await server.get('/regions/QS2/board', '2026-12-03T12:15:00Z')).json;
    assert.ok(before.slots[0].attempts.some((row) => row.kind === 'offer' && row.pair.join() === 'K6,K7'));

    // 注册处补录 K7 的直通录取 → K6+K7 永久跳过。
    server.store.append('registrar', {
      id: 'G9', entry_code: 'MAIN99', player: 'K7', channel: 'direct',
      state: 'listed', declared_at: '2026-12-03T14:00:00Z',
    });
    const after = (await server.get('/regions/QS2/board', '2026-12-03T14:05:00Z')).json;
    // K6+K7 的在途邀请因 K7 直通录取而失去资格，组合终止、卡片继续向下。
    const dead = after.slots[0].attempts.find(
      (row) => row.kind === 'offer' && row.pair.join() === 'K6,K7',
    );
    assert.equal(dead.state, 'lapsed');

    // wildcard 渠道的 received 只是申请收件，不锁住任何人。
    server.store.append('registrar', {
      id: 'G10', entry_code: 'MAIN100', player: 'K3', channel: 'wildcard',
      state: 'received', declared_at: '2026-12-03T14:05:00Z',
    });
    const portal = (await server.get('/players/K3/portal', '2026-12-03T14:06:00Z')).json;
    assert.equal(portal.direct_listed, false);
  } finally {
    await server.close();
  }
});

test('输入校验：未知引用、非组合成员答复、重复确认都被拒绝', async () => {
  const server = await startServer();
  try {
    // 路径存在但方法不对 → 405；未知路径 → 404。
    const wrongMethod = await fetch(`${server.base}/offers`, { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
    const unknown = await fetch(`${server.base}/nope`);
    assert.equal(unknown.status, 404);

    assert.equal((await server.post('/answers', {
      offer_ref: 'NOPE', person: 'K1', answer: 'accept', entered_at: T0,
    })).status, 404);

    const ref = (await server.get('/regions/QS2/board', T0)).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;
    assert.equal((await server.post('/answers', {
      offer_ref: ref, person: 'K1', answer: 'accept', entered_at: T0,
    })).status, 422);
    assert.equal((await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'maybe', entered_at: T0,
    })).status, 400);

    await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'accept', entered_at: '2026-12-03T11:00:00Z',
    });
    await server.post('/answers', {
      offer_ref: ref, person: 'K8', answer: 'accept', entered_at: '2026-12-03T11:01:00Z',
    });
    const roster = (await server.get('/registrar/roster', '2026-12-03T11:02:00Z')).json;
    const code = roster.receivable[0].entry_code;
    await server.post('/acknowledgements', {
      entry_code: code, state: 'listed', declared_at: '2026-12-04T08:00:00Z',
    });
    const again = await server.post('/acknowledgements', {
      entry_code: code, state: 'refused', declared_at: '2026-12-04T09:00:00Z',
    });
    assert.equal(again.status, 409);
  } finally {
    await server.close();
  }
});

test('名册完整性：任何视图中一名球员至多承诺一个同组组合', async () => {
  const server = await startServer();
  try {
    const roster = (await server.get('/registrar/roster', T0)).json;
    assert.equal(roster.integrity_violations.length, 0);

    const ref = (await server.get('/regions/QS2/board', T0)).json.slots[0].attempts
      .find((row) => row.kind === 'offer').offer_ref;
    await server.post('/answers', {
      offer_ref: ref, person: 'K3', answer: 'accept', entered_at: '2026-12-03T11:00:00Z',
    });
    await server.post('/answers', {
      offer_ref: ref, person: 'K8', answer: 'accept', entered_at: '2026-12-03T11:01:00Z',
    });
    const after = (await server.get('/registrar/roster', '2026-12-03T11:02:00Z')).json;
    assert.equal(after.integrity_violations.length, 0);
    const committed = new Set();
    for (const bucket of ['receivable', 'frozen', 'listed', 'outstanding']) {
      for (const row of after[bucket]) committed.add(row.left).add(row.right);
    }
    // K6 只出现在冻结的 K66，没有被任何第二张卡重复承诺。
    assert.ok(committed.has('K6'));
  } finally {
    await server.close();
  }
});
