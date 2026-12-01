// 外卡办公室 HTTP 服务。写入全部走事实追加，写入后按同一时点推进邀请发放。
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { bootstrapFromSamples, createStore, DomainError } from './store.mjs';
import { advance, buildState, playerView, regionBoard, registrarView } from './engine.mjs';

export async function createOfficeServer({ now: clock, sampleDir } = {}) {
  const store = createStore();
  await bootstrapFromSamples(store, sampleDir);
  const currentTime = () => clock?.() ?? new Date().toISOString();
  // 启动引导后先按当前时点推进一次，让可通知的候选进入待答。
  advance(store.facts(), store, currentTime());

  function requireFields(body, fields) {
    for (const field of fields) {
      if (body[field] === undefined || body[field] === null) {
        throw new DomainError(400, `缺少字段 ${field}`);
      }
    }
  }

  // 推进时点不得早于本次写入事实的业务时间，否则新事实会被时点过滤排除。
  function pumpAt(now, ...eventTimes) {
    return eventTimes.filter(Boolean).reduce((acc, value) => (value > acc ? value : acc), now);
  }

  function requireDraw(drawId) {
    const draw = store.facts().draws.find((row) => row.id === drawId);
    if (!draw) throw new DomainError(404, `未知赛事 ${drawId}`);
    return draw;
  }

  function requirePlayer(playerId) {
    const player = store.facts().players.find((row) => row.id === playerId);
    if (!player) throw new DomainError(404, `未知球员 ${playerId}`);
    return player;
  }

  function requireOffer(offerRef) {
    const offer = store.facts().offers.find((row) => row.id === offerRef);
    if (!offer) throw new DomainError(404, `未知邀请 ${offerRef}`);
    return offer;
  }

  // 赛区送交晋级文件：同一赛事同一版本只能用一次，同组为完整名次。
  function submitResults(body, now) {
    requireFields(body, ['draw', 'revision', 'rankings']);
    const draw = requireDraw(body.draw);
    if (!Array.isArray(body.rankings) || body.rankings.length === 0) {
      throw new DomainError(400, 'rankings 必须是非空完整名次');
    }
    const duplicate = store.facts().results.some(
      (row) => row.draw === body.draw && row.revision === body.revision,
    );
    if (duplicate) throw new DomainError(409, `赛事 ${body.draw} 的版本 ${body.revision} 已登记过`);

    const ranks = new Set();
    const rows = body.rankings.map((entry, index) => {
      requireFields(entry, ['rank', 'left', 'right']);
      if (ranks.has(entry.rank)) throw new DomainError(400, '名次不得重复');
      ranks.add(entry.rank);
      requirePlayer(entry.left);
      requirePlayer(entry.right);
      return {
        id: entry.id ?? `R-${body.draw}-${body.revision}-${index + 1}`,
        draw: body.draw,
        revision: body.revision,
        rank: entry.rank,
        left: entry.left,
        right: entry.right,
      };
    });

    requireFields(body, ['official_at', 'registration_seq']);
    if (store.facts().draw_versions.some((row) => row.draw === body.draw && row.revision === body.revision)) {
      throw new DomainError(409, '该版本的生效文件已存在');
    }
    const version = store.append('draw_versions', {
      id: body.version_id ?? `P-${body.draw}-${body.revision}`,
      draw: body.draw,
      revision: body.revision,
      official_at: body.official_at,
      registration_seq: body.registration_seq,
    });
    for (const row of rows) store.append('results', row);
    // 推进只到当前墙钟：未来才生效的文件登记后保持等待，由定时推进按生效顺序处理。
    advance(store.facts(), store, now);
    return { status: 201, body: { accepted: rows.length, version } };
  }

  function registerDraw(body) {
    requireFields(body, ['id', 'category', 'card_count', 'alternate_depth', 'replacement', 'roster_cutoff']);
    if (store.facts().draws.some((row) => row.id === body.id)) throw new DomainError(409, '赛事编号已存在');
    const draw = store.append('draws', body);
    return { status: 201, body: draw };
  }

  function registerPlayer(body) {
    requireFields(body, ['id', 'name', 'category']);
    if (store.facts().players.some((row) => row.id === body.id)) throw new DomainError(409, '球员编号已存在');
    const player = store.append('players', body);
    return { status: 201, body: player };
  }

  function fileAppeal(body) {
    requireFields(body, ['draw', 'result_revision', 'received_at']);
    requireDraw(body.draw);
    const appeal = store.append('appeals', {
      id: body.id ?? store.nextId('appeal', 'A-'),
      draw: body.draw,
      result_revision: body.result_revision,
      received_at: body.received_at,
    });
    return { status: 201, body: appeal };
  }

  function resolveAppeal(body, now) {
    requireFields(body, ['appeal', 'resolved_at']);
    const appeal = store.facts().appeals.find((row) => row.id === body.appeal);
    if (!appeal) throw new DomainError(404, '未知异议');
    const resolution = store.append('appeal_resolutions', {
      id: body.id ?? store.nextId('resolution', 'AR-'),
      appeal: body.appeal,
      resolved_at: body.resolved_at,
      outcome: body.outcome ?? 'resolved',
    });
    advance(store.facts(), store, pumpAt(now, body.resolved_at));
    return { status: 201, body: resolution };
  }

  // 球员答复。接受/拒绝/退出都是追加事实，同一邀请同一人以最新答复为准。
  function answerOffer(body, now) {
    requireFields(body, ['offer_ref', 'person', 'answer', 'entered_at']);
    if (!['accept', 'decline', 'withdraw'].includes(body.answer)) {
      throw new DomainError(400, 'answer 只接受 accept、decline、withdraw');
    }
    const offer = requireOffer(body.offer_ref);
    requirePlayer(body.person);
    if (![offer.left, offer.right].includes(body.person)) {
      throw new DomainError(422, '该球员不属于这张邀请的组合');
    }
    const draw = requireDraw(offer.draw);
    if (body.entered_at > draw.roster_cutoff) {
      throw new DomainError(422, '答复超过邀请时限，不能形成有效答复');
    }

    const answer = store.append('offer_answers', {
      id: body.id ?? store.nextId('answer', 'AN-'),
      offer_ref: body.offer_ref,
      draw: offer.draw,
      left: offer.left,
      right: offer.right,
      person: body.person,
      answer: body.answer,
      entered_at: body.entered_at,
    });

    const effectiveNow = pumpAt(now, body.entered_at);
    advance(store.facts(), store, effectiveNow);
    // 重新读取该邀请的最新状态返回给球员。
    const state = buildState(store.facts(), effectiveNow);
    const chain = state.chains.get(offer.draw);
    let offerStatus = null;
    for (const slot of chain.slots) {
      const record = slot.attempts.find((entry) => entry.offer?.id === offer.id);
      if (record) offerStatus = record.state.state;
    }
    return { status: 201, body: { answer, offer_status: offerStatus } };
  }

  // 一人退出后另一人申请替补；规章允许且新搭档在替补池、具备组别资格时才排进卡链。
  function requestSubstitution(body, now) {
    requireFields(body, ['draw', 'source_result', 'remaining_person', 'new_partner', 'requested_at']);
    const draw = requireDraw(body.draw);
    requirePlayer(body.remaining_person);
    requirePlayer(body.new_partner);
    const source = store.facts().results.find((row) => row.id === body.source_result && row.draw === body.draw);
    if (!source) throw new DomainError(404, '来源成绩不存在');
    if (![source.left, source.right].includes(body.remaining_person)) {
      throw new DomainError(422, '申请人必须是来源成绩组合的成员');
    }
    if (!draw.replacement) throw new DomainError(422, '该赛事规章不允许替补');
    const pool = store.facts().replace_pool.filter((row) => row.draw === draw.id).map((row) => row.qualified);
    if (!pool.includes(body.new_partner)) {
      throw new DomainError(422, '新搭档不在该赛事替补池内');
    }
    const request = store.append('substitution_requests', {
      id: body.id ?? store.nextId('request', 'Q-'),
      draw: body.draw,
      source_result: body.source_result,
      original_offer_ref: body.original_offer_ref ?? null,
      remaining_person: body.remaining_person,
      new_partner: body.new_partner,
      requested_at: body.requested_at,
      bootstrap: false,
    });
    advance(store.facts(), store, pumpAt(now, body.requested_at));
    return { status: 201, body: request };
  }

  // 注册处回传某张送交卡的收件结论。
  function acknowledge(body, now) {
    requireFields(body, ['entry_code', 'state', 'declared_at']);
    if (!['listed', 'refused', 'withdrawn_main'].includes(body.state)) {
      throw new DomainError(400, 'state 只接受 listed、refused、withdrawn_main');
    }
    const submission = store.facts().submitted_pairs.find((row) => row.entry_code === body.entry_code);
    if (!submission) throw new DomainError(404, '找不到该送交号');
    const prior = store.facts().registrar
      .filter((row) => row.entry_code === body.entry_code && row.state !== 'received')
      .sort((x, y) => x.declared_at.localeCompare(y.declared_at))
      .at(-1);
    // 唯一允许的后续迁移是入册之后按正赛退出手续登记 withdrawn_main；其余终态不得改写。
    if (prior && !(prior.state === 'listed' && body.state === 'withdrawn_main' && body.declared_at >= prior.declared_at)) {
      throw new DomainError(409, '该送交号已有不可改写的注册处结论');
    }

    const record = store.append('registrar', {
      id: body.id ?? store.nextId('registrar', 'G-'),
      entry_code: body.entry_code,
      player: null,
      channel: 'wildcard',
      state: body.state,
      declared_at: body.declared_at,
    });
    advance(store.facts(), store, pumpAt(now, body.declared_at));
    return { status: 201, body: record };
  }

  async function readJson(request) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new DomainError(400, '请求体不是合法 JSON');
    }
  }

  const routes = [
    ['POST', /^\/draws$/, (body, now) => registerDraw(body)],
    ['POST', /^\/players$/, (body) => registerPlayer(body)],
    ['POST', /^\/results$/, (body, now) => submitResults(body, now)],
    ['POST', /^\/appeals$/, (body) => fileAppeal(body)],
    ['POST', /^\/appeal-resolutions$/, (body) => resolveAppeal(body)],
    ['POST', /^\/answers$/, (body, now) => answerOffer(body, now)],
    ['POST', /^\/substitution-requests$/, (body, now) => requestSubstitution(body, now)],
    ['POST', /^\/acknowledgements$/, (body, now) => acknowledge(body, now)],
    ['POST', /^\/office\/advance$/, (_body, now) => ({ status: 200, body: { issued: advance(store.facts(), store, now) } })],
    // 注册处定时拉取、赛区与球员查看时，先把到点该发的邀请幂等补发，再返回当前真相。
    ['GET', /^\/registrar\/roster$/, (_body, now) => {
      advance(store.facts(), store, now);
      return { status: 200, body: registrarView(store.facts(), now) };
    }],
    ['GET', /^\/regions\/([^/]+)\/board$/, (_body, now, _params, pathname) => {
      advance(store.facts(), store, now);
      const drawId = decodeURIComponent(pathname.split('/')[2]);
      const board = regionBoard(store.facts(), drawId, now);
      if (!board) throw new DomainError(404, '未知赛事');
      return { status: 200, body: board };
    }],
    ['GET', /^\/players\/([^/]+)\/portal$/, (_body, now, _params, pathname) => {
      advance(store.facts(), store, now);
      const playerId = decodeURIComponent(pathname.split('/')[2]);
      const portal = playerView(store.facts(), playerId, now);
      if (!portal) throw new DomainError(404, '未知球员');
      return { status: 200, body: portal };
    }],
    ['GET', /^\/offers$/, (_body, now) => {
      advance(store.facts(), store, now);
      const state = buildState(store.facts(), now);
      const offers = [];
      for (const chain of state.chains.values()) {
        for (const slot of chain.slots) {
          for (const record of slot.attempts) {
            if (record.offer) {
              offers.push({
                offer_ref: record.offer.id,
                draw: chain.draw,
                pair: [record.offer.left, record.offer.right],
                basis: record.offer.basis,
                state: record.state.state,
                issued_at: record.offer.issued_at,
                slot: slot.index + 1,
              });
            }
          }
        }
      }
      // 按邀请实际发放顺序返回（同轮内由资格文件生效时刻与登记顺序裁定）。
      offers.sort((x, y) =>
        (x.issued_at + x.offer_ref).localeCompare(y.issued_at + y.offer_ref));
      return { status: 200, body: { now, offers } };
    }],
    ['GET', /^\/state$/, (_body, now) => ({ status: 200, body: buildState(store.facts(), now) })],
  ];

  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    const url = new URL(request.url, 'http://localhost');
    const now = url.searchParams.get('at') ?? currentTime();
    try {
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200);
        response.end(JSON.stringify({ service: 'wildcard-office', now, feeds: routes.map(([method, pattern]) => `${method} ${pattern}`) }));
        return;
      }
      const body = request.method === 'POST' ? await readJson(request) : {};
      const route = routes.find(([method, pattern]) => method === request.method && pattern.test(url.pathname));
      if (!route) {
        // 路径本身登记过、只是方法不对：返回 405 并告知允许的方法。
        const allowed = routes.filter(([, pattern]) => pattern.test(url.pathname)).map(([method]) => method);
        if (allowed.length) {
          response.writeHead(405, { allow: allowed.join(', ') });
          response.end(JSON.stringify({ error: '该接口不接受此方法', allow: allowed }));
          return;
        }
        response.writeHead(404);
        response.end(JSON.stringify({ error: '未登记的接口' }));
        return;
      }
      const result = await route[2](body, now, null, url.pathname);
      response.writeHead(result.status);
      response.end(JSON.stringify(result.body));
    } catch (error) {
      const status = error instanceof DomainError ? error.status : 500;
      if (status === 500) console.error(error);
      response.writeHead(status);
      response.end(JSON.stringify({ error: error.message }));
    }
  });

  return { server, store };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8050);
  const { server } = await createOfficeServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`外卡办公室已开始提供 http://127.0.0.1:${server.address().port}/`);
  });
}
