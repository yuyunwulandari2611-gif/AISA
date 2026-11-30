import type {
  GradedQuestionResult,
  Question,
  StudentAnswerPayload,
  SubmissionRecord,
} from '../types/cbt.ts';

function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[.,!?;:"'()\[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeShortAnswer(input: string): string {
  const withAsciiDigits = input
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0));
  const collapsed = withAsciiDigits
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;!?]+$/, '')
    .trim();
  // Normalize numeric Indonesian decimals (e.g., "2,5" or "2,50" -> "2.5")
  const numericCandidate = collapsed.replace(/(\d),(\d)/g, '$1.$2');
  if (/^-?\d+(\.\d+)?$/.test(numericCandidate)) {
    return String(Number(numericCandidate));
  }
  return collapsed.replace(/[.,!?;:"'()\[\]{}]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function gradeQuestion(
  question: Question,
  answer: StudentAnswerPayload | undefined
): GradedQuestionResult {
  const maxPoints = question.maxPoints || 10;

  if (question.type === 'pg') {
    const selectedId = answer?.selectedOptionId || '';
    const selectedOpt = question.options.find((o) => o.id === selectedId);
    const correctOpt = question.options.find((o) => o.id === question.correctOptionId);
    const isCorrect = Boolean(selectedId && selectedId === question.correctOptionId);
    const earned = isCorrect ? maxPoints : 0;

    return {
      questionId: question.id,
      orderNumber: question.orderNumber,
      type: question.type,
      domain: question.domain,
      prompt: question.prompt,
      studentAnswerText: selectedOpt
        ? `${selectedOpt.label}. ${selectedOpt.text}`
        : 'Tidak dijawab',
      ...(answer ? { rawAnswer: answer } : {}),
      maxPoints,
      earnedPoints: earned,
      status: isCorrect ? 'correct' : 'incorrect',
      matchedKeywords: [],
      missedKeywords: [],
      feedback: isCorrect
        ? 'Jawaban Pilihan Ganda tepat.'
        : `Belum tepat. Kunci jawaban: ${correctOpt ? `${correctOpt.label}. ${correctOpt.text}` : '-'}.`,
    };
  }

  if (question.type === 'pgk') {
    const selectedIds = Array.from(new Set(answer?.selectedOptionIds || []));
    const correctIds = question.correctOptionIds || [];
    const selectedLabels = question.options
      .filter((o) => selectedIds.includes(o.id))
      .map((o) => `${o.label}. ${o.text}`);

    if (selectedIds.length === 0 || correctIds.length === 0) {
      return {
        questionId: question.id,
        orderNumber: question.orderNumber,
        type: question.type,
        domain: question.domain,
        prompt: question.prompt,
        studentAnswerText: 'Tidak dijawab',
        ...(answer ? { rawAnswer: answer } : {}),
        maxPoints,
        earnedPoints: 0,
        status: 'incorrect',
        matchedKeywords: [],
        missedKeywords: [],
        feedback: 'Belum ada pernyataan yang dipilih.',
      };
    }

    const correctHits = selectedIds.filter((id) => correctIds.includes(id)).length;
    const wrongHits = selectedIds.filter((id) => !correctIds.includes(id)).length;

    // Proportional AKM scoring with penalty for wrong selections so selecting all options yields partial/low score
    const rawRatio = (correctHits - wrongHits * 0.5) / correctIds.length;
    const clampedRatio = Math.max(0, Math.min(1, rawRatio));
    const earned = Math.round(clampedRatio * maxPoints * 100) / 100;

    const status =
      correctHits === correctIds.length && wrongHits === 0
        ? 'correct'
        : earned > 0
          ? 'partial'
          : 'incorrect';

    return {
      questionId: question.id,
      orderNumber: question.orderNumber,
      type: question.type,
      domain: question.domain,
      prompt: question.prompt,
      studentAnswerText: selectedLabels.join(' | '),
      ...(answer ? { rawAnswer: answer } : {}),
      maxPoints,
      earnedPoints: earned,
      status,
      matchedKeywords: [],
      missedKeywords: [],
      feedback:
        status === 'correct'
          ? `Semua ${correctIds.length} pernyataan benar (MCMA) dipilih dengan tepat.`
          : `Terpilih ${correctHits} dari ${correctIds.length} pernyataan benar (${wrongHits} pilihan kurang tepat).`,
    };
  }

  if (question.type === 'pgk_kategori') {
    const labels: [string, string] =
      question.categoryLabels ||
      question.options.find((o) => Array.isArray(o.categoryPair))?.categoryPair || [
        'Sesuai',
        'Tidak Sesuai',
      ];
    const statements = question.options || [];
    const expectedMap = new Map<string, 'A' | 'B'>();

    for (const entry of question.correctOptionIds || []) {
      const [stmtId, side] = String(entry).split(':');
      if (stmtId && (side === 'A' || side === 'B')) {
        expectedMap.set(stmtId, side);
      } else if (stmtId) {
        expectedMap.set(stmtId, 'A');
      }
    }

    const studentMap = answer?.categoryAnswers || {};
    let answeredCount = 0;
    let correctHits = 0;
    const summaryParts: string[] = [];

    for (const stmt of statements) {
      const expectedSide = expectedMap.get(stmt.id) || 'A';
      const pickedSide = studentMap[stmt.id];
      if (pickedSide === 'A' || pickedSide === 'B') {
        answeredCount += 1;
        const labelText = pickedSide === 'A' ? labels[0] : labels[1];
        summaryParts.push(`${stmt.label}: ${labelText}`);
        if (pickedSide === expectedSide) {
          correctHits += 1;
        }
      } else {
        summaryParts.push(`${stmt.label}: (Kosong)`);
      }
    }

    if (answeredCount === 0 || statements.length === 0) {
      return {
        questionId: question.id,
        orderNumber: question.orderNumber,
        type: question.type,
        domain: question.domain,
        prompt: question.prompt,
        studentAnswerText: 'Tidak dijawab',
        ...(answer ? { rawAnswer: answer } : {}),
        maxPoints,
        earnedPoints: 0,
        status: 'incorrect',
        matchedKeywords: [],
        missedKeywords: [],
        feedback: `Belum ada kategori (${labels[0]} / ${labels[1]}) yang dipilih.`,
      };
    }

    const ratio = correctHits / statements.length;
    const earned = Math.round(ratio * maxPoints * 100) / 100;
    const status =
      correctHits === statements.length
        ? 'correct'
        : correctHits > 0
          ? 'partial'
          : 'incorrect';

    return {
      questionId: question.id,
      orderNumber: question.orderNumber,
      type: question.type,
      domain: question.domain,
      prompt: question.prompt,
      studentAnswerText: summaryParts.join(' | '),
      ...(answer ? { rawAnswer: answer } : {}),
      maxPoints,
      earnedPoints: earned,
      status,
      matchedKeywords: [],
      missedKeywords: [],
      feedback:
        status === 'correct'
          ? `Semua ${statements.length} pernyataan dikategorikan tepat (${labels[0]} / ${labels[1]}).`
          : `${correctHits} dari ${statements.length} pernyataan dikategorikan dengan tepat.`,
    };
  }

  if (question.type === 'isian') {
    const rawShort = (answer?.shortAnswerText ?? answer?.essayText ?? '').trim();
    const rawKeys =
      question.essayKeywords && question.essayKeywords.length > 0
        ? question.essayKeywords
        : question.essaySampleAnswer
          ? question.essaySampleAnswer.split(/[,;|]+/).map((s) => s.trim()).filter(Boolean)
          : [];
    const acceptedVariants = rawKeys
      .flatMap((entry) => entry.split('|'))
      .map((s) => s.trim())
      .filter(Boolean);

    if (!rawShort) {
      return {
        questionId: question.id,
        orderNumber: question.orderNumber,
        type: question.type,
        domain: question.domain,
        prompt: question.prompt,
        studentAnswerText: 'Tidak dijawab',
        ...(answer ? { rawAnswer: answer } : {}),
        maxPoints,
        earnedPoints: 0,
        status: 'incorrect',
        matchedKeywords: [],
        missedKeywords: acceptedVariants.slice(0, 1),
        feedback: 'Jawaban isian singkat masih kosong.',
      };
    }

    const normalizedStudent = normalizeShortAnswer(rawShort);
    const matchedVariant = acceptedVariants.find(
      (variant) => normalizeShortAnswer(variant) === normalizedStudent
    );
    const isCorrect = Boolean(matchedVariant);
    const displayKey = question.essaySampleAnswer?.trim() || acceptedVariants[0] || '-';

    return {
      questionId: question.id,
      orderNumber: question.orderNumber,
      type: question.type,
      domain: question.domain,
      prompt: question.prompt,
      studentAnswerText: rawShort,
      ...(answer ? { rawAnswer: answer } : {}),
      maxPoints,
      earnedPoints: isCorrect ? maxPoints : 0,
      status: isCorrect ? 'correct' : 'incorrect',
      matchedKeywords: matchedVariant ? [matchedVariant] : [],
      missedKeywords: isCorrect ? [] : [displayKey],
      feedback: isCorrect
        ? 'Jawaban isian singkat tepat sesuai kunci jawaban.'
        : `Belum tepat. Kunci jawaban singkat: ${displayKey}.`,
    };
  }

  // Essay / Uraian automatic rubric grading using keyword/concept clusters + structured response completeness
  const rawEssay = (answer?.essayText || '').trim();
  const normalizedEssay = normalizeText(rawEssay);
  const keywordGroups = question.essayKeywords || [];

  if (!rawEssay) {
    return {
      questionId: question.id,
      orderNumber: question.orderNumber,
      type: question.type,
      domain: question.domain,
      prompt: question.prompt,
      studentAnswerText: 'Tidak dijawab',
      ...(answer ? { rawAnswer: answer } : {}),
      maxPoints,
      earnedPoints: 0,
      status: 'incorrect',
      matchedKeywords: [],
      missedKeywords: keywordGroups.map((k) => k.split('|')[0]),
      feedback: 'Jawaban uraian masih kosong.',
    };
  }

  const matchedKeywords: string[] = [];
  const missedKeywords: string[] = [];

  for (const group of keywordGroups) {
    const synonyms = group
      .split('|')
      .map((s) => normalizeText(s))
      .filter(Boolean);
    const primaryLabel = group.split('|')[0].trim();
    const isMatched = synonyms.some((syn) => normalizedEssay.includes(syn));
    if (isMatched) {
      matchedKeywords.push(primaryLabel);
    } else {
      missedKeywords.push(primaryLabel);
    }
  }

  const wordCount = normalizedEssay.split(' ').filter(Boolean).length;
  let ratio = 0;

  if (keywordGroups.length > 0) {
    const keywordRatio = matchedKeywords.length / keywordGroups.length;
    const lengthBonus = wordCount >= 12 ? 0.15 : wordCount >= 5 ? 0.08 : 0;
    ratio = Math.min(1, keywordRatio * 0.85 + (matchedKeywords.length > 0 ? lengthBonus : 0));
  } else {
    ratio = wordCount >= 15 ? 0.8 : wordCount >= 6 ? 0.5 : 0.25;
  }

  const earned = Math.round(ratio * maxPoints * 100) / 100;

  return {
    questionId: question.id,
    orderNumber: question.orderNumber,
    type: question.type,
    domain: question.domain,
    prompt: question.prompt,
    studentAnswerText: rawEssay,
    ...(answer ? { rawAnswer: answer } : {}),
    maxPoints,
    earnedPoints: earned,
    status: 'auto_rubric',
    matchedKeywords,
    missedKeywords,
    feedback:
      matchedKeywords.length > 0
        ? `Dinilai otomatis oleh rubrik (${matchedKeywords.length}/${keywordGroups.length || 1} konsep kunci terpenuhi).`
        : 'Konsep kunci rubrik belum terdeteksi; disarankan tinjauan guru.',
  };
}

export function computePredicate(
  score: number
): SubmissionRecord['predicate'] {
  if (score >= 88) return 'Sangat Baik';
  if (score >= 75) return 'Baik';
  if (score >= 60) return 'Cukup';
  return 'Perlu Bimbingan';
}

export function computeDomainBreakdown(items: GradedQuestionResult[]) {
  const map = new Map<string, { earned: number; max: number }>();
  for (const item of items) {
    const prev = map.get(item.domain) || { earned: 0, max: 0 };
    map.set(item.domain, {
      earned: prev.earned + item.earnedPoints,
      max: prev.max + item.maxPoints,
    });
  }
  return Array.from(map.entries()).map(([domain, val]) => ({
    domain,
    earned: Math.round(val.earned * 100) / 100,
    max: val.max,
    percentage: val.max > 0 ? Math.round((val.earned / val.max) * 100) : 0,
  }));
}

export function hasQuestionScoringChanged(prevQ: Question | undefined, nextQ: Question): boolean {
  if (!prevQ) return true;
  if (prevQ.type !== nextQ.type) return true;
  if ((prevQ.correctOptionId || '') !== (nextQ.correctOptionId || '')) return true;
  if (JSON.stringify(prevQ.correctOptionIds || []) !== JSON.stringify(nextQ.correctOptionIds || [])) {
    return true;
  }
  if (JSON.stringify(prevQ.essayKeywords || []) !== JSON.stringify(nextQ.essayKeywords || [])) {
    return true;
  }
  if ((prevQ.essaySampleAnswer || '') !== (nextQ.essaySampleAnswer || '')) return true;
  if (Number(prevQ.maxPoints || 10) !== Number(nextQ.maxPoints || 10)) return true;
  if (JSON.stringify(prevQ.categoryLabels || []) !== JSON.stringify(nextQ.categoryLabels || [])) {
    return true;
  }
  const prevOpts = (prevQ.options || []).map((o) => ({ id: o.id, label: o.label, text: o.text }));
  const nextOpts = (nextQ.options || []).map((o) => ({ id: o.id, label: o.label, text: o.text }));
  if (JSON.stringify(prevOpts) !== JSON.stringify(nextOpts)) return true;
  return false;
}

export function extractRawAnswerFromGradedItem(
  item: GradedQuestionResult,
  question: Question
): StudentAnswerPayload | undefined {
  if (item.rawAnswer) {
    return { ...item.rawAnswer, questionId: question.id };
  }
  const text = (item.studentAnswerText || '').trim();
  if (!text || text === 'Tidak dijawab') {
    return { questionId: question.id };
  }

  if (question.type === 'pg') {
    const exactOpt = question.options.find((o) => `${o.label}. ${o.text}` === text);
    if (exactOpt) {
      return { questionId: question.id, selectedOptionId: exactOpt.id };
    }
    const labelMatch = text.match(/^([A-Za-z0-9]+)\.\s/);
    if (labelMatch) {
      const byLabel = question.options.find(
        (o) => o.label.toUpperCase() === labelMatch[1].toUpperCase()
      );
      if (byLabel) {
        return { questionId: question.id, selectedOptionId: byLabel.id };
      }
    }
    return { questionId: question.id };
  }

  if (question.type === 'pgk') {
    const parts = text.split(' | ').map((s) => s.trim()).filter(Boolean);
    const selectedIds = new Set<string>();
    for (const part of parts) {
      const exactOpt = question.options.find((o) => `${o.label}. ${o.text}` === part);
      if (exactOpt) {
        selectedIds.add(exactOpt.id);
        continue;
      }
      const labelMatch = part.match(/^([A-Za-z0-9]+)\.\s/);
      if (labelMatch) {
        const byLabel = question.options.find(
          (o) => o.label.toUpperCase() === labelMatch[1].toUpperCase()
        );
        if (byLabel) selectedIds.add(byLabel.id);
      }
    }
    return { questionId: question.id, selectedOptionIds: Array.from(selectedIds) };
  }

  if (question.type === 'pgk_kategori') {
    const labels: [string, string] =
      question.categoryLabels ||
      question.options.find((o) => Array.isArray(o.categoryPair))?.categoryPair || [
        'Sesuai',
        'Tidak Sesuai',
      ];
    const parts = text.split(' | ').map((s) => s.trim()).filter(Boolean);
    const categoryAnswers: Record<string, 'A' | 'B'> = {};
    for (const stmt of question.options || []) {
      const prefix = `${stmt.label}: `;
      const seg = parts.find((p) => p.startsWith(prefix));
      if (!seg) continue;
      const val = seg.slice(prefix.length).trim();
      if (val === labels[0]) {
        categoryAnswers[stmt.id] = 'A';
      } else if (val === labels[1]) {
        categoryAnswers[stmt.id] = 'B';
      }
    }
    return { questionId: question.id, categoryAnswers };
  }

  if (question.type === 'isian') {
    return { questionId: question.id, shortAnswerText: text };
  }

  return { questionId: question.id, essayText: text };
}

export function regradeSubmissionRecord(
  submission: SubmissionRecord,
  questions: Question[],
  options?: { changedQuestionIds?: Set<string>; forceAll?: boolean }
): SubmissionRecord {
  const sortedQuestions = [...questions].sort((a, b) => a.orderNumber - b.orderNumber);
  const existingItemMap = new Map(submission.gradedItems.map((i) => [i.questionId, i]));

  const nextItems: GradedQuestionResult[] = sortedQuestions.map((q) => {
    const prevItem = existingItemMap.get(q.id);
    const rawAnswer = prevItem ? extractRawAnswerFromGradedItem(prevItem, q) : undefined;
    const isManualScore = prevItem?.status === 'teacher_adjusted';
    const isTargetedChange = Boolean(options?.changedQuestionIds?.has(q.id));

    if (prevItem && isManualScore && !options?.forceAll && !isTargetedChange) {
      const nextMax = Number(q.maxPoints || 10);
      return {
        ...prevItem,
        orderNumber: q.orderNumber,
        domain: q.domain,
        prompt: q.prompt,
        maxPoints: nextMax,
        earnedPoints: Math.min(nextMax, Math.max(0, Number(prevItem.earnedPoints || 0))),
        ...(rawAnswer ? { rawAnswer } : {}),
      };
    }

    return gradeQuestion(q, rawAnswer);
  });

  const totalPointsEarned =
    Math.round(nextItems.reduce((acc, i) => acc + i.earnedPoints, 0) * 100) / 100;
  const totalPointsMax = nextItems.reduce((acc, i) => acc + i.maxPoints, 0);
  const finalScore =
    totalPointsMax > 0 ? Math.round((totalPointsEarned / totalPointsMax) * 1000) / 10 : 0;

  return {
    ...submission,
    gradedItems: nextItems,
    totalPointsEarned,
    totalPointsMax,
    finalScore,
    predicate: computePredicate(finalScore),
    domainBreakdown: computeDomainBreakdown(nextItems),
  };
}
