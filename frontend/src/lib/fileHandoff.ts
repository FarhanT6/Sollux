/**
 * Files handed from one page to another without a trip through storage (a 10 MB PDF does not fit in sessionStorage):
 * a to-do's "Read it" hands its document to Add (pages/ImportPage.tsx), which reads and files it as if it had been
 * dropped there, with what it is for. Kept in memory: a reload loses it, and Add then opens empty as usual.
 */
export interface HandoffFor {
  /** The to-do it settles: marked done once the document is filed. */
  todoId?: string;
  todoTitle?: string;
  /** The account the to-do is about: the bill read is put on it when the reader cannot tell. */
  accountId?: string | null;
}

let pending: { files: File[]; for: HandoffFor } | null = null;

export function handOffFiles(files: File[], forWhat: HandoffFor) { pending = { files, for: forWhat }; }

/** The files handed over, once: the next caller gets nothing. */
export function takeHandoff(): { files: File[]; for: HandoffFor } | null {
  const p = pending; pending = null; return p;
}
