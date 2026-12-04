import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { listenDesk } from '../src/workbench/server.js';

type Role = 'agent' | 'auditor' | 'editor';

async function open(file: string) {
    const server = listenDesk(file);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return {server,url:'http://127.0.0.1:' + address.port};
}

async function close(server: Server) {
    if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

async function desk(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(),'rail-clarify-'));
    const file = join(dir,'desk.json');
    let live = await open(file);
    let index = 0;
    t.after(async () => {
        await close(live.server);
        await rm(dir,{force:true,recursive:true});
    });
    return {
        file,
        async restart() {
            await close(live.server);
            live = await open(file);
        },
        async call(path: string, body?: unknown, options: {role?: Role; key?: string; actor?: string} = {}) {
            const response = await fetch(live.url + path,{
                method:body === undefined ? 'GET' : 'POST',
                headers:{
                    'content-type':'application/json',
                    'idempotency-key':options.key ?? ('test-' + ++index),
                    'x-desk-user':options.actor ?? 'tester',
                    'x-desk-role':options.role ?? 'agent',
                },
                body:body === undefined ? undefined : JSON.stringify(body),
            });
            return {status:response.status, ...(await response.json())};
        },
    };
}

const linContext = {
    travelers:[{id:'lin',aliases:['小林']}],
    legs:[{id:'out',aliases:['去程']},{id:'back',aliases:['返程']}],
};

const conflictText = '小林去程想靠窗和靠过道。返程希望静音车厢。';

test('发出的补问冻结有序选项，“第二个”按发送快照解释并可追溯到原争议',async t => {
    const app = await desk(t);
    const opened = await app.call('/cases',{id:'cq-main',text:conflictText,context:linContext},{key:'open-main'});
    assert.equal(opened.status,200);

    const draft = await app.call('/cases/cq-main/triage');
    assert.equal(draft.result.questions.length,1);
    const group = draft.result.questions[0];
    assert.equal(group.code,'seat_side');
    assert.equal(group.group,'seat_side/lin/out/side');
    assert.deepEqual(group.decisions,['aisle/lin/out','window/lin/out']);
    assert.equal(group.options[0].id,'opt-1');
    assert.match(group.options[0].label,/靠窗/);
    assert.equal(group.options[1].id,'opt-2');
    assert.match(group.options[1].label,/靠过道/);
    assert.equal(group.options[2].kind,'reject_all');
    assert.equal(group.options[3].kind,'conditional_choice');

    const sent = await app.call('/cases/cq-main/questions',{id:'q-out',expected:1},{key:'send-q-out'});
    assert.equal(sent.status,200,JSON.stringify(sent));
    assert.equal(sent.result.id,'q-out');
    assert.equal(sent.result.revision,1);
    assert.equal(sent.result.status,'open');
    assert.deepEqual(sent.result.options.map((o: {id:string}) => o.id),
        ['opt-1','opt-2','opt-3','opt-4','opt-5']);

    // 进程重启（等价于刷新页面后重新打开）后，发送时的选项顺序仍是解释依据。
    await app.restart();
    const listed = await app.call('/cases/cq-main/questions');
    assert.equal(listed.result.revision,1);
    assert.equal(listed.result.questions.length,1);
    const frozen = listed.result.questions[0];
    assert.equal(frozen.status,'open');
    assert.match(frozen.options[1].label,/靠过道/);

    const answer = await app.call('/cases/cq-main/questions/q-out/answers',
        {expected:1,reply:'第二个'},{key:'ans-second'});
    assert.equal(answer.status,200,JSON.stringify(answer));
    assert.equal(answer.result.raw,'第二个');
    assert.equal(answer.result.mode,'ordinal');
    assert.equal(answer.result.optionId,'opt-2');
    assert.equal(answer.result.ordinal,2);
    assert.equal(answer.result.optionLabel,'靠过道');
    assert.equal(answer.result.duplicate,false);
    assert.equal(answer.result.questionId,'q-out');

    // 不同幂等编号收到同一答复：业务去重，不产生第二次办理。
    const duplicate = await app.call('/cases/cq-main/questions/q-out/answers',
        {expected:1,reply:'第二个'},{key:'ans-second-dup'});
    assert.equal(duplicate.status,200);
    assert.equal(duplicate.result.duplicate,true);
    assert.equal(duplicate.result.id,answer.result.id);
    // 原样重试同一请求编号得到当时回执。
    const replay = await app.call('/cases/cq-main/questions/q-out/answers',
        {expected:1,reply:'第二个'},{key:'ans-second'});
    assert.equal(replay.replayed,true);
    assert.deepEqual(replay.result,answer.result);

    // 原始留言与版本数保持不变，问答没有被拼回全文。
    const record = await app.call('/cases/cq-main');
    assert.equal(record.result.revisions.length,1);
    assert.equal(record.result.revisions[0].text,conflictText);
    assert.equal(record.result.questions[0].answer.raw,'第二个');

    const afterTriage = await app.call('/cases/cq-main/triage');
    assert.equal(afterTriage.result.phase,'ready');
    assert.equal(afterTriage.result.questions.length,0);

    const handoff = await app.call('/cases/cq-main/handoffs',
        {id:'h-main',expected:1},{key:'h-main'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    const h = handoff.result;
    assert.deepEqual(h.dismissed,['window/lin/out']);
    assert.equal(h.dismissals.length,1);
    assert.equal(h.dismissals[0].key,'window/lin/out');
    assert.equal(h.dismissals[0].provenance.source,'clarification_answer');
    assert.equal(h.dismissals[0].provenance.question.optionId,'opt-2');
    assert.equal(h.dismissals[0].provenance.question.optionOrdinal,2);
    assert.equal(h.dismissals[0].provenance.question.replyRaw,'第二个');
    assert.ok(h.dismissals[0].provenance.question.disputedEvidence.some(
        (e: {text:string}) => e.text === '靠窗'));

    const aisle = h.lines.find((line: {topic:string}) => line.topic === 'aisle');
    assert.ok(aisle);
    assert.equal(aisle.traveler,'lin');
    assert.equal(aisle.leg,'out');
    assert.equal(aisle.polarity,'favor');
    assert.equal(aisle.reviewed,true);
    assert.equal(aisle.provenance.source,'clarification_answer');
    assert.equal(aisle.provenance.actor,'tester');
    assert.equal(aisle.provenance.question.questionId,'q-out');
    assert.equal(aisle.provenance.question.prompt,group.question);
    assert.equal(aisle.provenance.question.sentRevision,1);
    assert.ok(aisle.evidence.some((e: {text:string}) => e.text === '靠过道'));

    // 返程的静音车厢是另一个已确定要求，未被去程答复触碰。
    const quiet = h.lines.find((line: {topic:string}) => line.topic === 'quiet');
    assert.ok(quiet);
    assert.equal(quiet.leg,'back');
    assert.equal(quiet.polarity,'favor');
    assert.equal(quiet.provenance,undefined);

    const history = await app.call('/cases/cq-main/handoffs/h-main');
    assert.deepEqual(history.result,h);

    const audit = await app.call('/audit?limit=50&subject=cq-main',undefined,{role:'auditor'});
    const operations = audit.result.entries.map((row: {operation:string}) => row.operation);
    assert.ok(operations.includes('open_case'));
    assert.ok(operations.includes('send_question'));
    assert.ok(operations.includes('answer_question'));
    assert.ok(operations.includes('handoff_preference'));
});

test('另一位客服完成无关人工复核后，原问题答复仍可办理且各走各的依据',async t => {
    const app = await desk(t);
    const text = '小林去程希望靠窗和靠过道。返程只提到静音车厢。';
    await app.call('/cases',{id:'cq-par',text,context:linContext},{key:'open-par'});
    const triage = await app.call('/cases/cq-par/triage');
    assert.equal(triage.result.questions.length,2);
    assert.ok(triage.result.questions.some((q: {code:string}) => q.code === 'seat_side'));
    assert.ok(triage.result.questions.some((q: {group:string}) => q.group === 'missing_attitude/lin/back/quiet'));

    const record = await app.call('/cases/cq-par');
    const quietDecision = record.result.revisions[0].analysis.decisions
        .find((d: {key:string}) => d.key === 'quiet/lin/back');
    const quietCandidate = quietDecision.alternatives[0];
    const review = await app.call('/cases/cq-par/reviews',{
        key:'quiet/lin/back',action:'confirm',expected:1,polarity:'avoid',
        candidate:quietCandidate.id,evidence:quietCandidate.clause,reason:'客服核对为不要静音车厢',
    },{actor:'agent-b',key:'review-quiet-b'});
    assert.equal(review.status,200,JSON.stringify(review));

    const sent = await app.call('/cases/cq-par/questions',{
        id:'q-seat',expected:1,group:'seat_side/lin/out/side',
    },{actor:'agent-a',key:'send-seat-a'});
    assert.equal(sent.status,200,JSON.stringify(sent));

    const duplicateOpen = await app.call('/cases/cq-par/questions',{
        id:'q-seat-2',expected:1,group:'seat_side/lin/out/side',
    },{actor:'agent-a',key:'send-seat-again'});
    assert.equal(duplicateOpen.code,'question_open');

    const answer = await app.call('/cases/cq-par/questions/q-seat/answers',
        {expected:1,reply:'第一个'},{actor:'agent-a',key:'ans-seat-1'});
    assert.equal(answer.status,200,JSON.stringify(answer));
    assert.equal(answer.result.optionId,'opt-1');

    const handoff = await app.call('/cases/cq-par/handoffs',
        {id:'h-par',expected:1},{actor:'agent-a',key:'h-par'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    const h = handoff.result;
    const quietLine = h.lines.find((l: {topic:string}) => l.topic === 'quiet');
    assert.equal(quietLine.polarity,'avoid');
    assert.equal(quietLine.reviewed,true);
    assert.equal(quietLine.provenance.source,'manual_review');
    assert.equal(quietLine.provenance.actor,'agent-b');
    const windowLine = h.lines.find((l: {topic:string}) => l.topic === 'window');
    assert.equal(windowLine.polarity,'favor');
    assert.equal(windowLine.provenance.source,'clarification_answer');
    assert.equal(windowLine.provenance.question.optionOrdinal,1);
    assert.deepEqual(h.dismissed,['aisle/lin/out']);
});

test('“都不接受”是成套放弃，不生成两条人工复核',async t => {
    const app = await desk(t);
    const context = {travelers:[{id:'lin',aliases:['小林']}],legs:[{id:'out',aliases:['去程']}]};
    await app.call('/cases',{id:'cq-none',text:'小林去程希望靠窗和靠过道。',context},{key:'open-none'});
    await app.call('/cases/cq-none/questions',{id:'q-none',expected:1},{key:'send-none'});
    const answer = await app.call('/cases/cq-none/questions/q-none/answers',
        {expected:1,optionId:'opt-3'},{key:'ans-none'});
    assert.equal(answer.status,200,JSON.stringify(answer));
    assert.match(answer.result.optionLabel,/都不接受/);

    const record = await app.call('/cases/cq-none');
    assert.equal(record.result.revisions[0].reviews.length,0);

    const handoff = await app.call('/cases/cq-none/handoffs',{id:'h-none',expected:1},{key:'h-none'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    assert.deepEqual(handoff.result.lines,[]);
    assert.deepEqual(handoff.result.dismissed.sort(),['aisle/lin/out','window/lin/out']);
    assert.equal(handoff.result.dismissals.length,2);
    assert.ok(handoff.result.dismissals.every((d: {provenance: {source:string; question?: {optionId:string}}}) =>
        d.provenance.source === 'clarification_answer' && d.provenance.question?.optionId === 'opt-3'));
});

test('“首选加明确条件再考虑”把另一方向挂为首选行的条件让步',async t => {
    const app = await desk(t);
    const context = {travelers:[{id:'lin',aliases:['小林']}],legs:[{id:'out',aliases:['去程']}]};
    await app.call('/cases',{id:'cq-cond',text:'小林去程希望靠窗和靠过道。',context},{key:'open-cond'});
    await app.call('/cases/cq-cond/questions',{id:'q-cond',expected:1},{key:'send-cond'});
    const answer = await app.call('/cases/cq-cond/questions/q-cond/answers',
        {expected:1,optionId:'opt-4'},{key:'ans-cond'});
    assert.equal(answer.status,200,JSON.stringify(answer));
    assert.equal(answer.result.optionId,'opt-4');

    const handoff = await app.call('/cases/cq-cond/handoffs',{id:'h-cond',expected:1},{key:'h-cond'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    const h = handoff.result;
    assert.equal(h.lines.length,1);
    const windowLine = h.lines[0];
    assert.equal(windowLine.topic,'window');
    assert.equal(windowLine.polarity,'favor');
    assert.equal(windowLine.provenance.question.optionId,'opt-4');
    assert.deepEqual(h.dismissed,[]);
    assert.equal(windowLine.conditional.length,1);
    const note = windowLine.conditional[0];
    assert.equal(note.topic,'aisle');
    assert.equal(note.polarity,'favor');
    assert.equal(note.condition,'靠窗无余位时');
    assert.equal(note.source,'clarification');
    assert.equal(note.questionId,'q-cond');
    assert.equal(note.optionId,'opt-4');
    assert.ok(note.evidence.some((e: {text:string}) => e.text === '靠过道'));
});

test('修订使办理对象或相斥候选变化时，逐选项显示不可兑现原因并保留有效选择',async t => {
    const app = await desk(t);
    const context = {travelers:[{id:'lin',aliases:['小林']}],legs:[{id:'out',aliases:['去程']}]};
    await app.call('/cases',{id:'cq-change',text:'小林去程希望靠窗和靠过道。',context},{key:'open-change'});
    await app.call('/cases/cq-change/questions',{id:'q-change',expected:1},{key:'send-change'});
    const revision = await app.call('/cases/cq-change/revisions',
        {expected:1,text:'小林去程希望靠窗。'},{key:'rev-drop-aisle'});
    assert.equal(revision.status,200);
    assert.equal(revision.result.number,2);

    let view = await app.call('/cases/cq-change/questions');
    const qv = view.result.questions[0];
    assert.equal(qv.currentRevision,2);
    const options = Object.fromEntries(qv.options.map((o: {id:string}) => [o.id,o]));
    assert.equal(options['opt-2'].viability.status,'unfulfillable');
    assert.ok(options['opt-2'].viability.codes.includes('target_missing'));
    const windowConfirm = options['opt-1'].viability.mappings
        .find((m: {key:string; outcome:string}) => m.key === 'window/lin/out' && m.outcome === 'confirm');
    assert.equal(windowConfirm.status,'effective');
    const aisleWaive = options['opt-1'].viability.mappings
        .find((m: {key:string; outcome:string}) => m.key === 'aisle/lin/out');
    assert.equal(aisleWaive.status,'blocked');
    assert.ok(aisleWaive.codes.includes('target_missing'));

    const answer = await app.call('/cases/cq-change/questions/q-change/answers',
        {expected:2,reply:'第一个'},{key:'ans-change'});
    assert.equal(answer.status,200,JSON.stringify(answer));
    view = await app.call('/cases/cq-change/questions');
    assert.equal(view.result.questions[0].application.status,'blocked');
    assert.ok(view.result.questions[0].application.blockers
        .some((b: {code:string; key:string}) => b.code === 'target_missing' && b.key === 'aisle/lin/out'));

    const handoff = await app.call('/cases/cq-change/handoffs',{id:'h-change',expected:2},{key:'h-change'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    const h = handoff.result;
    assert.equal(h.lines.length,1);
    assert.equal(h.lines[0].topic,'window');
    assert.equal(h.lines[0].polarity,'favor');
    assert.equal(h.lines[0].provenance.source,'clarification_answer');
    assert.equal(h.lines[0].provenance.question.optionId,'opt-1');
    assert.deepEqual(h.dismissed,[]);

    // 另一种变化：候选还在但态度已反转，旧的“确认靠过道”选项标 candidate_changed。
    const app2 = await desk(t);
    await app2.call('/cases',{id:'cq-flip',text:'小林去程希望靠窗和靠过道。',context},{key:'open-flip'});
    await app2.call('/cases/cq-flip/questions',{id:'q-flip',expected:1},{key:'send-flip'});
    await app2.call('/cases/cq-flip/revisions',
        {expected:1,text:'小林去程希望靠窗，不要靠过道。'},{key:'rev-flip'});
    const flipView = await app2.call('/cases/cq-flip/questions');
    const opt2 = flipView.result.questions[0].options.find((o: {id:string}) => o.id === 'opt-2');
    assert.equal(opt2.viability.status,'unfulfillable');
    assert.ok(opt2.viability.codes.includes('candidate_changed'));
    // 当前版本本身已无待澄清判读，可按当前有效选择办理，旧问题不充当默认确认。
    const flipTriage = await app2.call('/cases/cq-flip/triage');
    assert.equal(flipTriage.result.phase,'ready');
    const flipHandoff = await app2.call('/cases/cq-flip/handoffs',{id:'h-flip',expected:2},{key:'h-flip'});
    assert.equal(flipHandoff.status,200,JSON.stringify(flipHandoff));
    assert.deepEqual(flipHandoff.result.lines.map((l: {topic:string; polarity:string}) => [l.topic,l.polarity])
        .sort(),[['aisle','avoid'],['window','favor']]);
});

test('未答复不默认确认；非法答复、未知问题和过期版本都被拒绝',async t => {
    const app = await desk(t);
    const context = {travelers:[{id:'lin',aliases:['小林']}],legs:[{id:'out',aliases:['去程']}]};
    await app.call('/cases',{id:'cq-open',text:'小林去程希望靠窗和靠过道。',context},{key:'open-open'});
    await app.call('/cases/cq-open/questions',{id:'q-open',expected:1},{key:'send-open'});

    const blocked = await app.call('/cases/cq-open/handoffs',{id:'h-open',expected:1},{key:'h-open'});
    assert.equal(blocked.code,'review_pending');

    const triage = await app.call('/cases/cq-open/triage');
    assert.equal(triage.result.questions[0].issued.id,'q-open');
    assert.equal(triage.result.questions[0].issued.status,'open');

    const badOrdinal = await app.call('/cases/cq-open/questions/q-open/answers',
        {expected:1,reply:'第九个'},{key:'bad-9'});
    assert.equal(badOrdinal.code,'reply_unrecognized');
    const badIndex = await app.call('/cases/cq-open/questions/q-open/answers',
        {expected:1,ordinal:9},{key:'bad-index'});
    assert.equal(badIndex.code,'option_ordinal');
    const badQuestion = await app.call('/cases/cq-open/questions/missing/answers',
        {expected:1,reply:'第一个'},{key:'bad-q'});
    assert.equal(badQuestion.code,'question_missing');
    const stale = await app.call('/cases/cq-open/questions/q-open/answers',
        {expected:9,reply:'第一个'},{key:'stale-exp'});
    assert.equal(stale.code,'revision_changed');
    const empty = await app.call('/cases/cq-open/questions/q-open/answers',{expected:1},{key:'no-reply'});
    assert.equal(empty.code,'answer_required');
    const wrongRole = await app.call('/cases/cq-open/questions/q-open/answers',
        {expected:1,reply:'第一个'},{role:'auditor',key:'role-denied'});
    assert.equal(wrongRole.status,403);
    assert.equal(wrongRole.code,'role');

    const list = await app.call('/cases/cq-open/questions');
    assert.equal(list.result.questions[0].status,'open');
    assert.equal(list.result.questions[0].answer,undefined);
});

test('答完一处后可对剩余歧义继续发问，别名答复入口和自定义冻结顺序同样有效',async t => {
    const app = await desk(t);
    const text = '小林去程希望靠窗和靠过道。返程只说静音车厢。';
    await app.call('/cases',{id:'cq-follow',text,context:linContext},{key:'open-follow'});
    const first = await app.call('/cases/cq-follow/triage');
    assert.equal(first.result.questions.length,2);

    await app.call('/cases/cq-follow/questions',{
        id:'q-seat',expected:1,group:'seat_side/lin/out/side',
    },{key:'send-follow-seat'});
    const seatAnswer = await app.call('/cases/cq-follow/questions/q-seat/answers',
        {expected:1,reply:'第二个'},{key:'answer-follow-seat'});
    assert.equal(seatAnswer.result.optionId,'opt-2');

    const secondTriage = await app.call('/cases/cq-follow/triage');
    assert.equal(secondTriage.result.questions.length,1);
    assert.equal(secondTriage.result.questions[0].group,'missing_attitude/lin/back/quiet');

    const quietQuestion = await app.call('/cases/cq-follow/questions',{
        id:'q-quiet',expected:1,code:'missing_attitude',traveler:'lin',leg:'back',topic:'quiet',
    },{key:'send-follow-quiet'});
    assert.equal(quietQuestion.status,200,JSON.stringify(quietQuestion));
    assert.equal(quietQuestion.result.options.length,3);

    // 别名入口 POST /cases/:id/answers，按选项文案解析。
    const quietAnswer = await app.call('/cases/cq-follow/answers',{
        questionId:'q-quiet',expected:1,reply:'希望避开静音车厢',
    },{key:'answer-follow-quiet'});
    assert.equal(quietAnswer.status,200,JSON.stringify(quietAnswer));
    assert.equal(quietAnswer.result.optionId,'opt-2');
    assert.equal(quietAnswer.result.mode,'label');

    const handoff = await app.call('/cases/cq-follow/handoffs',{id:'h-follow',expected:1},{key:'h-follow'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    const h = handoff.result;
    const quiet = h.lines.find((l: {topic:string}) => l.topic === 'quiet');
    assert.equal(quiet.polarity,'avoid');
    assert.equal(quiet.provenance.question.questionId,'q-quiet');
    const aisle = h.lines.find((l: {topic:string}) => l.topic === 'aisle');
    assert.equal(aisle.polarity,'favor');
    assert.equal(aisle.provenance.question.optionOrdinal,2);
    assert.deepEqual(h.dismissed,['window/lin/out']);

    // 自定义选项按提交顺序冻结：“第二个”选到的是提交列表的第二项，
    // 而不是分析器默认的原文顺序。
    const app2 = await desk(t);
    const context = {travelers:[{id:'lin',aliases:['小林']}],legs:[{id:'out',aliases:['去程']}]};
    await app2.call('/cases',{id:'cq-custom',text:'小林去程希望靠窗和靠过道。',context},{key:'open-custom'});
    const custom = await app2.call('/cases/cq-custom/questions',{
        id:'q-custom',expected:1,options:[
            {label:'先列靠过道',kind:'side_choice',effects:[
                {key:'aisle/lin/out',outcome:'confirm'},
                {key:'window/lin/out',outcome:'dismiss',reason:'自定义包'},
            ]},
            {label:'再列靠窗',kind:'side_choice',effects:[
                {key:'window/lin/out',outcome:'confirm'},
                {key:'aisle/lin/out',outcome:'dismiss',reason:'自定义包'},
            ]},
        ],
    },{key:'send-custom'});
    assert.equal(custom.status,200,JSON.stringify(custom));
    assert.deepEqual(custom.result.options.map((o: {id:string; label:string}) => [o.id,o.label]),
        [['opt-1','先列靠过道'],['opt-2','再列靠窗']]);
    const customAnswer = await app2.call('/cases/cq-custom/questions/q-custom/answers',
        {expected:1,reply:'第二个'},{key:'answer-custom'});
    assert.equal(customAnswer.result.optionId,'opt-2');
    assert.equal(customAnswer.result.optionLabel,'再列靠窗');
    const customHandoff = await app2.call('/cases/cq-custom/handoffs',{id:'h-custom',expected:1},{key:'h-custom'});
    assert.equal(customHandoff.status,200,JSON.stringify(customHandoff));
    assert.equal(customHandoff.result.lines[0].topic,'window');
    assert.equal(customHandoff.result.lines[0].provenance.question.optionLabel,'再列靠窗');
    assert.deepEqual(customHandoff.result.dismissed,['aisle/lin/out']);

    // 自定义处置不能越过本补问的判读范围（用尚未作答的新工单验证）。
    const app3 = await desk(t);
    await app3.call('/cases',{id:'cq-bad',text:'小林去程希望靠窗和靠过道。',context},{key:'open-bad'});
    const badCustom = await app3.call('/cases/cq-bad/questions',{
        id:'q-bad-custom',expected:1,group:'seat_side/lin/out/side',options:[
            {label:'越界',effects:[{key:'quiet/lin/out',outcome:'confirm'}]},
        ],
    },{key:'send-bad-custom'});
    assert.equal(badCustom.code,'option_target');
    // 校验失败没有留下问题记录。
    const badList = await app3.call('/cases/cq-bad/questions');
    assert.equal(badList.result.questions.length,0);
});

test('补问的备用入口、单问视图和复核待办与答复索引一致',async t => {
    const app = await desk(t);
    const context = {travelers:[{id:'lin',aliases:['小林']}],legs:[{id:'out',aliases:['去程']}]};
    await app.call('/cases',{id:'cq-alias',text:'小林去程希望靠窗和靠过道。',context},{key:'open-alias'});

    // /clarifications 家族与 /questions 是同一套补问记录。
    const sent = await app.call('/cases/cq-alias/clarifications',{id:'q-alias',expected:1},{key:'send-alias'});
    assert.equal(sent.status,200,JSON.stringify(sent));
    assert.equal(sent.result.id,'q-alias');
    const list = await app.call('/cases/cq-alias/clarifications');
    assert.equal(list.result.questions.length,1);
    const one = await app.call('/cases/cq-alias/questions/q-alias');
    assert.equal(one.result.id,'q-alias');
    assert.equal(one.result.options.length,5);

    // 直接在问题路径上提交答复（短序号“2”）。
    const answer = await app.call('/cases/cq-alias/questions/q-alias',
        {expected:1,ordinal:2},{key:'answer-direct'});
    assert.equal(answer.status,200,JSON.stringify(answer));
    assert.equal(answer.result.optionId,'opt-2');

    const reviews = await app.call('/cases/cq-alias/reviews');
    assert.deepEqual(reviews.result.waiting,[]);
    assert.equal(reviews.result.completed.length,0);

    const answered = await app.call('/cases/cq-alias/clarifications/q-alias');
    assert.equal(answered.result.status,'answered');
    assert.equal(answered.result.application.status,'effective');
    assert.equal(answered.result.application.mappings.length,2);

    const handoff = await app.call('/cases/cq-alias/handoffs',{id:'h-alias',expected:1},{key:'h-alias'});
    assert.equal(handoff.status,200,JSON.stringify(handoff));
    assert.deepEqual(handoff.result.dismissed,['window/lin/out']);
    assert.equal(handoff.result.lines[0].topic,'aisle');
});
