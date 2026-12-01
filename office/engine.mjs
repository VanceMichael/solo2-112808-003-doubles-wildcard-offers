// 外卡办公室领域引擎：纯函数。给定事实快照与查询时点，重算全部派生状态。
//
// 关键不变量：
// 1. 同一组别的同一张卡，任何时刻最多被一个有效组合占用；
// 2. 一名球员在同组只能持有一个排他邀请（待答/已占位/待核实都算占用）；
// 3. 已通过直通渠道有效录取的球员，不能再凭外卡占用第二个正赛名额；
// 4. 成绩异议暂停期间，该组不向下一名发出新的有效外卡；
// 5. 注册处未确认收件之前，撤回只显示待核实，卡片冻结、不可同时递补。

export function indexBy(list, key) {
  const map = new Map();
  for (const row of list) map.set(row[key], row);
  return map;
}

function groupBy(list, key) {
  const map = new Map();
  for (const row of list) {
    const value = row[key];
    if (!map.has(value)) map.set(value, []);
    map.get(value).push(row);
  }
  return map;
}

// 当前有效资格文件：同一赛事取登记版本号最大且已在主管处生效的一份。
function activeRevision(facts, drawId, now) {
  const versions = facts.draw_versions
    .filter((row) => row.draw === drawId && row.official_at <= now)
    .sort((a, b) => b.revision - a.revision);
  return versions[0] ?? null;
}

// 直通渠道、且已有效录取（state=listed）的球员才构成正赛占用。
// wildcard 渠道的 received 只代表申请被收到，不构成约束。
export function isDirectListed(facts, playerId, now) {
  return facts.registrar.some(
    (row) => row.player === playerId && row.channel === 'direct' && row.state === 'listed' && row.declared_at <= now,
  );
}

function isOpenAppeal(facts, drawId, revision, now) {
  const unresolved = new Set(
    facts.appeal_resolutions.filter((row) => row.resolved_at <= now).map((row) => row.appeal),
  );
  return facts.appeals.some(
    (row) =>
      row.draw === drawId &&
      row.result_revision === revision &&
      row.received_at <= now &&
      !unresolved.has(row.id),
  );
}

function playerCategory(facts, playerId) {
  return facts.players.find((row) => row.id === playerId)?.category ?? null;
}

function answerAt(facts, offer, person, now) {
  const rows = facts.offer_answers
    .filter(
      (row) =>
        row.offer_ref === offer.id &&
        row.person === person &&
        row.entered_at <= now &&
        row.entered_at <= facts.draws.find((draw) => draw.id === offer.draw).roster_cutoff,
    )
    .sort((a, b) => b.entered_at.localeCompare(a.entered_at));
  return rows[0] ?? null;
}

function submissionFor(facts, offer) {
  return facts.submitted_pairs.find(
    (row) => row.offer_ref === offer.id && row.left === offer.left && row.right === offer.right,
  ) ?? null;
}

// 单张邀请在 now 时点的状态机。
export function offerState(facts, offer, now) {
  const draw = facts.draws.find((row) => row.id === offer.draw);
  const cutoff = draw.roster_cutoff;
  const [a, b] = [answerAt(facts, offer, offer.left, now), answerAt(facts, offer, offer.right, now)];
  const latest = [a, b].filter(Boolean).sort((x, y) => y.entered_at.localeCompare(x.entered_at))[0] ?? null;
  const answers = [a, b];

  if (offer.issued_at > now) return { state: 'scheduled', binding: false, dead: false, answers };

  const submission = submissionFor(facts, offer);
  // 当事人在邀请发出后丧失资格（新被直通录取、或不再符合组别）：
  // 尚未送交注册处的邀请立即终止，卡片按成绩继续递补；已送交的另由注册处手续处理。
  if (!submission) {
    const disqualified = [offer.left, offer.right].filter(
      (person) =>
        isDirectListed(facts, person, now) || playerCategory(facts, person) !== draw.category,
    );
    if (disqualified.length) {
      return {
        state: 'lapsed',
        binding: false,
        dead: true,
        answers,
        reason: 'disqualified',
        disqualified,
      };
    }
  }
  if (submission) {
    // 送交事实本身证明双方曾分别接受、外卡占位已经形成。
    // 同一送交号可能先有 received 收件记录，结论只认注册处补录的终态。
    const ack = facts.registrar
      .filter((row) => row.entry_code === submission.entry_code && row.state !== 'received')
      .sort((x, y) => x.declared_at.localeCompare(y.declared_at))
      .at(-1) ?? null;
    if (ack?.state === 'listed') return { state: 'listed', binding: true, dead: true, submission, ack, answers };
    if (ack?.state === 'refused') return { state: 'recycled', binding: false, dead: true, submission, ack, answers };
    if (ack?.state === 'withdrawn_main') {
      return { state: 'withdrawn_main', binding: true, dead: true, submission, ack, answers };
    }
    // 注册处确认收件之前，任何撤回/反悔只显示待对方核实：卡片冻结，不得同时递补。
    if (latest && ['withdraw', 'decline'].includes(latest.answer)) {
      return { state: 'pending_verification', binding: true, dead: false, frozen: true, submission, answers };
    }
    return { state: 'submitted', binding: true, dead: false, submission, answers };
  }

  // 双方在时限内分别接受 → 形成外卡占位，等待送交注册处。
  if (a?.answer === 'accept' && b?.answer === 'accept' && now <= cutoff) {
    return { state: 'accepted_holding', binding: true, dead: false, answers };
  }

  // 已有一人接受、另一人退出或拒绝：接受只对原组合有效，邀请结束、按成绩递补。
  if (latest?.answer === 'withdraw' || a?.answer === 'decline' || b?.answer === 'decline') {
    return { state: 'lapsed', binding: false, dead: true, answers, reason: latest?.answer === 'withdraw' ? 'withdraw' : 'decline' };
  }

  if (now > cutoff) {
    return { state: 'lapsed', binding: false, dead: true, answers, reason: 'timeout' };
  }
  return { state: 'awaiting', binding: true, dead: false, answers };
}

function buildChains(facts, now) {
  const chains = new Map();
  const drawById = indexBy(facts.draws, 'id');

  for (const draw of facts.draws) {
    const revision = activeRevision(facts, draw.id, now);
    const chain = {
      draw: draw.id,
      category: draw.category,
      revision: revision?.revision ?? null,
      suspended: revision ? isOpenAppeal(facts, draw.id, revision.revision, now) : false,
      slots: [],
      historical: [],
    };
    for (let index = 0; index < draw.card_count; index += 1) {
      chain.slots.push({ draw: draw.id, index, attempts: [] });
    }
    chains.set(draw.id, chain);
  }

  const offersByDraw = groupBy(facts.offers, 'draw');
  const requestsByDraw = groupBy(facts.substitution_requests, 'draw');

  for (const [drawId, offers] of offersByDraw) {
    const draw = drawById.get(drawId);
    const revision = activeRevision(facts, drawId, now);
    for (const offer of offers) {
      const state = offerState(facts, offer, now);
      const record = { offer, state };
      if (revision && offer.source_result) {
        const source = facts.results.find((row) => row.id === offer.source_result);
        if (source && source.revision === revision.revision) {
          const slotIndex = Math.min(source.rank - 1, draw.card_count - 1);
          chains.get(drawId).slots[slotIndex].attempts.push(record);
          continue;
        }
      }
      chains.get(drawId).historical.push(record);
    }
  }

  // 在当前有效版本的成绩链上铺设候选名次与替补申请。
  for (const chain of chains.values()) {
    if (!chain.revision) continue;
    const draw = drawById.get(chain.draw);
    const ranked = facts.results
      .filter((row) => row.draw === chain.draw && row.revision === chain.revision)
      .sort((a, b) => a.rank - b.rank);
    const maxRank = draw.card_count + draw.alternate_depth;

    for (const slot of chain.slots) {
      for (const result of ranked) {
        if (result.rank > maxRank) continue;
        const known = slot.attempts.some(
          (record) => record.offer?.basis === 'result' && record.offer?.source_result === result.id,
        );
        if (!known) slot.attempts.push({ result, state: null });
      }

      const requests = (requestsByDraw.get(chain.draw) ?? [])
        .filter((row) => row.requested_at <= now)
        .sort((a, b) => a.requested_at.localeCompare(b.requested_at));
      for (const request of requests) {
        const known = slot.attempts.some(
          (record) => record.offer?.request_id === request.id,
        );
        if (known) continue;
        // 替补附着在来源成绩所在的卡上。
        const source = facts.results.find((row) => row.id === request.source_result);
        if (!source || source.revision !== chain.revision) continue;
        if (Math.min(source.rank - 1, draw.card_count - 1) !== slot.index) continue;
        slot.attempts.push({ request, state: null });
      }

      // 保持卡内顺序：成绩按名次，替补申请按申请时间排在成绩之后。
      slot.attempts.sort((x, y) => {
        const rx = x.result?.rank ?? Number.MAX_SAFE_INTEGER;
        const ry = y.result?.rank ?? Number.MAX_SAFE_INTEGER;
        if (rx !== ry) return rx - ry;
        return (x.request?.requested_at ?? x.offer?.issued_at ?? '').localeCompare(
          y.request?.requested_at ?? y.offer?.issued_at ?? '',
        );
      });
    }
  }
  return chains;
}

function attemptPair(record) {
  if (record.offer) return [record.offer.left, record.offer.right];
  if (record.result) return [record.result.left, record.result.right];
  if (record.request) return [record.request.remaining_person, record.request.new_partner];
  return null;
}

function evaluateAttempt(facts, chains, drawId, record, now) {
  const draw = facts.draws.find((row) => row.id === drawId);
  const pair = attemptPair(record);
  if (!pair) return { status: 'blocked', blockers: [{ reason: 'illegal_attempt' }] };

  const blockers = [];
  for (const person of pair) {
    if (playerCategory(facts, person) !== draw.category) {
      blockers.push({ reason: 'category_ineligible', person });
    }
    if (isDirectListed(facts, person, now)) {
      blockers.push({ reason: 'direct_listed', person });
    }
  }

  if (record.request) {
    const { remaining_person, new_partner } = record.request;
    if (!draw.replacement) blockers.push({ reason: 'replacement_not_allowed' });
    const pool = facts.replace_pool.filter((row) => row.draw === drawId).map((row) => row.qualified);
    if (!pool.includes(new_partner)) blockers.push({ reason: 'outside_replace_pool', person: new_partner });
    if (playerCategory(facts, new_partner) !== draw.category) {
      blockers.push({ reason: 'category_ineligible', person: new_partner });
    }
    if (isDirectListed(facts, new_partner, now)) blockers.push({ reason: 'direct_listed', person: new_partner });
    if (!pair.includes(remaining_person)) blockers.push({ reason: 'request_mismatch' });
  }

  if (blockers.length) return { status: 'ineligible', blockers };

  // 排他邀请：同一组一人只能持一个有效邀请；别的赛区的合格机会留在候选序列，不视为拒绝。
  for (const [otherDrawId, chain] of chains) {
    if (chain.category !== draw.category) continue;
    for (const slot of chain.slots) {
      for (const other of slot.attempts) {
        if (!other.offer || other.offer.id === record.offer?.id) continue;
        if (!attemptPair(other)?.some((person) => pair.includes(person))) continue;
        if (other.state.binding && !other.state.dead) {
          blockers.push({
            reason: 'exclusive_offer',
            draw: otherDrawId,
            offer_ref: other.offer.id,
            pair: attemptPair(other),
          });
        }
      }
    }
  }
  if (blockers.length) return { status: 'blocked', blockers };
  return { status: 'ready' };
}

// 双方接受形成的占位必须立即送交注册处；任何已接受齐确认却没有送交记录的邀请都补齐。
function syncSubmissions(facts, store, now) {
  const chains = buildChains(facts, now);
  for (const chain of chains.values()) {
    for (const slot of chain.slots) {
      for (const record of slot.attempts) {
        if (!record.offer || record.state.state !== 'accepted_holding') continue;
        if (submissionFor(facts, record.offer)) continue;
        const entryCode = store.nextId('entry', 'MAIN');
        store.append('submitted_pairs', {
          id: store.nextId('entry', 'T-'),
          entry_code: entryCode,
          offer_ref: record.offer.id,
          left: record.offer.left,
          right: record.offer.right,
        });
      }
    }
  }
}

// 推进引擎：按全局顺序发出所有当前可发的邀请，双方齐确认的占位自动送交注册处。
// 同组两份候选同时可通知一位自由球员时，先处理主管处生效更早的资格文件；
// 同一时点生效的，以赛区登记顺序 registration_seq 裁定。
export function advance(facts, store, now) {
  const issued = [];
  for (let guard = 0; guard < 1000; guard += 1) {
    syncSubmissions(facts, store, now);
    const chains = buildChains(facts, now);
    const plan = [];

    for (const chain of chains.values()) {
      if (chain.suspended) continue;
      const draw = facts.draws.find((row) => row.id === chain.draw);
      if (draw.roster_cutoff <= now) continue;
      const version = facts.draw_versions.find(
        (row) => row.draw === chain.draw && row.revision === chain.revision,
      );

      for (const slot of chain.slots) {
        // 该卡已有活着的邀请（待答/占位/冻结）就不再发新邀请。
        const live = slot.attempts.find((record) => record.offer && record.state.binding && !record.state.dead);
        if (live) continue;

        for (const record of slot.attempts) {
          if (record.offer) continue;
          const verdict = evaluateAttempt(facts, chains, chain.draw, record, now);
          // ineligible：永久跳过该组合；blocked：本人被别处约束，组合留在候选序列，
          // 但不阻挡后续名次中无人受约束的组合。
          if (verdict.status !== 'ready') continue;
          plan.push({ chain, version, slot, record, verdict });
          break;
        }
      }
    }

    if (!plan.length) break;
    plan.sort((x, y) => {
      if (x.version.official_at !== y.version.official_at) {
        return x.version.official_at.localeCompare(y.version.official_at);
      }
      return x.version.registration_seq - y.version.registration_seq;
    });

    const pick = plan[0];
    const pair = attemptPair(pick.record);
    const offer = store.append('offers', {
      id: store.nextId('offer', 'O-'),
      draw: pick.chain.draw,
      left: pair[0],
      right: pair[1],
      issued_at: now,
      basis: pick.record.result ? 'result' : 'substitution',
      source_result: pick.record.result?.id ?? pick.record.request?.source_result ?? null,
      request_id: pick.record.request?.id ?? null,
      bootstrap: false,
    });
    issued.push(offer);
  }
  // 收尾：答复在最后一轮才齐确认的占位同样要送交。
  syncSubmissions(facts, store, now);
  return issued;
}

export function buildState(facts, now) {
  const chains = buildChains(facts, now);

  // 给每个未发邀请的候选附上评估结论，供视图说明“为什么停住、何时能继续”。
  for (const chain of chains.values()) {
    for (const slot of chain.slots) {
      for (const record of slot.attempts) {
        if (!record.offer) {
          record.verdict = evaluateAttempt(facts, chains, chain.draw, record, now);
        }
      }
    }
  }
  return { now, chains };
}

// 注册处视图：当前真正可以接收（双方已确认、已送交且未被注册处否决）的组合。
export function registrarView(facts, now) {
  const state = buildState(facts, now);
  const receivable = [];
  const outstanding = [];
  const frozen = [];
  const listed = [];
  const recycled = [];
  const withdrawnFromMain = [];

  for (const chain of state.chains.values()) {
    for (const slot of chain.slots) {
      for (const record of slot.attempts) {
        if (!record.offer) continue;
        const { state: status, submission, ack } = record.state;
        const base = {
          draw: chain.draw,
          slot: slot.index + 1,
          offer_ref: record.offer.id,
          left: record.offer.left,
          right: record.offer.right,
          entry_code: submission?.entry_code ?? null,
          basis: record.offer.basis,
        };
        if (status === 'submitted') receivable.push(base);
        if (status === 'accepted_holding') outstanding.push({ ...base, reason: 'awaiting_submission' });
        if (status === 'pending_verification') frozen.push({ ...base, reason: 'withdraw_awaiting_verification' });
        if (status === 'listed') listed.push({ ...base, registrar: ack?.id ?? null });
        // 注册处确认未编入：卡已回收，名额可继续按成绩递补。
        if (status === 'recycled') recycled.push({ ...base, registrar: ack?.id ?? null });
        // 入册后又退出正赛：名额记录保留，不再以外卡回收。
        if (status === 'withdrawn_main') withdrawnFromMain.push({ ...base, registrar: ack?.id ?? null });
      }
    }
  }

  return {
    now,
    receivable,
    outstanding,
    frozen,
    listed,
    recycled,
    withdrawn_from_main: withdrawnFromMain,
    // 名册铁律：任何一位球员在全部视图中至多属于一个有效承诺。
    integrity_violations: findIntegrityViolations(state),
  };
}

export function findIntegrityViolations(state) {
  const seen = new Map();
  const violations = [];
  for (const chain of state.chains.values()) {
    for (const slot of chain.slots) {
      for (const record of slot.attempts) {
        if (!record.offer || !record.state.binding || record.state.dead) continue;
        for (const person of [record.offer.left, record.offer.right]) {
          const marker = `${chain.category}:${person}`;
          if (seen.has(marker)) {
            violations.push({ person, category: chain.category, offers: [seen.get(marker), record.offer.id] });
          } else {
            seen.set(marker, record.offer.id);
          }
        }
      }
    }
  }
  return violations;
}

// 球员门户：自己的资格、该回复哪个组合、并行候选的去向。
export function playerView(facts, playerId, now) {
  const state = buildState(facts, now);
  const player = facts.players.find((row) => row.id === playerId);
  if (!player) return null;

  const invitations = [];
  const candidateSequence = [];
  for (const chain of state.chains.values()) {
    for (const slot of chain.slots) {
      for (const record of slot.attempts) {
        const pair = attemptPair(record);
        if (!pair || !pair.includes(playerId)) continue;
        if (record.offer) {
          const mine = answerAt(facts, record.offer, playerId, now);
          invitations.push({
            draw: chain.draw,
            offer_ref: record.offer.id,
            pair,
            issued_at: record.offer.issued_at,
            basis: record.offer.basis,
            state: record.state.state,
            my_answer: mine?.answer ?? null,
            partner_answer: answerAt(facts, record.offer, pair.find((p) => p !== playerId), now)?.answer ?? null,
            action_required: ['awaiting', 'accepted_holding'].includes(record.state.state) && mine?.answer !== 'accept',
          });
        } else {
          candidateSequence.push({
            draw: chain.draw,
            slot: slot.index + 1,
            pair,
            rank: record.result?.rank ?? null,
            waiting_reason: record.verdict?.blockers ?? [],
          });
        }
      }
    }
  }

  return {
    player: { id: player.id, name: player.name, category: player.category },
    direct_listed: isDirectListed(facts, playerId, now),
    invitations,
    candidate_sequence: candidateSequence,
  };
}

// 赛区看板：每张卡到了谁、为什么停住、何时可以继续通知。
export function regionBoard(facts, drawId, now) {
  const state = buildState(facts, now);
  const chain = state.chains.get(drawId);
  if (!chain) return null;
  const draw = facts.draws.find((row) => row.id === drawId);

  return {
    draw: {
      id: draw.id,
      category: draw.category,
      card_count: draw.card_count,
      alternate_depth: draw.alternate_depth,
      replacement_allowed: draw.replacement,
      roster_cutoff: draw.roster_cutoff,
    },
    active_revision: chain.revision,
    suspended: chain.suspended,
    appeal: chain.suspended
      ? facts.appeals.find((row) => row.draw === drawId && row.result_revision === chain.revision && row.received_at <= now)
      : null,
    slots: chain.slots.map((slot, index) => ({
      slot: index + 1,
      attempts: slot.attempts.map((record) => {
        if (record.offer) {
          return {
            kind: 'offer',
            offer_ref: record.offer.id,
            pair: [record.offer.left, record.offer.right],
            basis: record.offer.basis,
            issued_at: record.offer.issued_at,
            state: record.state.state,
            frozen: record.state.frozen ?? false,
            answers: record.state.answers.map((answer) =>
              answer ? { person: answer.person, answer: answer.answer, entered_at: answer.entered_at } : null,
            ),
            entry_code: record.state.submission?.entry_code ?? null,
          };
        }
        return {
          kind: record.result ? 'result_candidate' : 'substitution_request',
          pair: attemptPair(record),
          rank: record.result?.rank ?? null,
          request_id: record.request?.id ?? null,
          verdict: record.verdict,
        };
      }),
    })),
    historical_offers: chain.historical.map((record) => ({
      offer_ref: record.offer.id,
      pair: [record.offer.left, record.offer.right],
      state: record.state.state,
    })),
  };
}
