import type { StudentAnswerPayload } from '../types/cbt.ts';

export interface LocalExamDraftSnapshot {
  assessmentId: string;
  studentNisn: string;
  startedAt: string;
  updatedAt: string;
  currentIndex: number;
  remainingSeconds: number;
  violationCount: number;
  answers: Record<string, StudentAnswerPayload>;
  flagged: Record<string, boolean>;
}

const DRAFT_KEY_PREFIX = 'tuntas_exam_draft_v1';

export function getLocalDraftKey(studentNisn: string, assessmentId: string): string {
  return `${DRAFT_KEY_PREFIX}:${studentNisn}:${assessmentId}`;
}

export function loadLocalExamDraft(
  studentNisn: string,
  assessmentId: string
): LocalExamDraftSnapshot | null {
  if (!studentNisn || !assessmentId) return null;
  try {
    const raw = window.localStorage.getItem(getLocalDraftKey(studentNisn, assessmentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalExamDraftSnapshot>;
    if (
      !parsed ||
      parsed.assessmentId !== assessmentId ||
      parsed.studentNisn !== studentNisn ||
      typeof parsed.answers !== 'object' ||
      parsed.answers === null
    ) {
      return null;
    }
    return {
      assessmentId,
      studentNisn,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      currentIndex: Number.isFinite(parsed.currentIndex) ? Math.max(0, Number(parsed.currentIndex)) : 0,
      remainingSeconds: Number.isFinite(parsed.remainingSeconds)
        ? Math.max(0, Number(parsed.remainingSeconds))
        : 0,
      violationCount: Number.isFinite(parsed.violationCount)
        ? Math.max(0, Number(parsed.violationCount))
        : 0,
      answers: parsed.answers as Record<string, StudentAnswerPayload>,
      flagged:
        typeof parsed.flagged === 'object' && parsed.flagged !== null
          ? (parsed.flagged as Record<string, boolean>)
          : {},
    };
  } catch {
    return null;
  }
}

export function saveLocalExamDraft(
  studentNisn: string,
  assessmentId: string,
  snapshot: LocalExamDraftSnapshot
): void {
  if (!studentNisn || !assessmentId) return;
  try {
    window.localStorage.setItem(
      getLocalDraftKey(studentNisn, assessmentId),
      JSON.stringify(snapshot)
    );
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export function clearLocalExamDraft(studentNisn: string, assessmentId: string): void {
  if (!studentNisn || !assessmentId) return;
  try {
    window.localStorage.removeItem(getLocalDraftKey(studentNisn, assessmentId));
  } catch {
    // Ignore storage errors
  }
}

export function countAnsweredInMap(answers: Record<string, StudentAnswerPayload> | undefined): number {
  if (!answers) return 0;
  let count = 0;
  for (const ans of Object.values(answers)) {
    if (!ans) continue;
    const hasPg = Boolean(ans.selectedOptionId);
    const hasPgk = Array.isArray(ans.selectedOptionIds) && ans.selectedOptionIds.length > 0;
    const hasKat =
      ans.categoryAnswers &&
      Object.values(ans.categoryAnswers).some((v) => v === 'A' || v === 'B');
    const hasIsian = Boolean(ans.shortAnswerText && ans.shortAnswerText.trim().length > 0);
    const hasEssay = Boolean(ans.essayText && ans.essayText.trim().length > 0);
    if (hasPg || hasPgk || hasKat || hasIsian || hasEssay) {
      count += 1;
    }
  }
  return count;
}
