import { conflict, invalid, topics, type ClarifyEffect, type ClarifyOption, type Evidence, type Topic } from '../types.js';
import {
    candidateCitations,
    candidatePool,
    describeOptionList,
    parseShortReply,
    topicEvidence,
    type ParsedReply,
} from '../semantics/clarify.js';
import { triage } from '../semantics/triage.js';
import * as field from './fields.js';
import type { Revision, Review } from './cases.js';

/** 已发出的补问（发送时的选项顺序与语义快照冻结在此记录中） */
export interface ClarificationQuestion {
    id: string;
    sequence: number;
    /** 发出时所依据的工单版本 */
    revision: number;
    createdBy: string;
    /** triage 分组键，例如 seat_side/lin/out/side */
    group: string;
    code: string;
    prompt: string;
    traveler: string;
    leg: string;
    topic?: Topic;
    decisionKeys: string[];
    /** 发出时合并的原文争议依据 */
    evidence: Evidence[];
    /** 发给旅客的有序选项，之后不因刷新、换序或修订而改变 */
    options: ClarifyOption[];
    status: 'open' | 'answered';
    answer?: ClarificationAnswer;
}

export interface ClarificationAnswer {
    id: string;
    questionId: string;
    /** 旅客答复原文（如“第二个”），按发送快照解释 */
    raw: string;
    mode: ParsedReply['mode'];
    optionId: string;
    ordinal: number;
    optionLabel: string;
    recordedBy: string;
    /** 答复在该问题上的次序（恒为 1，重复回执不新增） */
    sequence: number;
    /** 登记答复时的当前工单版本 */
    revision: number;
    duplicate: boolean;
    /** 所选选项的成套处置快照 */
    effects: ClarifyEffect[];
}

export interface ClarificationTraceRef {
    questionId: string;
    code: string;
    group: string;
    prompt: string;
    sentRevision: number;
    createdBy: string;
    optionId: string;
    optionOrdinal: number;
    optionLabel: string;
    replyRaw: string;
    replyMode: string;
    recordedBy: string;
    answerRevision: number;
    disputedEvidence: Evidence[];
}

export interface SendQuestionInput {
    id?: string;
    expected?: number;
    group?: string;
    decisionKeys?: string[];
    code?: string;
    traveler?: string;
    leg?: string;
    topic?: Topic;
    prompt?: string;
    options?: unknown;
}

export interface AnswerInput {
    expected?: number;
    reply?: string;
    optionId?: string;
    ordinal?: number;
    answerId?: string;
}

interface QuestionCarrier {
    questions: ClarificationQuestion[];
}

function decisionKey(value: unknown): string {
    const key = field.text(value, '判读编号', 150);
    if (!/^(quiet|window|aisle|adjacent|accessible|forward)\/(?:[A-Za-z0-9_-]{1,64}|\*)\/(?:[A-Za-z0-9_-]{1,64}|\*)$/u.test(key)) {
        invalid('decision_key', '判读编号不符合主题、旅客及行程格式');
    }
    return key;
}

export function parseSendInput(data: field.Input): SendQuestionInput {
    const id = data.id === undefined ? undefined : field.id(data.id, '补问编号');
    const expected = data.expected === undefined ? undefined : field.revision(data.expected);
    const group = data.group === undefined ? undefined : field.text(data.group, '补问分组', 160);
    if (group !== undefined && !/^[a-z_]+\/(?:[A-Za-z0-9_-]{1,64}|\*)\/(?:[A-Za-z0-9_-]{1,64}|\*)\/(?:side|[a-z]+)$/u.test(group)) {
        invalid('question_group', '补问分组格式不正确');
    }
    const decisionKeys = data.decisionKeys === undefined
        ? undefined
        : field.list(data.decisionKeys, '判读编号', 8, decisionKey, 1);
    const code = data.code === undefined ? undefined : field.id(data.code, '补问代码');
    const scopeId = (value: unknown, label: string) => {
        const parsed = field.text(value, label, 64);
        if (!/^(?:[A-Za-z0-9_-]{1,64}|\*)$/u.test(parsed)) {
            invalid('scope_id', label + '须是登记编号或 *');
        }
        return parsed;
    };
    const traveler = data.traveler === undefined ? undefined : scopeId(data.traveler, '旅客编号');
    const leg = data.leg === undefined ? undefined : scopeId(data.leg, '行程编号');
    const topic = data.topic === undefined ? undefined : field.select(data.topic, '席位类别', topics);
    const prompt = data.prompt === undefined ? undefined : field.text(data.prompt, '补问文案', 500);
    return { id, expected, group, decisionKeys, code, traveler, leg, topic, prompt, options: data.options };
}

export function parseAnswerInput(data: field.Input): AnswerInput {
    const expected = data.expected === undefined ? undefined : field.revision(data.expected);
    const replySource = data.reply ?? data.text ?? data.answer ?? data.choice ?? data.message;
    const reply = replySource === undefined ? undefined : field.text(replySource, '旅客答复', 200, true);
    const optionSource = data.optionId ?? data.option;
    const optionId = optionSource === undefined ? undefined : field.id(optionSource, '选项编号');
    const ordinalSource = data.ordinal ?? data.index ?? data.position ?? data.sequence;
    const ordinal = ordinalSource === undefined ? undefined : field.int(ordinalSource, '选项序号', 1, 29);
    const answerIdRaw = data.answerId ?? data.answer_id;
    const answerId = answerIdRaw === undefined ? undefined : field.id(answerIdRaw, '答复编号');
    if (reply === undefined && optionId === undefined && ordinal === undefined) {
        invalid('answer_required', '请提供旅客的简短答复（reply、optionId 或 ordinal）');
    }
    return { expected, reply, optionId, ordinal, answerId };
}

interface CuratedEffectInput {
    key: string;
    outcome: ClarifyEffect['outcome'];
    candidate?: string;
    polarity?: ClarifyEffect['polarity'];
    condition?: string;
}

function parseCuratedOptions(raw: unknown, target: { decisions: string[] }, revision: Revision): ClarifyOption[] {
    const allowedKeys = new Set(target.decisions);
    const rows = field.list(raw, '补问选项', 12, value => {
        const item = field.record(value);
        const label = field.text(item.label, '选项文案', 80);
        const kind = item.kind === undefined ? 'side_choice'
            : field.select(item.kind, '选项类型', ['side_choice', 'attitude_choice', 'reject_all', 'conditional_choice'] as const);
        const effects = field.list(item.effects, '选项处置', 8, value => {
            const effect = field.record(value);
            const key = decisionKey(effect.key);
            if (!allowedKeys.has(key)) {
                invalid('option_target', '选项处置只能作用于本补问包含的判读：' + key);
            }
            const outcome = field.select(effect.outcome, '处置方式', ['confirm', 'dismiss', 'conditional'] as const);
            const candidate = effect.candidate === undefined ? undefined : field.id(effect.candidate, '候选编号');
            const polarity = effect.polarity === undefined ? undefined : field.polarity(effect.polarity);
            const condition = effect.condition === undefined ? undefined : field.text(effect.condition, '条件说明', 200);
            const parsed: CuratedEffectInput = { key, outcome, candidate, polarity, condition };
            return parsed;
        }, 1);
        if (!effects.length) {
            invalid('option_effects', '每个选项至少包含一条处置');
        }
        return { label, kind, effects };
    }, 1);
    return rows.map((row, index) => {
        const effects: ClarifyEffect[] = row.effects.map(seed => {
            const targetDecision = revision.analysis.decisions.find(d => d.key === seed.key)!;
            const pool = candidatePool(targetDecision);
            let candidate = seed.candidate
                ? revision.analysis.candidates.find(item => item.id === seed.candidate)
                : undefined;
            if (!candidate || !pool.some(item => item.id === candidate!.id)) {
                candidate = pool.find(item => item.topic === targetDecision.topic && item.polarity !== 'unknown') ?? pool[0];
            }
            if (!candidate) {
                invalid('option_candidate', '该判读没有可引用的候选：' + seed.key);
            }
            return {
                key: seed.key,
                topic: candidate.topic,
                outcome: seed.outcome,
                candidateId: candidate.id,
                polarity: seed.polarity ?? (candidate.polarity === 'unknown' ? undefined : candidate.polarity),
                strength: candidate.strength,
                condition: seed.condition,
                evidence: topicEvidence(candidate),
                citations: candidateCitations(candidate),
                clause: candidate.clause,
            };
        });
        return {
            id: `opt-${index + 1}`,
            ordinal: index + 1,
            label: row.label,
            kind: row.kind,
            effects,
        } satisfies ClarifyOption;
    });
}

function resolveTargetGroup(record: QuestionCarrier, revision: Revision, input: SendQuestionInput) {
    const reviewKeys = new Set(revision.reviews.map(item => item.key));
    const resolution = buildResolution(record, revision);
    const resolved = new Set<string>([...reviewKeys, ...resolution.coveredKeys]);
    const disposition = triage(revision.analysis, revision.context, resolved);
    const questions = disposition.questions;
    let target = input.group ? questions.find(item => item.group === input.group) : undefined;
    if (!target && input.decisionKeys?.length) {
        const wanted = new Set(input.decisionKeys);
        target = questions.find(item => item.decisions.length === wanted.size
            && item.decisions.every(key => wanted.has(key)));
    }
    if (!target && input.code && input.traveler !== undefined && input.leg !== undefined) {
        const matches = questions.filter(item => item.code === input.code
            && item.traveler === input.traveler && item.leg === input.leg);
        target = matches.length === 1 ? matches[0]
            : input.topic !== undefined ? matches.find(item => item.decisions.some(key => key === `${input.topic}/${input.traveler}/${input.leg}`))
            : undefined;
    }
    if (!target && !input.group && !input.decisionKeys?.length && input.code === undefined && questions.length === 1) {
        target = questions[0];
    }
    if (!target) {
        invalid('question_target', '请用 group 或 decisionKeys 指定要发出的补问；当前待澄清分组：'
            + questions.map(item => item.group).join('，'));
    }
    return { target, disposition };
}

/** 发出补问：把当前生成的有序选项（或坐席整理的选项）冻结为问题快照 */
export function sendQuestion(record: QuestionCarrier, revision: Revision, input: SendQuestionInput, actor: string): ClarificationQuestion {
    const { target } = resolveTargetGroup(record, revision, input);
    const id = input.id ?? `q-${record.questions.length + 1}`;
    if (record.questions.some(item => item.id === id)) {
        conflict('question_exists', '补问编号已经使用：' + id);
    }
    if (record.questions.some(item => item.group === target.group && item.status === 'open')) {
        conflict('question_open', '该补问已经发出且尚未收到答复：' + target.group);
    }
    const options = input.options === undefined
        ? target.options.map(option => ({ ...option, effects: option.effects.map(effect => ({ ...effect })) }))
        : parseCuratedOptions(input.options, target, revision);
    if (!options.length) {
        invalid('question_options', '补问至少需要一个可选回复');
    }
    const question: ClarificationQuestion = {
        id,
        sequence: record.questions.length + 1,
        revision: revision.number,
        createdBy: actor,
        group: target.group,
        code: target.code,
        prompt: input.prompt ?? target.question,
        traveler: target.traveler,
        leg: target.leg,
        topic: target.topic,
        decisionKeys: [...target.decisions],
        evidence: target.evidence.map(item => ({ ...item })),
        options,
        status: 'open',
    };
    record.questions.push(question);
    return question;
}

function chooseOption(question: ClarificationQuestion, input: AnswerInput): ParsedReply & { explicit: boolean } {
    if (input.optionId !== undefined) {
        const option = question.options.find(item => item.id === input.optionId);
        if (!option) {
            invalid('option_not_found', `该问题发送时没有选项 ${input.optionId}`);
        }
        return { option, mode: 'option_id', explicit: true };
    }
    if (input.ordinal !== undefined) {
        const option = question.options[input.ordinal - 1];
        if (!option) {
            invalid('option_ordinal', `该问题只有 ${question.options.length} 个选项，没有第 ${input.ordinal} 项`);
        }
        return { option, mode: 'numeral', explicit: true };
    }
    try {
        const parsed = parseShortReply(input.reply!, question.options);
        return { ...parsed, explicit: false };
    } catch {
        invalid('reply_unrecognized', `无法把答复「${input.reply}」对应到发送时的选项：${describeOptionList(question.options)}`);
    }
}

export interface RecordAnswerResult {
    duplicate: boolean;
    answer: ClarificationAnswer;
    question: ClarificationQuestion;
    view: QuestionView;
}

/** 登记旅客答复；同一问题同一选项的重复回执只返回原答复，不重复办理 */
export function recordAnswer(question: ClarificationQuestion, revision: Revision,
    input: AnswerInput, actor: string): RecordAnswerResult {
    const selection = chooseOption(question, input);
    if (question.answer) {
        if (question.answer.optionId === selection.option.id) {
            return {
                duplicate: true,
                answer: question.answer,
                question,
                view: questionView(question, revision),
            };
        }
        conflict('question_answered', `该补问已有答复「${question.answer.raw}」（${question.answer.optionLabel}），不能再按另一个选项办理`);
    }
    const raw = input.reply
        ?? (selection.mode === 'option_id' ? selection.option.label : `第${selection.option.ordinal}个`);
    const answer: ClarificationAnswer = {
        id: input.answerId ?? `${question.id}-a1`,
        questionId: question.id,
        raw,
        mode: selection.mode,
        optionId: selection.option.id,
        ordinal: selection.option.ordinal,
        optionLabel: selection.option.label,
        recordedBy: actor,
        sequence: 1,
        revision: revision.number,
        duplicate: false,
        effects: selection.option.effects.map(effect => ({ ...effect, citations: effect.citations?.map(item => ({ ...item })) })),
    };
    question.answer = answer;
    question.status = 'answered';
    return { duplicate: false, answer, question, view: questionView(question, revision) };
}

// ---- 当前有效性评估 -------------------------------------------------------

export type MappingStatus = 'effective' | 'compatible_review' | 'superseded_review' | 'blocked';

export interface EffectMappingView {
    effectIndex: number;
    key: string;
    outcome: ClarifyEffect['outcome'];
    status: MappingStatus;
    codes: string[];
    detail?: string;
    currentCandidateId?: string;
}

export interface OptionViabilityView extends ClarifyOption {
    viability: {
        status: 'available' | 'settled' | 'unfulfillable';
        codes: string[];
        mappings: EffectMappingView[];
    };
}

export interface ApplicationView {
    status: 'effective' | 'compatible' | 'blocked';
    mappings: EffectMappingView[];
    blockers: { code: string; message: string; key?: string }[];
}

export interface QuestionView extends ClarificationQuestion {
    currentRevision: number;
    options: OptionViabilityView[];
    application?: ApplicationView;
}

function reviewMap(revision: Revision): Map<string, Review> {
    return new Map(revision.reviews.map(item => [item.key, item]));
}

export function evaluateEffect(effect: ClarifyEffect, question: ClarificationQuestion,
    revision: Revision, reviews: Map<string, Review>, effectIndex: number): EffectMappingView {
    const codes: string[] = [];
    const mapping: EffectMappingView = {
        effectIndex, key: effect.key, outcome: effect.outcome, status: 'effective', codes,
    };
    const decision = revision.analysis.decisions.find(item => item.key === effect.key);
    if (!decision) {
        mapping.status = 'blocked';
        codes.push('target_missing');
        mapping.detail = `工单当前版本已没有判读 ${effect.key}，办理对象发生变化`;
        return mapping;
    }
    // 旧选项里的“放弃”若落在修订后已由原文给出明确态度的 usable 判读上，
    // 该让步不再能代表当前留言；未受影响的其他选项仍可办理。
    if (effect.outcome === 'dismiss' && decision.status === 'usable'
        && decision.primary && decision.primary.polarity !== 'unknown') {
        mapping.status = 'blocked';
        codes.push('interpretation_changed');
        mapping.detail = `该判读在当前版本已有明确的 ${decision.primary.polarity} 表达，旧选项的放弃处置不再适用`;
        return mapping;
    }
    const pool = candidatePool(decision);
    let currentCandidate = revision.number === question.revision && effect.candidateId
        ? revision.analysis.candidates.find(item => item.id === effect.candidateId)
        : undefined;
    if (!currentCandidate) {
        currentCandidate = pool.find(item => item.topic === effect.topic && effect.polarity && item.polarity === effect.polarity)
            ?? pool.find(item => item.topic === effect.topic && item.polarity !== 'unknown')
            ?? pool.find(item => item.topic === effect.topic);
    }
    if (effect.outcome !== 'dismiss') {
        if (!currentCandidate) {
            mapping.status = 'blocked';
            codes.push('candidate_missing');
            mapping.detail = `当前版本找不到 ${effect.topic} 的候选，相斥候选或让步依据已变化`;
            return mapping;
        }
        mapping.currentCandidateId = currentCandidate.id;
        if (effect.polarity && currentCandidate.polarity !== 'unknown' && currentCandidate.polarity !== effect.polarity) {
            mapping.status = 'blocked';
            codes.push('candidate_changed');
            mapping.detail = `该候选在当前版本的态度是 ${currentCandidate.polarity}，与发送选项的 ${effect.polarity} 不一致`;
            return mapping;
        }
    }
    const review = reviews.get(effect.key);
    if (review) {
        if (review.action === 'dismiss') {
            if (effect.outcome === 'dismiss') {
                mapping.status = 'superseded_review';
                codes.push('review_waived');
                mapping.detail = `该判读已由 ${review.actor} 人工标记忽略`;
            } else {
                mapping.status = 'blocked';
                codes.push('review_dismissed');
                mapping.detail = `该判读已由 ${review.actor} 人工标记忽略，选项无法兑现`;
            }
            return mapping;
        }
        if (effect.outcome === 'dismiss') {
            mapping.status = 'blocked';
            codes.push('review_conflict');
            mapping.detail = `该判读已由 ${review.actor} 人工确认，与本选项的放弃处置冲突`;
            return mapping;
        }
        if (review.polarity && effect.polarity && review.polarity !== effect.polarity) {
            mapping.status = 'blocked';
            codes.push('review_conflict');
            mapping.detail = `人工复核结论为 ${review.polarity}，与选项的 ${effect.polarity} 冲突`;
            return mapping;
        }
        mapping.status = 'compatible_review';
        codes.push('review_confirmed');
        mapping.detail = `该判读已由 ${review.actor} 人工确认且结论一致，以人工复核为准`;
    }
    return mapping;
}

function evaluateOption(option: ClarifyOption, question: ClarificationQuestion,
    revision: Revision, reviews: Map<string, Review>): OptionViabilityView['viability'] {
    const mappings = option.effects.map((effect, index) => evaluateEffect(effect, question, revision, reviews, index));
    const codes = [...new Set(mappings.flatMap(item => item.codes))];
    const status = mappings.some(item => item.status === 'blocked')
        ? 'unfulfillable'
        : mappings.some(item => item.status !== 'effective') ? 'settled' : 'available';
    return { status, codes, mappings };
}

export function questionView(question: ClarificationQuestion, revision: Revision): QuestionView {
    const reviews = reviewMap(revision);
    const options = question.options.map(option => ({
        ...option,
        effects: option.effects.map(effect => ({ ...effect })),
        viability: evaluateOption(option, question, revision, reviews),
    }));
    const view: QuestionView = { ...question, options, currentRevision: revision.number };
    if (question.answer) {
        const chosen = question.options.find(option => option.id === question.answer!.optionId)
            ?? question.options[question.answer.ordinal - 1];
        if (chosen) {
            const mappings = chosen.effects.map((effect, index) => evaluateEffect(effect, question, revision, reviews, index));
            const blockers = mappings.filter(item => item.status === 'blocked')
                .map(item => ({ code: item.codes[0] ?? 'blocked', message: item.detail ?? '选项处置在当前版本不可兑现', key: item.key }));
            view.application = {
                status: blockers.length ? 'blocked' : mappings.some(item => item.status !== 'effective') ? 'compatible' : 'effective',
                mappings,
                blockers,
            };
        }
    }
    return view;
}

export function listQuestionViews(record: QuestionCarrier, revision: Revision): QuestionView[] {
    return record.questions.map(question => questionView(question, revision));
}

// ---- 供 triage / reviews / handoff 使用的当前有效选择索引 -----------------

export interface ConditionalNote {
    polarity: NonNullable<ClarifyEffect['polarity']>;
    evidence: Evidence[];
    topic: Topic;
    condition?: string;
    source: 'clarification';
    questionId: string;
    optionId: string;
    optionLabel: string;
}

export interface KeyResolution {
    key: string;
    kind: 'confirm' | 'dismiss' | 'conditional';
    effect: ClarifyEffect;
    option: ClarifyOption;
    question: ClarificationQuestion;
    answer: ClarificationAnswer;
    mapping: EffectMappingView;
    currentCandidateId?: string;
}

export interface ResolutionIndex {
    byKey: Map<string, KeyResolution>;
    coveredKeys: Set<string>;
    attachments: Map<string, ConditionalNote[]>;
    blockers: { questionId: string; optionId: string; code: string; message: string; key?: string }[];
}

export function buildResolution(record: QuestionCarrier, revision: Revision): ResolutionIndex {
    const reviews = reviewMap(revision);
    const byKey = new Map<string, KeyResolution>();
    const attachments = new Map<string, ConditionalNote[]>();
    const blockers: ResolutionIndex['blockers'] = [];
    for (const question of record.questions) {
        if (!question.answer) {
            continue;
        }
        const answer = question.answer;
        const option = question.options.find(item => item.id === answer.optionId)
            ?? question.options[answer.ordinal - 1];
        if (!option) {
            continue;
        }
        const mappings = option.effects.map((effect, index) => evaluateEffect(effect, question, revision, reviews, index));
        for (const mapping of mappings) {
            if (mapping.status === 'blocked') {
                blockers.push({
                    questionId: question.id, optionId: option.id,
                    code: mapping.codes[0] ?? 'blocked', message: mapping.detail ?? '选项在当前版本不可兑现', key: mapping.key,
                });
            }
        }
        option.effects.forEach((effect, index) => {
            const mapping = mappings[index]!;
            if (mapping.status === 'blocked' || mapping.status === 'compatible_review' || mapping.status === 'superseded_review') {
                return;
            }
            const decision = revision.analysis.decisions.find(item => item.key === effect.key);
            if (!decision) {
                return;
            }
            byKey.set(effect.key, {
                key: effect.key, kind: effect.outcome, effect, option, question, answer,
                mapping, currentCandidateId: mapping.currentCandidateId,
            });
        });
    }
    for (const resolution of [...byKey.values()]) {
        if (resolution.kind !== 'conditional') {
            continue;
        }
        const pack = resolution.question.options.find(item => item.id === resolution.answer.optionId);
        const primary = pack?.effects.find(effect => effect.outcome === 'confirm');
        if (!primary || !byKey.has(primary.key)) {
            continue;
        }
        const currentCandidate = resolution.currentCandidateId
            ? revision.analysis.candidates.find(item => item.id === resolution.currentCandidateId)
            : undefined;
        const evidence = currentCandidate ? candidateCitations(currentCandidate)
            : resolution.effect.citations ?? (resolution.effect.evidence ? [resolution.effect.evidence] : []);
        const note: ConditionalNote = {
            polarity: resolution.effect.polarity ?? 'favor',
            evidence,
            topic: resolution.effect.topic,
            condition: resolution.effect.condition,
            source: 'clarification',
            questionId: resolution.question.id,
            optionId: resolution.option.id,
            optionLabel: resolution.option.label,
        };
        const list = attachments.get(primary.key) ?? [];
        list.push(note);
        attachments.set(primary.key, list);
    }
    return { byKey, coveredKeys: new Set(byKey.keys()), attachments, blockers };
}

export function traceRef(resolution: KeyResolution): ClarificationTraceRef {
    const { question, answer, option } = resolution;
    return {
        questionId: question.id,
        code: question.code,
        group: question.group,
        prompt: question.prompt,
        sentRevision: question.revision,
        createdBy: question.createdBy,
        optionId: option.id,
        optionOrdinal: option.ordinal,
        optionLabel: option.label,
        replyRaw: answer.raw,
        replyMode: answer.mode,
        recordedBy: answer.recordedBy,
        answerRevision: answer.revision,
        disputedEvidence: question.evidence.map(item => ({ ...item })),
    };
}
