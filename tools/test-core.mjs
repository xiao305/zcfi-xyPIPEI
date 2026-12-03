// core.js 单元验证（node vm 沙箱，模拟 window/localStorage/fetch）
// 用法：node tools/test-core.mjs（CI 必跑，无外部依赖）
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');

function makeStorage() {
    const m = new Map();
    return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: (k) => { m.delete(k); },
        clear: () => m.clear(),
        _map: m,
    };
}

function createCtx(fetchImpl) {
    const ctx = {};
    ctx.window = ctx;
    ctx.globalThis = ctx;
    ctx.console = console;
    ctx.JSON = JSON;
    ctx.document = { createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, removeChild() {} }), body: { appendChild() {} }, head: { appendChild() {} } };
    ctx.localStorage = makeStorage();
    ctx.sessionStorage = makeStorage();
    ctx.setTimeout = setTimeout;
    ctx.clearTimeout = clearTimeout;
    ctx.AbortController = AbortController;
    ctx.TextEncoder = TextEncoder;
    ctx.structuredClone = structuredClone;
    ctx.fetch = fetchImpl;
    vm.createContext(ctx);
    vm.runInContext(SRC, ctx);
    return ctx;
}

const results = [];
function ok(cond, name, detail) { results.push({ ok: !!cond, name, detail }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); }
function eq(actual, expected, name) { ok(JSON.stringify(actual) === JSON.stringify(expected), name, `got=${JSON.stringify(actual)}`); }

const FIXTURE = {
    products: {
        A001: {
            name: '根', unified: true,
            children: {
                'A001/B001': { name: '子', items: [{ code: 'A001/B001/001', status: '在售', cost: 10 }] },
            },
        },
        A002: { name: '根2', items: [{ code: 'A002/001', status: '已售' }] },
    },
};

function mkFetch(handler) {
    return async (url, init = {}) => handler(String(url), init);
}
function resp(data, status = 200, headers = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'ERR',
        headers: { get: (n) => headers[String(n).toLowerCase()] || null },
        text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
        json: async () => data,
    };
}

// ---------- 1. 纯函数 ----------
{
    const ctx = createCtx(mkFetch(async () => resp({})));
    const Z = ctx.ZCFI;
    eq(Z.VERSION, '2.4.2', 'VERSION = 2.4.2');
    eq(Z.SCHEMA_VERSION, 1, 'SCHEMA_VERSION = 1');

    const nested = Z.findNodeEntry(FIXTURE.products, 'A001/B001/001');
    // 库存不在 node entry 中，改为查节点
    const entry = Z.findNodeEntry(FIXTURE.products, 'A001/B001');
    eq(entry && entry.parentCode, 'A001', 'findNodeEntry 嵌套节点 parentCode=A001（H-3）');
    const top = Z.findNodeEntry(FIXTURE.products, 'A001');
    eq(top && top.parentCode, null, 'findNodeEntry 根节点 parentCode=null');
    eq(Z.findParentNode(FIXTURE.products, 'A001/B001').name, '根', 'findParentNode 可用');
    eq(Z.findItem(FIXTURE.products.A001.children['A001/B001'], 'a001/b001/001').cost, 10, 'findItem 大小写不敏感');
    ok(!Z.findItem(FIXTURE.products.A001.children['A001/B001'], ''), 'findItem 空编码返回 null');

    eq(Z.sizeBytes('中文'), 6, 'sizeBytes 按 UTF-8 字节');
    eq(Z.deepEqual({ a: 1, b: { c: 2 } }, { b: { c: 2 }, a: 1 }), true, 'deepEqual 键顺序无关');
    eq(Z.deepEqual({ a: 1 }, { a: 1, b: undefined }), false, 'deepEqual 长度不同');

    const doc = { products: {} };
    Z.migrateDoc(doc);
    eq(doc.schemaVersion, 1, 'migrateDoc 补 schemaVersion');

    ctx.localStorage.setItem('github_token', 't');
    ctx.sessionStorage.setItem('gist_id', 'g');
    const cred = Z.credentials.read();
    eq([cred.token, cred.gistId, cred.remember], ['t', 'g', true], 'credentials.read session 优先/remember');
    Z.credentials.write('t2', 'g2', 'data.json', false);
    eq(ctx.localStorage.getItem('github_token'), null, 'credentials.write remember=false 不写 localStorage');
    eq(ctx.sessionStorage.getItem('gist_id'), 'g2', 'credentials.write remember=false 写 sessionStorage');
    Z.credentials.clear();
    eq([ctx.localStorage.getItem('github_token'), ctx.sessionStorage.getItem('gist_id')], [null, null], 'credentials.clear 清两处');
}

// ---------- 2. HTTP 错误分类 ----------
{
    const cases = [
        [resp({ message: 'Bad credentials' }, 401), 'AUTH'],
        [resp({ message: 'forbidden' }, 403, { 'x-ratelimit-remaining': '12' }), 'PERMISSION'],
        [resp({ message: 'rate' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60) }), 'RATE_LIMIT'],
        [resp({ message: 'slow' }, 429, { 'retry-after': '30' }), 'RATE_LIMIT'],
        [resp({ message: 'nf' }, 404), 'FILE_MISSING'],
        [resp({ message: 'boom' }, 502), 'SERVER'],
    ];
    for (const [r, expected] of cases) {
        const ctx = createCtx(mkFetch(async () => r));
        try {
            await ctx.ZCFI.get('tok', 'gid', 'data.json');
            ok(false, `httpError ${r.status} → ${expected}`, '未抛错');
        } catch (e) {
            eq(e.code, expected, `httpError ${r.status} → ${expected}`);
            if (expected === 'RATE_LIMIT') ok(!!(e.resetAt || e.retryAfter), 'RATE_LIMIT 带重置信息');
            ok(typeof ctx.ZCFI.friendlyError(e) === 'string' && ctx.ZCFI.friendlyError(e).length > 0, `${expected} 有中文提示`);
        }
    }
}

// ---------- 3. 请求行为：no-store / 版本头 / 缓存绕开 ----------
{
    const calls = [];
    const ctx = createCtx(mkFetch(async (url, init) => {
        calls.push({ url, init });
        if (init.method === 'PATCH') return resp({ updated_at: 'T', history: [{ version: 'v2' }], files: {} });
        return resp({ files: { 'data.json': { content: JSON.stringify(FIXTURE), size: 100 } }, updated_at: 'T', history: [{ version: 'v1' }] });
    }));
    const Z = ctx.ZCFI;
    await Z.get('tok', 'gid', 'data.json');
    eq(calls[0].init.cache, 'no-store', 'GET 请求 cache=no-store（M-1）');
    eq(calls[0].init.headers['X-GitHub-Api-Version'], '2022-11-28', 'GET 固定 API 版本');
    eq(calls[0].init.headers['Accept'], 'application/vnd.github+json', 'GET Accept 头');
    ok(!/token=tok/.test(calls[0].url), 'Token 不在 URL');
}

// ---------- 4. save：三方合并 / 冲突 / createOnly / doc.replace / 重试 ----------
{
    let remote = JSON.parse(JSON.stringify(FIXTURE));
    let patches = 0;
    const ctx = createCtx(mkFetch(async (url, init) => {
        if (init.method === 'PATCH') {
            patches += 1;
            const body = JSON.parse(init.body);
            remote = JSON.parse(body.files['data.json'].content);
            return resp({ updated_at: 'T2', history: [{ version: 'v2' }] });
        }
        return resp({ files: { 'data.json': { content: JSON.stringify(remote) } }, updated_at: 'T1', history: [{ version: 'v1' }] });
    }));
    const Z = ctx.ZCFI;
    const base = JSON.parse(JSON.stringify(remote));

    // 4.1 普通字段更新 + schemaVersion 补写
    let r = await Z.save({ token: 't', gistId: 'g', filename: 'data.json', baseDoc: base, ops: [{ type: 'node.upsert', code: 'A002', originalCode: 'A002', fields: { remark: 'hello' } }] });
    eq(r.data.products.A002.remark, 'hello', 'save 应用字段');
    eq(r.data.schemaVersion, 1, 'save 写入 schemaVersion');
    ok(patches >= 1, 'save 产生 PATCH');

    // 4.2 createOnly：远端已有但 base 无 → CODE_EXISTS（模拟两端同时新增同一编码）
    remote.products.A099 = { name: '其它设备刚建的', items: [] };
    try {
        await Z.save({ token: 't', gistId: 'g', filename: 'data.json', baseDoc: base, ops: [{ type: 'node.upsert', code: 'A099', createOnly: true, fields: { name: 'x' } }] });
        ok(false, 'createOnly 冲突应抛 CODE_EXISTS');
    } catch (e) {
        eq(e.code, 'CODE_EXISTS', 'createOnly 冲突抛 CODE_EXISTS（并发新增不覆盖）');
    }
    delete remote.products.A099;

    // 4.3 doc.replace：远端(base 之后)被改 → 必须产生冲突，取消则中止
    let conflictSeen = null;
    const baseForReplace = JSON.parse(JSON.stringify(remote));
    remote.products.A002.name = '别人改的';
    try {
        await Z.save({
            token: 't', gistId: 'g', filename: 'data.json', baseDoc: baseForReplace,
            ops: [{ type: 'doc.replace', doc: { products: { ONLY: { name: '恢复' } } } }],
            onConflict: async (conflicts) => { conflictSeen = conflicts; return null; },
        });
        ok(false, 'doc.replace 冲突取消应中止');
    } catch (e) {
        eq(e.code, 'CONFLICT_ABORTED', 'doc.replace 远端变更产生冲突（H-4）');
        ok(conflictSeen && conflictSeen[0].kind === 'doc-replace', 'doc.replace 冲突 kind=doc-replace');
    }

    // 4.4 GET 失败自动重试
    let attempts = 0;
    const ctx2 = createCtx(mkFetch(async (url, init) => {
        if (init.method === 'PATCH') return resp({ updated_at: 'T', history: [{ version: 'v' }] });
        attempts += 1;
        if (attempts === 1) return resp({ message: 'boom' }, 502);
        return resp({ files: { 'data.json': { content: JSON.stringify(FIXTURE) } }, updated_at: 'T', history: [{ version: 'v' }] });
    }));
    const r2 = await ctx2.ZCFI.save({ token: 't', gistId: 'g', filename: 'data.json', baseDoc: JSON.parse(JSON.stringify(FIXTURE)), maxAttempts: 3, ops: [{ type: 'node.upsert', code: 'A002', fields: { remark: 'retry' } }] });
    ok(attempts >= 2 && r2.attempts === 2, 'save 对 GET 502 自动重试（M-2）');
}

// ---------- 5. 截断与严格读取 ----------
{
    const truncated = { write: 0 };
    const ctx = createCtx(mkFetch(async (url, init) => {
        if (url.includes('raw')) return resp('{"products":{"R":{"name":"raw"}}}');
        return resp({ files: { 'data.json': { content: '{"products":{', size: 2000000, truncated: true, raw_url: 'https://gist.githubusercontent.com/x/raw' } }, updated_at: 'T', history: [{ version: 'v' }] });
    }));
    const r = await ctx.ZCFI.get('t', 'g', 'data.json');
    eq(Object.keys(r.data.products), ['R'], 'truncated → raw_url 拉全量（既有能力保留）');

    const ctx2 = createCtx(mkFetch(async () => resp({ files: { 'data.json': { content: '{bad-json', size: 10 } }, updated_at: 'T', history: [{ version: 'v' }] })));
    try {
        await ctx2.ZCFI.get('t', 'g', 'data.json');
        ok(false, '损坏 JSON 应抛 PARSE');
    } catch (e) { eq(e.code, 'PARSE', '损坏 JSON 抛 PARSE（严格读取）'); }
}

// ---------- 6. 类目条码状态汇总 + applyOps 导出 ----------
{
    const ctx = createCtx(mkFetch(async () => resp({})));
    const Z = ctx.ZCFI;
    const unified = {
        name: '类目', unified: true,
        items: [
            { code: 'N/001', status: '在售' },
            { code: 'N/002', status: '在售' },
        ],
    };
    let agg = Z.aggregateItemStatus(unified);
    eq(agg.label, '全部在售', 'aggregateItemStatus 全部在售');
    eq(agg.total, 2, 'aggregateItemStatus 计数');
    unified.items.push({ code: 'N/003', status: '售出' });
    agg = Z.aggregateItemStatus(unified);
    eq(agg.label, '部分在售', 'aggregateItemStatus 混合 → 部分在售');
    eq(agg.counts['售出'], 1, 'aggregateItemStatus 分状态计数');
    unified.items.push({ code: 'N/004', status: '售出', deletedAt: '2026-01-01T00:00:00Z' });
    agg = Z.aggregateItemStatus(unified);
    eq(agg.total, 3, 'aggregateItemStatus 排除已删除库存');
    eq(Z.aggregateItemStatus({ name: '空', items: [] }).label, '无库存', 'aggregateItemStatus 无库存');
    eq(Z.aggregateItemStatus({ name: '待售', items: [{ code: 'X/1', status: '待售' }] }).label, '全部待售', 'aggregateItemStatus 全部待售');

    // applyOps 导出：可在本地乐观应用
    const work = JSON.parse(JSON.stringify(FIXTURE));
    Z.applyOps(work, [{ type: 'node.upsert', code: 'A002', originalCode: 'A002', fields: { remark: 'optimistic' } }], JSON.parse(JSON.stringify(FIXTURE)), null, []);
    eq(work.products.A002.remark, 'optimistic', 'ZCFI.applyOps 可在本地应用 ops');
    ok(typeof Z.applyOps === 'function', 'ZCFI.applyOps 已导出');
}

// ---------- 7. 合单分组 buildMergeIndex（v2.4.0） ----------
{
    const ctx = createCtx(mkFetch(async () => resp({})));
    const Z = ctx.ZCFI;
    const doc = {
        products: {
            A: {
                name: '大类A',
                children: {
                    'A/B': {
                        name: '子B',
                        items: [
                            { code: 'A/B/001', name: 'b1', status: '在售', trackingNumber: 'SF123', orderNumber: 'O001' },
                            { code: 'A/B/002', name: 'b2', status: '在售', trackingNumber: 'sf123 ', orderNumber: 'O001' },
                            { code: 'A/B/003', name: 'b3', status: '待售', trackingNumber: 'SF123', orderNumber: 'O002' },
                            { code: 'A/B/004', name: 'b4', status: '在售', orderNumber: 'O001' },
                            { code: 'A/B/005', name: 'b5', status: '在售', trackingNumber: 'SF456' },
                            { code: 'A/B/006', name: 'b6', status: '在售', trackingNumber: 'SF456', orderNumber: 'O002', deletedAt: '2026-01-01T00:00:00Z' },
                        ],
                    },
                    'A/C': {
                        name: '子C',
                        deletedAt: '2026-01-02T00:00:00Z',
                        items: [
                            { code: 'A/C/001', name: 'c1', status: '在售', trackingNumber: 'SF123', orderNumber: 'O001' },
                        ],
                    },
                },
            },
        },
    };

    const index = Z.buildMergeIndex(doc);
    eq(index.total, 5, '合单：排除已删除库存与已删除祖先子树');
    eq(index.items.length, 5, '合单：有效库存行数');

    // trim + 大小写不敏感归并到同一包裹
    eq(index.trackingGroups.length, 2, '合单：包裹分组数（SF123 / SF456）');
    const sf123 = index.trackingGroups[0];
    eq(sf123.key, 'SF123', '合单：包裹键归一大写');
    eq(sf123.count, 3, '合单：SF123 共 3 件');
    eq(sf123.crossOrder, true, '合单：SF123 跨订单合包标记');
    eq(sf123.orders.map((o) => o.label), ['O001', 'O002'], '合单：包裹内按订单二次分组');
    eq(sf123.orders[0].count, 2, '合单：O001 在 SF123 里 2 件');

    const sf456 = index.trackingGroups[1];
    eq(sf456.crossOrder, false, '合单：SF456 单订单包裹');
    eq(sf456.orders.length, 0, '合单：SF456 内商品均无订单号（渲染层归入「未填订单号」）');
    eq(sf456.items.length, 1, '合单：SF456 仅 1 件');

    // 订单视图
    eq(index.orderGroups.length, 2, '合单：订单分组数（O001 / O002）');
    const o001 = index.orderGroups[0];
    eq(o001.count, 3, '合单：O001 共 3 件（含 1 件未分配快递）');
    eq(o001.packageCount, 1, '合单：O001 只有 1 个包裹');
    eq(o001.noPackageCount, 1, '合单：O001 待打包 1 件');
    eq(index.orderGroups[1].packageCount, 1, '合单：O002 只有 1 个包裹（SF123）');

    // 空值不参与分组
    eq(index.untracked.length, 1, '合单：无快递单号不计入包裹');
    eq(index.pendingGroups.length, 1, '合单：待打包按订单聚合');
    eq(index.pendingGroups[0].items[0].code, 'A/B/004', '合单：待打包项订单号正确');
    eq(index.unassigned.map((r) => r.code), ['A/B/005'], '合单：无订单号单独归类');

    // 计数查询
    eq(Z.groupCountOf(index, 'trackingNumber', 'sf123'), 3, '合单：groupCountOf 大小写不敏感');
    eq(Z.groupCountOf(index, 'orderNumber', 'O999'), 0, '合单：未存在的订单号计数为 0');
    eq(Z.groupCountOf(index, 'trackingNumber', '   '), 0, '合单：空白单号计数为 0');

    // 恢复（清除 deletedAt）后自动回归原分组，不需要额外迁移
    const restored = JSON.parse(JSON.stringify(doc));
    delete restored.products.A.children['A/B'].items[5].deletedAt;
    const index2 = Z.buildMergeIndex(restored);
    eq(index2.total, 6, '合单：库存恢复后重新计入');
    eq(index2.trackingByKey['SF456'].count, 2, '合单：恢复后自动回到原包裹 SF456');
    eq(Z.groupKeyOf(' ab 12 '), 'AB12', '合单：groupKeyOf 去空白转大写');
    eq(Z.groupKeyOf(''), '', '合单：groupKeyOf 空值返回空串');
}

// 8. 快递识别（core 单一出口 detectCourier，core v2.4.2 新规则）
{
    const ctx = createCtx(mkFetch(async () => resp({})));
    const Z = ctx.ZCFI;
    const detect = (s) => Z.detectCourier(s);
    // 德邦（新顺序最前，1/2/8/9 开头 8-10 位优先命中德邦物流）
    eq(detect('DPL123456789012').company, '德邦物流', '快递：德邦物流 DPL');
    eq(detect('DPK28').channel, '零担/大件', '快递：德邦 DPK28 归物流');
    eq(detect('123456789').company, '德邦物流', '快递：9 位数字优先德邦物流');
    eq(detect('DPK999123').company, '德邦快递', '快递：德邦快递 DPK 小件');
    // 京东
    eq(detect('JDB12345678901').company, '京东物流', '快递：京东物流');
    eq(detect('JDB12345678901').channel, '大件/仓储/车队', '快递：京东物流渠道');
    eq(detect('JDX123456789012').company, '京东快递', '快递：京东 C 网公司');
    eq(detect('JDX123456789012').channel, '个人寄件(C网)', '快递：京东 C 网渠道');
    eq(detect('JDV123456789012').channel, '商家寄件(B网)', '快递：京东 B 网');
    eq(detect('JD1234567890123').channel, '京东自营', '快递：京东自营');
    eq(detect('JDAB12345678901').channel, '标准快递', '快递：京东标准');
    // 顺丰
    eq(detect('SF6507123456').company, '顺丰同城', '快递：顺丰同城');
    eq(detect('12345678901234567').channel, '同城急送', '快递：顺丰同城 17 位');
    eq(detect('067123456789').channel, '快运大件', '快递：顺丰快运 3 位前缀');
    eq(detect('162012345678').company, '顺丰快运', '快递：顺丰快运 4 位前缀');
    eq(detect('SF1241234567890').company, '顺丰快运', '快递：顺丰快运 SF 专项');
    eq(detect('156123456789').company, '顺丰冷运', '快递：顺丰冷运');
    eq(detect('SF7001012345678').company, '顺丰冷运', '快递：顺丰冷运 SF 专项');
    eq(detect('SF7001212345678').company, '顺丰医药', '快递：顺丰医药');
    eq(detect('030123456789').company, '顺丰国际', '快递：顺丰国际数字段');
    eq(detect('SF1001234567890').company, '顺丰国际', '快递：顺丰国际 SF100');
    eq(detect('SF6041123456789').company, '顺丰国际', '快递：顺丰国际 SF6041');
    eq(detect('SF7000512345678').channel, '国际件', '快递：顺丰国际 SF70005');
    eq(detect('SF123456789012').channel, '标快/特快', '快递：顺丰速运');
    // 圆通
    eq(detect('YTG12345678901').channel, '国际/承诺达', '快递：圆通 YTG');
    eq(detect('B1234567890123').channel, '国际/承诺达', '快递：圆通 B 段');
    eq(detect('99123456789012').channel, '国际/承诺达', '快递：圆通 99 段');
    eq(detect('YT712345678901').channel, '菜鸟(高概率)', '快递：圆通菜鸟');
    eq(detect('YT812345678901').channel, '拼多多(高概率)', '快递：圆通拼多多');
    eq(detect('YT112345678901').channel, '抖音(高概率)', '快递：圆通抖音');
    eq(detect('YT312345678901').channel, '京东(高概率)', '快递：圆通京东');
    eq(detect('880012345678901234').channel, '菜鸟(老版)', '快递：圆通老版');
    eq(detect('YT41234567890').channel, '通用', '快递：圆通通用');
    // 申通
    eq(detect('STO123456789012').channel, '老版STO', '快递：申通老版 STO');
    eq(detect('77021234567890').channel, '抖音(高概率)', '快递：申通抖音');
    eq(detect('7731234567890').channel, '拼多多(高概率)', '快递：申通拼多多');
    eq(detect('7761234567890').channel, '快手(高概率)', '快递：申通快手');
    eq(detect('7721234567890').channel, '菜鸟(高概率)', '快递：申通菜鸟');
    eq(detect('7712345678901').channel, '通用', '快递：申通通用');
    eq(detect('7801234567890').channel, '通用', '快递：申通通用 780');
    eq(detect('268123456789').channel, '老版散单', '快递：申通老版 268');
    eq(detect('581234567890').channel, '老版散单', '快递：申通老版 58');
    // 中通
    eq(detect('800123456789').company, '中通冷链', '快递：中通冷链 800');
    eq(detect('20212345678901234567').company, '中通冷链', '快递：中通冷链 202 段');
    eq(detect('Z12345678901234567890').company, '中通冷链', '快递：中通冷链 Z 段');
    eq(detect('201612345678').company, '中通快运', '快递：中通快运');
    eq(detect('76412345678901').channel, '抖音(高概率)', '快递：中通抖音');
    eq(detect('78812345678901').channel, '菜鸟(高概率)', '快递：中通菜鸟');
    eq(detect('78412345678901').channel, '拼多多(高概率)', '快递：中通拼多多');
    eq(detect('75612345678901').channel, '京东(高概率)', '快递：中通京东');
    eq(detect('74112345678901').channel, '通用', '快递：中通通用');
    eq(detect('641234567890').channel, '散单', '快递：中通散单');
    // 韵达（注意：德邦/申通规则在前，部分号段按顺序命中）
    eq(detect('345678901').company, '韵达快运', '快递：韵达快运 9 位');
    eq(detect('3181234567890').channel, '抖音', '快递：韵达抖音');
    eq(detect('3191234567890').channel, '快手', '快递：韵达快手');
    eq(detect('6001234567890').channel, 'COD', '快递：韵达 COD');
    eq(detect('34123456789012').channel, '京东', '快递：韵达京东');
    eq(detect('4612345678901').channel, '拼多多', '快递：韵达拼多多');
    eq(detect('3712345678901').channel, '菜鸟', '快递：韵达菜鸟');
    eq(detect('7612345678901').channel, '国际出口', '快递：韵达国际出口');
    eq(detect('8012345678901').channel, '到付', '快递：韵达到付');
    eq(detect('6612345678901').channel, '回单', '快递：韵达回单');
    eq(detect('3201234567890').channel, '抖音(实测)', '快递：韵达抖音实测');
    eq(detect('4631234567890').channel, '拼多多', '快递：韵达实测 463 命中拼多多');
    eq(detect('43412345678901').channel, '菜鸟', '快递：韵达实测 434 命中菜鸟');
    eq(detect('3112345678901').channel, '通用池', '快递：韵达通用池 31x');
    eq(detect('3212345678901').channel, '通用池', '快递：韵达通用池 32/33');
    eq(detect('1123456789012').channel, '散单/大客户', '快递：韵达散单/大客户');
    // 极兔
    eq(detect('JT5123456789012').channel, '拼多多(实测)', '快递：极兔拼多多');
    eq(detect('JT3123456789012').channel, '菜鸟(实测)', '快递：极兔菜鸟');
    eq(detect('JT4123456789012').channel, '京东(实测)', '快递：极兔京东');
    eq(detect('JT2123456789012').channel, '抖音(实测)', '快递：极兔抖音');
    eq(detect('JT1234567890123').channel, '通用', '快递：极兔通用');
    // 负例/归一
    eq(detect('').matched, false, '快递：空字符串不匹配');
    eq(detect('   ').matched, false, '快递：空白不匹配');
    eq(detect('HELLO123').matched, false, '快递：随机串不匹配');
    eq(detect(null).company, '', '快递：null 返回空公司');
    eq(detect(' JDX123456789012 ').company, '京东快递', '快递：前后空白归一');
}
const failed = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - failed.length}/${results.length} 通过，${failed.length} 失败`);
if (failed.length) process.exit(1);
