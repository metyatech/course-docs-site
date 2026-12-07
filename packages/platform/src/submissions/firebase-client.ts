import { getApps, initializeApp } from 'firebase/app';
import {
  collection,
  getFirestore,
  onSnapshot,
  type DocumentData,
  type Firestore,
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  WorkCommentMap,
  WorkCommentRow,
  WorkIntroMap,
  WorkIntroRow,
} from './work-data-mappers.js';
import { mapWorkComments, mapWorkIntros } from './work-data-mappers.js';

export type FirebasePublicConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
};

const isSafePathPart = (value: string) => /^[A-Za-z0-9_-]{1,128}$/u.test(value);

export const getSubmissionsCollectionPath = (
  courseId: string,
  year: string,
  collectionName: 'intros' | 'comments',
) => {
  if (!isSafePathPart(courseId) || !isSafePathPart(year)) {
    throw new Error('Invalid submissions path.');
  }
  return `courses/${courseId}/years/${year}/${collectionName}`;
};

export const initializeSubmissionsFirestore = (config: FirebasePublicConfig): Firestore => {
  const app =
    getApps().find((candidate) => candidate.name === 'student-works-client') ??
    initializeApp(config, 'student-works-client');
  return getFirestore(app);
};

export const sortCommentsNewestFirst = <T extends { created_at: string; id: string }>(rows: T[]) =>
  [...rows].sort((left, right) => {
    const leftTime = Date.parse(left.created_at);
    const rightTime = Date.parse(right.created_at);
    const leftOrder = Number.isFinite(leftTime) ? leftTime : Number.NEGATIVE_INFINITY;
    const rightOrder = Number.isFinite(rightTime) ? rightTime : Number.NEGATIVE_INFINITY;
    return rightOrder - leftOrder || left.id.localeCompare(right.id);
  });

const mapSnapshot = <T extends DocumentData>(snapshot: QuerySnapshot<T>) =>
  snapshot.docs.map((entry) => ({ ...entry.data(), id: entry.id }));

export const subscribeToSubmissions = (
  db: Firestore,
  courseId: string,
  year: string,
  allowedStudentIds: ReadonlySet<string>,
  onData: (data: { intros: WorkIntroMap; comments: WorkCommentMap }) => void,
  onError: (error: unknown) => void,
): Unsubscribe => {
  return subscribeToSubmissionRows(
    courseId,
    year,
    allowedStudentIds,
    onData,
    onError,
    (collectionPath, onRows, onRowsError) =>
      onSnapshot(
        collection(db, collectionPath),
        (snapshot) => onRows(mapSnapshot(snapshot)),
        onRowsError,
      ),
  );
};

export const subscribeToSubmissionRows = (
  courseId: string,
  year: string,
  allowedStudentIds: ReadonlySet<string>,
  onData: (data: { intros: WorkIntroMap; comments: WorkCommentMap }) => void,
  onError: (error: unknown) => void,
  subscribe: (
    collectionPath: string,
    onRows: (rows: Array<Record<string, unknown> & { id: string }>) => void,
    onRowsError: (error: unknown) => void,
  ) => Unsubscribe,
): Unsubscribe => {
  let intros: WorkIntroMap = {};
  let comments: WorkCommentMap = {};
  let introReady = false;
  let commentsReady = false;
  let active = true;
  const publish = () => {
    if (active && introReady && commentsReady) onData({ intros, comments });
  };
  const filterRoster = (rows: Array<Record<string, unknown> & { id: string }>) =>
    rows.filter(
      (row): row is Record<string, unknown> & { id: string; student_id: string } =>
        typeof row.student_id === 'string' && allowedStudentIds.has(row.student_id),
    );

  const introsUnsubscribe = subscribe(
    getSubmissionsCollectionPath(courseId, year, 'intros'),
    (rows) => {
      const validRows: WorkIntroRow[] = filterRoster(rows).flatMap((row) => {
        if (row.id !== row.student_id || (typeof row.intro !== 'string' && row.intro !== null))
          return [];
        return [
          {
            student_id: row.student_id,
            intro: row.intro,
            updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
          },
        ];
      });
      intros = mapWorkIntros(validRows);
      introReady = true;
      publish();
    },
    onError,
  );
  const commentsUnsubscribe = subscribe(
    getSubmissionsCollectionPath(courseId, year, 'comments'),
    (rows) => {
      const validRows: WorkCommentRow[] = filterRoster(rows).flatMap((row) => {
        if (
          typeof row.id !== 'string' ||
          typeof row.message !== 'string' ||
          typeof row.created_at !== 'string'
        )
          return [];
        return [
          {
            id: row.id,
            student_id: row.student_id,
            author_name: typeof row.author_name === 'string' ? row.author_name : null,
            message: row.message,
            created_at: row.created_at,
          },
        ];
      });
      comments = mapWorkComments(sortCommentsNewestFirst(validRows));
      commentsReady = true;
      publish();
    },
    onError,
  );

  return () => {
    active = false;
    introsUnsubscribe();
    commentsUnsubscribe();
  };
};
