import { compareStrings, type Analysis, type Candidate, type ClarifyOption, type Evidence, type Topic } from '../types.js';

/** 补问分组在 triage 中的结构（与 triage.Question 同形，避免运行时循环依赖） */
export interface QuestionLike {
    group: string;
    code: string;
    topic: Topic;
    traveler: string;
    leg: string;
    decisions: string[];
    evidence: Evidence[];
    question: string;
}

export const topicLabels: Record<Topic, string> = {
    quiet: '静音车厢',
    window: '靠窗',
    aisle: '靠过道',
    adjacent: '相邻座位',
    accessible: '无障碍席',
    forward: '顺行座位',
};

export function topicLabel(topic: Topic): string {
    return topicLabels[topic];
}

export function candidatePool(decision: Analysis['decisions'][number]): Candidate[] {
    return [decision.primary, ...decision.fallback, ...decision.alternatives]
        .filter((item): item is Candidate => Boolean(item));
}

export function topicEvidence(candidate: Candidate): Evidence {
    return candidate.findings.find(item => item.kind === 'topic')?.evidence ?? candidate.clause;
}

export function candidateCitations(candidate: Candidate): Evidence[] {
    const entries = new Map<string, Evidence>();
    for (const { evidence } of candidate.findings) {
        entries.set(evidence.start + ':' + evidence.end, evidence);
    }
    return [...entries.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function topicStart(candidate: Candidate): number {
    return topicEvidence(candidate).start;
}

interface EffectSeed {
    key: string;
    candidate: Candidate;
    outcome: ClarifyOption['effects'][number]['outcome'];
    condition?: string;
    reason?: string;
}

function makeEffect(seed: EffectSeed): ClarifyOption['effects'][number] {
    const { candidate, outcome } = seed;
    return {
        key: seed.key,
        topic: candidate.topic,
        outcome,
        candidateId: candidate.id,
        polarity: candidate.polarity === 'unknown' ? undefined : candidate.polarity,
        strength: candidate.strength,
        condition: seed.condition,
        reason: seed.reason,
        evidence: topicEvidence(candidate),
        citations: candidateCitations(candidate),
        clause: candidate.clause,
    };
}

function representative(decision: Analysis['decisions'][number]): Candidate | undefined {
    const pool = candidatePool(decision);
    return pool.find(item => item.polarity !== 'unknown') ?? pool[0];
}

function makeOption(options: ClarifyOption[], label: string, kind: ClarifyOption['kind'],
    effects: ClarifyOption['effects']): ClarifyOption {
    const option: ClarifyOption = {
        id: `opt-${options.length + 1}`,
        ordinal: options.length + 1,
        label,
        kind,
        effects,
    };
    options.push(option);
    return option;
}

/**
 * 依据当前判读为一个补问分组生成“一次列给旅客”的有序可选回复。
 * 顺序由原文中席位表述的出现位置决定，保证同一分析下稳定；
 * 真正发给旅客时由工作台把这份列表冻结到问题记录中。
 */
export function buildQuestionOptions(question: QuestionLike, analysis: Analysis): ClarifyOption[] {
    const options: ClarifyOption[] = [];
    const decisions = question.decisions
        .map(key => analysis.decisions.find(item => item.key === key))
        .filter((item): item is Analysis['decisions'][number] => Boolean(item));

    if (question.code === 'seat_side') {
        const sides = decisions
            .filter(item => item.topic === 'window' || item.topic === 'aisle')
            .map(item => ({ decision: item, candidate: representative(item) }))
            .filter((item): item is { decision: Analysis['decisions'][number]; candidate: Candidate } => Boolean(item.candidate));
        sides.sort((a, b) => topicStart(a.candidate) - topicStart(b.candidate)
            || compareStrings(a.decision.key, b.decision.key));

        // 每个方向一个直接选择：选中者确认，另一方向在同一答复包内明确放弃。
        for (const side of sides) {
            const other = sides.find(item => item.decision.key !== side.decision.key);
            const effects = [
                makeEffect({ key: side.decision.key, candidate: side.candidate, outcome: 'confirm' }),
            ];
            if (other) {
                effects.push(makeEffect({
                    key: other.decision.key,
                    candidate: other.candidate,
                    outcome: 'dismiss',
                    reason: `旅客选择${topicLabel(side.candidate.topic)}，不再保留${topicLabel(other.candidate.topic)}`,
                }));
            }
            makeOption(options, topicLabel(side.candidate.topic), 'side_choice', effects);
        }

        // 都不接受：成套放弃互斥的两个方向，而不是两条互不相干的人工复核。
        if (sides.length) {
            makeOption(options,
                `都不接受：${sides.map(item => topicLabel(item.candidate.topic)).join('、')}都不安排`,
                'reject_all',
                sides.map(item => makeEffect({ key: item.decision.key, candidate: item.candidate, outcome: 'dismiss' })));
        }

        // 保留一个首选，另一个在明确条件下再考虑：成套的首选确认 + 条件备选。
        for (const side of sides) {
            const other = sides.find(item => item.decision.key !== side.decision.key);
            if (!other) {
                continue;
            }
            const preferred = topicLabel(side.candidate.topic);
            const backstop = topicLabel(other.candidate.topic);
            makeOption(options,
                `${preferred}为首选；${backstop}仅在${preferred}无余位等明确条件下再考虑`,
                'conditional_choice',
                [
                    makeEffect({ key: side.decision.key, candidate: side.candidate, outcome: 'confirm' }),
                    makeEffect({
                        key: other.decision.key,
                        candidate: other.candidate,
                        outcome: 'conditional',
                        condition: `${preferred}无余位时`,
                        reason: `保留${backstop}作为条件备选`,
                    }),
                ]);
        }
        return options;
    }

    // 其余单一态度歧义：给出“安排 / 避开 / 都可以”三个短回复，
    // 旅客的选择补出原句缺失或矛盾的态度。
    const target = decisions[0];
    if (!target) {
        return options;
    }
    const candidate = representative(target) ?? candidatePool(target)[0];
    if (!candidate) {
        return options;
    }
    const name = topicLabel(target.topic);
    const attitudes: { label: string; polarity: Candidate['polarity']; outcome: ClarifyOption['effects'][number]['outcome'] }[] = [
        { label: `希望安排${name}`, polarity: 'favor', outcome: 'confirm' },
        { label: `希望避开${name}`, polarity: 'avoid', outcome: 'confirm' },
        { label: `${name}都可以`, polarity: 'neutral', outcome: 'confirm' },
    ];
    for (const attitude of attitudes) {
        const effect = makeEffect({ key: target.key, candidate, outcome: attitude.outcome });
        effect.polarity = attitude.polarity === 'unknown' ? undefined : attitude.polarity;
        makeOption(options, attitude.label, 'attitude_choice', [effect]);
    }
    return options;
}

const chineseDigits: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
    六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

/** 解析“第二个”“第2个”“2”“第十二”这类简短序号；最多支持到 29 */
export function parseChineseOrdinal(raw: string): number | undefined {
    const text = raw.trim();
    const match = /^第?\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*个?$/u.exec(text);
    if (!match) {
        return undefined;
    }
    const token = match[1]!;
    if (/^[0-9]+$/u.test(token)) {
        return Number(token);
    }
    if (token === '十') {
        return 10;
    }
    const ten = /^十([一二两三四五六七八九])$/u.exec(token);
    if (ten) {
        return 10 + (chineseDigits[ten[1]!] ?? 0);
    }
    const tens = /^([一二两三四五六七八九])十([一二两三四五六七八九])?$/u.exec(token);
    if (tens) {
        return (chineseDigits[tens[1]!] ?? 0) * 10 + (tens[2] ? chineseDigits[tens[2]!] ?? 0 : 0);
    }
    return chineseDigits[token];
}

export interface ParsedReply {
    option: ClarifyOption;
    mode: 'ordinal' | 'numeral' | 'label' | 'option_id';
}

/**
 * 只按“发出时冻结的选项列表”解释旅客短答复。
 * 调用方必须传入问题记录里的 options，绝不能传入当前重新生成的草稿。
 */
export function parseShortReply(raw: string, options: ClarifyOption[]): ParsedReply {
    const text = raw.trim();
    if (!text) {
        throw new Error('empty_reply');
    }
    const byId = options.find(option => option.id === text);
    if (byId) {
        return { option: byId, mode: 'option_id' };
    }
    const ordinal = parseChineseOrdinal(text);
    if (ordinal !== undefined) {
        const option = options[ordinal - 1];
        if (option) {
            const numeral = /^第?\s*[0-9]{1,2}\s*个?$/u.test(text);
            return { option, mode: numeral ? 'numeral' : 'ordinal' };
        }
    }
    const exact = options.find(option => option.label === text);
    if (exact) {
        return { option: exact, mode: 'label' };
    }
    const compact = text.replace(/[\s，。、！？!?．.]+/gu, '');
    const fuzzy = options.find(option => {
        const label = option.label.replace(/[\s，。、！？!?．.]+/gu, '');
        return label === compact || label.includes(compact) || compact.includes(label);
    });
    if (fuzzy) {
        return { option: fuzzy, mode: 'label' };
    }
    throw new Error('reply_unrecognized');
}

export function describeOptionList(options: ClarifyOption[]): string {
    return options.map(option => `第${option.ordinal}项「${option.label}」`).join('、');
}
