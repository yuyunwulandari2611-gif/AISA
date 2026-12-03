import type { UserRole } from '../types/cbt.ts';

export type PersistedAppView =
  | 'login'
  | 'student_home'
  | 'exam_room'
  | 'exam_result'
  | 'staff_dashboard';

export type PersistedStudentTab = 'assessments' | 'history';

export type PersistedStaffTab =
  | 'overview'
  | 'gradebook'
  | 'assessments'
  | 'anticheat'
  | 'drive'
  | 'users'
  | 'appearance'
  | 'integrations';

export interface UiViewState {
  userId: string;
  role: UserRole;
  view: PersistedAppView;
  examAssessmentId?: string | null;
  resultSubmissionId?: string | null;
  studentTab?: PersistedStudentTab;
  staffTab?: PersistedStaffTab;
  staffAssessmentId?: string | null;
}

const VIEW_STATE_KEY = 'tuntas_ui_view_v1';

function readRawState(): UiViewState | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(VIEW_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UiViewState>;
    if (!parsed || typeof parsed.userId !== 'string' || typeof parsed.role !== 'string') {
      return null;
    }
    return parsed as UiViewState;
  } catch {
    return null;
  }
}

export function loadUiViewState(userId: string, role: UserRole): UiViewState | null {
  const state = readRawState();
  if (!state) return null;
  if (state.userId !== userId || state.role !== role) {
    return null;
  }
  return state;
}

export function patchUiViewState(
  userId: string,
  role: UserRole,
  patch: Partial<Omit<UiViewState, 'userId' | 'role'>>
) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const current = loadUiViewState(userId, role);
    const next: UiViewState = {
      userId,
      role,
      view: current?.view || (role === 'student' ? 'student_home' : 'staff_dashboard'),
      ...current,
      ...patch,
    };
    window.localStorage.setItem(VIEW_STATE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function clearUiViewState() {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(VIEW_STATE_KEY);
  } catch {
    // Ignore
  }
}
